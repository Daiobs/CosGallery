/*
    Foldergram - Local-only photo and video gallery
    Copyright (C) 2026 Sajjad Ali

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published
    by the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.

    You should have received a copy of the GNU Affero General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import { appConfig } from "./config/env.js";
import { createApp } from "./app.js";
import { databaseManager } from "./db/database.js";
import {
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  isStoragePersistentWritable,
  resolvePersistenceMode
} from "./db/database-open-guard.js";
import { armRecentValidationStampHandoff } from "./db/migration.js";
import { collectionRepository, scanRunRepository } from "./db/repositories.js";
import { registerLocalAdmissionWebDrainHook } from "./routes/local-admission-web-routes.js";
import { waitForInflightLazyGenerations } from "./routes/lazy-derivatives.js";
import { waitForInflightReelRemuxes, waitForInflightVideoStoryboards } from "./routes/reel-media.js";
import { log } from "./services/log-service.js";
import { localIngestService } from "./services/local-ingest-service.js";
import { localIngestSettingsService } from "./services/local-ingest-settings-service.js";
import { runLocalIngestStartup } from "./services/local-ingest-startup.js";
import { LocalReviewWebService } from "./services/local-review-web-service.js";
import { maintenanceOperationLock } from "./services/maintenance-operation-lock.js";
import { permanentDeletionService } from "./services/permanent-deletion-service.js";
import { scannerService } from "./services/scanner-service.js";
import {
  acquireServerInstanceLock,
  type ServerInstanceLockHandle
} from "./services/server-instance-lock.js";
import {
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  SHUTDOWN_HOOK_PRIORITY,
  shutdownCoordinator
} from "./services/shutdown-coordinator.js";
import { watcherService } from "./services/watcher-service.js";
import { storageService } from "./services/storage-service.js";
import { startResourceCatalogUpdater, stopResourceCatalogUpdater } from "./services/resource-catalog-updater.js";
import {
  startAutomaticRecoveryPoints,
  stopAutomaticRecoveryPointScheduler,
  waitForAutomaticRecoveryPoints
} from "./services/application-recovery-service.js";
import { SafeArchiveUnpacker } from "./services/upstream/safe-archive-unpacker.js";
import { startUpstreamRadarScheduler, stopUpstreamRadarScheduler, waitForUpstreamRadarIdle } from "./services/upstream/upstream-scheduler.js";

function logServerReady(): void {
  if (!appConfig.isDevelopment) {
    log.info(`HTTP server listening on http://${appConfig.host}:${appConfig.port}`);
    return;
  }

  const firstClientPort = appConfig.devClientPorts[0] ?? appConfig.devClientPort;
  const lastClientPort = appConfig.devClientPorts.at(-1) ?? appConfig.devClientPort;
  const clientPortRange =
    firstClientPort === lastClientPort ? String(firstClientPort) : `${firstClientPort}-${lastClientPort}`;

  log.table(
    "Development server ready",
    [
      ["API", `http://localhost:${appConfig.port}`],
      ["Health", `http://localhost:${appConfig.port}/api/health`],
      ["Client ports", clientPortRange]
    ],
    "success"
  );
}

function startCatalogUpdates(): void {
  if (shutdownCoordinator.isDraining()) {
    return;
  }

  try {
    startResourceCatalogUpdater();
  } catch (error: unknown) {
    // A derived-data worker must not crash the HTTP listening callback or turn
    // local startup's handled rejection into an unhandled promise rejection.
    log.error("Resource catalog updater could not start; pending generations retained", error);
  }
}

let activeServerInstanceLock: ServerInstanceLockHandle | null = null;
let onProcessExitReleaseLock: (() => void) | null = null;

function releaseActiveServerInstanceLock(): void {
  if (onProcessExitReleaseLock) {
    process.off("exit", onProcessExitReleaseLock);
    onProcessExitReleaseLock = null;
  }
  const handle = activeServerInstanceLock;
  activeServerInstanceLock = null;
  handle?.release();
}

function resolvePersistentDatabasePathForServerLock(): string | null {
  if (typeof storageService.prepareStartup === "function") {
    const storageState = storageService.prepareStartup();
    const blocked = storageService.getDatabaseBlockedError?.();
    if (blocked || resolvePersistenceMode(storageState) === "blocked") {
      throw new DatabaseOpenGuardError(
        blocked?.code ?? "DATABASE_UNAVAILABLE",
        blocked?.message ??
          "Configured SQLite database is unavailable. CosGallery will not fall back to an in-memory database."
      );
    }
    if (
      storageState.usingInMemoryDatabase ||
      !storageState.databasePath ||
      storageState.databasePath === ":memory:"
    ) {
      return null;
    }

    const resolvedPath = path.resolve(storageState.databasePath);
    if (!isIsolatedTestDatabaseAllowed(resolvedPath, { nodeEnv: appConfig.nodeEnv })) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolvedPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code === "ENOENT") {
          throw new DatabaseOpenGuardError(
            "DATABASE_FILE_MISSING",
            'Configured SQLite database file does not exist. CosGallery will not automatically create an empty database. ' +
              'Run "pnpm --dir server init-db" (or "migrate --init") for a brand-new installation, or verify DB_DIR and restore from backup.'
          );
        }
        throw new DatabaseOpenGuardError(
          "DATABASE_UNACCESSIBLE",
          `Configured SQLite database file is inaccessible (${code ?? "IO_ERROR"}).`
        );
      }
      if (stat.isSymbolicLink()) {
        throw new DatabaseOpenGuardError(
          "DATABASE_UNSAFE_SYMLINK",
          "Database file cannot be a symlink or NTFS junction."
        );
      }
      if (stat.isDirectory()) {
        throw new DatabaseOpenGuardError(
          "DATABASE_PATH_IS_DIRECTORY",
          "Configured SQLite database path is a directory, not a regular SQLite file."
        );
      }
    }

    return resolvedPath;
  }

  if (
    typeof appConfig.databasePath === "string" &&
    appConfig.databasePath.trim().length > 0 &&
    appConfig.databasePath.trim() !== ":memory:"
  ) {
    return path.resolve(appConfig.databasePath);
  }

  return null;
}

async function bootstrap(): Promise<void> {
  // Acquire exclusive per-persistent-database server ownership BEFORE any
  // startup migration, recovery, or background task touches the database.
  const persistentDatabasePath = resolvePersistentDatabasePathForServerLock();
  if (persistentDatabasePath !== null) {
    activeServerInstanceLock = await acquireServerInstanceLock({
      databasePath: persistentDatabasePath,
      host: appConfig.host,
      port: appConfig.port,
      nodeEnv: appConfig.nodeEnv
    });
    onProcessExitReleaseLock = () => {
      const handle = activeServerInstanceLock;
      activeServerInstanceLock = null;
      handle?.release();
    };
    process.once("exit", onProcessExitReleaseLock);
  }

  armRecentValidationStampHandoff();
  try {
    await permanentDeletionService.recoverPendingDeletions();
  } catch (error) {
    // Recovery is best-effort. A broken deletion journal must never make the
    // entire gallery unavailable; the pending operation remains quarantined
    // and is exposed through admin stats and diagnostics.
    log.error("Permanent deletion recovery failed; server startup will continue", error);
  }
  try {
    if (isStoragePersistentWritable(storageService)) {
      const recoveredScanRuns = scanRunRepository.recoverInterrupted();
      if (recoveredScanRuns > 0) {
        log.info(`Recovered ${recoveredScanRuns} interrupted scan run(s) from previous server session`);
      }
    }
  } catch (error) {
    log.error("Interrupted scan run recovery failed; server startup will continue", error);
  }
  try {
    if (isStoragePersistentWritable(storageService)) {
      const recoveredUnpacks = await new SafeArchiveUnpacker().recoverInterruptedJobs();
      if (recoveredUnpacks.recoveredJobCount > 0 || recoveredUnpacks.revertedTaskCount > 0) {
        log.info(
          `Recovered ${recoveredUnpacks.recoveredJobCount} interrupted upstream unpack job(s) and reverted ${recoveredUnpacks.revertedTaskCount} staging task(s) from previous server session`
        );
      }
    }
  } catch (error) {
    log.error("Interrupted upstream unpack recovery failed; server startup will continue", error);
  }
  const app = createApp();
  const server = createServer(app);
  const portVariableName = appConfig.nodeEnv === "production" ? "SERVER_PORT" : "DEV_SERVER_PORT";
  collectionRepository.ensureDefaultCollection();
  const repairedCollectionMemberships = collectionRepository.repairDefaultMemberships();
  if (repairedCollectionMemberships > 0) {
    log.info(`Repaired ${repairedCollectionMemberships} saved collection memberships`);
  }

  let localIngestStartupPromise: Promise<void> | null = null;
  let hardExitTimer: ReturnType<typeof setTimeout> | null = null;
  const drainTimeoutMs = appConfig.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  const hardExitGraceMs = Math.min(5_000, Math.max(500, Math.floor(drainTimeoutMs / 2)));

  shutdownCoordinator.configure({ drainTimeoutMs });
  shutdownCoordinator.setHttpServer(server);
  shutdownCoordinator.setDatabaseCloseHook(() => {
    databaseManager.close();
  });
  shutdownCoordinator.signal.addEventListener(
    "abort",
    () => {
      scannerService.stopActiveOperationForShutdown();
    },
    { once: true }
  );
  shutdownCoordinator.registerDrainHook(
    "scanner-cancel",
    () => {
      scannerService.stopActiveOperationForShutdown();
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS }
  );
  shutdownCoordinator.registerDrainHook("watcher", () => watcherService.stop({ waitForIdle: false }), {
    priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS
  });
  shutdownCoordinator.registerDrainHook("automatic-recovery-points-stop", () => stopAutomaticRecoveryPointScheduler(), {
    priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS
  });
  shutdownCoordinator.registerDrainHook("resource-catalog-updater", () => stopResourceCatalogUpdater(), {
    priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS
  });
  shutdownCoordinator.registerDrainHook("upstream-radar-scheduler", () => stopUpstreamRadarScheduler(), {
    priority: SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS
  });
  shutdownCoordinator.registerDrainHook("watcher-batch", () => watcherService.waitForIdle(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook(
    "local-ingest-startup",
    async () => {
      await localIngestStartupPromise;
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
  );
  registerLocalAdmissionWebDrainHook();
  shutdownCoordinator.registerDrainHook("local-review-web", () => LocalReviewWebService.waitForIdle(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("local-ingest", () => localIngestService.waitForIdle(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("lazy-derivatives", () => waitForInflightLazyGenerations(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("reel-media-remux", () => waitForInflightReelRemuxes(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("video-storyboard", () => waitForInflightVideoStoryboards(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("upstream-radar", () => waitForUpstreamRadarIdle(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook("upstream-unpack", () => SafeArchiveUnpacker.waitForIdle(), {
    priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK
  });
  shutdownCoordinator.registerDrainHook(
    "maintenance-operation-lock",
    () => maintenanceOperationLock.runExclusive(async () => {}),
    { priority: SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK }
  );
  // Drain in-flight recovery point creations AFTER active writers and maintenance lock
  // so a multi-GB SQLite backup can never starve STOP_TRIGGERS/DRAIN_WORK hooks.
  shutdownCoordinator.registerDrainHook(
    "automatic-recovery-points-drain",
    () => waitForAutomaticRecoveryPoints(),
    { priority: SHUTDOWN_HOOK_PRIORITY.MAINTENANCE_LOCK + 10 }
  );

  const unbindSignals = () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };

  const triggerShutdown = (signal: string) => {
    let shutdownTimedOut = false;
    if (!shutdownCoordinator.isDraining()) {
      log.info(`Received ${signal}, initiating graceful shutdown`);
      const fallbackDelayMs = drainTimeoutMs + hardExitGraceMs;
      hardExitTimer = setTimeout(() => {
        log.error(`Shutdown hard fallback reached after ${fallbackDelayMs}ms; forcing process exit`);
        const code = typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : 1;
        process.exit(code);
      }, fallbackDelayMs);
      hardExitTimer.unref();
    }

    void shutdownCoordinator
      .shutdown(signal, { drainTimeoutMs })
      .then((result) => {
        shutdownTimedOut = result.timedOut;
        if (result.timedOut || result.failedHooks.length > 0) {
          log.error("Graceful shutdown completed with issues", {
            reason: result.reason,
            timedOut: result.timedOut,
            completedHooks: result.completedHooks,
            failedHooks: result.failedHooks,
            elapsedMs: result.elapsedMs,
            exitCode: result.exitCode
          });
        } else {
          log.info("Graceful shutdown completed cleanly", {
            reason: result.reason,
            completedHooks: result.completedHooks,
            elapsedMs: result.elapsedMs
          });
        }
        if (result.exitCode !== 0 || process.exitCode === undefined) {
          process.exitCode = result.exitCode;
        }
      })
      .catch((error: unknown) => {
        shutdownTimedOut = true;
        log.error("Unexpected error during graceful shutdown", error);
        process.exitCode = 1;
      })
      .finally(() => {
        unbindSignals();
        if (!shutdownTimedOut) {
          // Release DB ownership ONLY after all drain hooks and databaseManager.close() finish.
          releaseActiveServerInstanceLock();
        } else {
          // Keep ownership held while timed-out work may still be winding down;
          // process 'exit' backstop releases on termination.
          activeServerInstanceLock?.stopHeartbeat();
        }
        if (hardExitTimer) {
          clearTimeout(hardExitTimer);
        }
        hardExitTimer = setTimeout(() => {
          log.error(`Event loop remained active ${hardExitGraceMs}ms after shutdown; forcing process exit`);
          const code = typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : 1;
          process.exit(code);
        }, hardExitGraceMs);
        hardExitTimer.unref();
      });
  };

  const onSigint = () => triggerShutdown("SIGINT");
  const onSigterm = () => triggerShutdown("SIGTERM");

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      log.error(
        `Port ${appConfig.port} is already in use`,
        `Another server is already listening on that port. Stop it first or change ${portVariableName} for this runtime.`,
      );
    } else {
      log.error("HTTP server failed to start", error.message);
    }

    unbindSignals();
    if (hardExitTimer) {
      clearTimeout(hardExitTimer);
      hardExitTimer = null;
    }
    databaseManager.close();
    releaseActiveServerInstanceLock();
    process.exitCode = 1;
  });

  // This includes synchronous settings writes even when scanning is disabled.
  // Finish before starting the independent catalog writer or announcing ready;
  // failures must reach bootstrap's error handler, not escape an event callback.
  let startupAction: ReturnType<typeof scannerService.handleStartup>;
  try {
    startupAction = scannerService.handleStartup("startup");
  } catch (error) {
    unbindSignals();
    throw error;
  }

  server.listen(appConfig.port, appConfig.host, () => {
    if (shutdownCoordinator.isDraining()) {
      return;
    }

    logServerReady();
    startAutomaticRecoveryPoints();
    startUpstreamRadarScheduler();
    if (startupAction === "blocked") {
      log.info("Gallery watcher deferred until the library rebuild completes");
      startCatalogUpdates();
      return;
    }

    if (startupAction === "idle" && appConfig.isDevelopment && appConfig.galleryWatchEnabled) {
      log.info(
        "Gallery watcher idle until a user-triggered scan or rebuild starts it",
      );
    }

    localIngestStartupPromise = new Promise<void>((resolve) => {
      void runLocalIngestStartup({
        scanEnabled: appConfig.localIngestStartupScan,
        recoverInterruptedJobs: () => localIngestService.recoverInterruptedJobs(),
        getAllowlist: () => localIngestSettingsService.get().allowlist,
        scanInbox: () => localIngestService.scanInbox(),
        logInfo: (message) => log.info(message)
      }).catch((error: unknown) => {
        log.info("Local ingest startup recovery or compensation scan could not complete", error instanceof Error ? error.message : String(error));
      }).finally(() => {
        // Preserve local recovery's existing failure behavior while keeping its
        // startup writes ahead of catalog publication. HTTP need not await scans.
        startCatalogUpdates();
        resolve();
      });
    });
  });
}

void bootstrap().catch((error: unknown) => {
  log.error("Server startup failed", error);
  databaseManager.close();
  releaseActiveServerInstanceLock();
  process.exitCode = 1;
});
