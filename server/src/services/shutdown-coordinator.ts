export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 30_000;

export const SHUTDOWN_HOOK_PRIORITY = {
  STOP_TRIGGERS: 10,
  DRAIN_WORK: 50,
  MAINTENANCE_LOCK: 60,
  CLEANUP: 90
} as const;

export const SERVICE_SHUTTING_DOWN_CODE = 'SERVICE_SHUTTING_DOWN';
export const SERVICE_SHUTTING_DOWN_MESSAGE = 'Server is shutting down and not accepting new write requests.';

export class ServiceShuttingDownError extends Error {
  readonly code = SERVICE_SHUTTING_DOWN_CODE;
  readonly status = 503;

  constructor(message = SERVICE_SHUTTING_DOWN_MESSAGE) {
    super(message);
    this.name = 'ServiceShuttingDownError';
  }
}

export interface ShutdownHttpServer {
  readonly listening?: boolean;
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface RegisterDrainHookOptions {
  priority?: number;
  critical?: boolean;
}

export interface ShutdownHookFailure {
  name: string;
  error: string;
  critical: boolean;
  timedOut: boolean;
}

export interface ShutdownResult {
  reason: string;
  timedOut: boolean;
  completedHooks: string[];
  failedHooks: ShutdownHookFailure[];
  elapsedMs: number;
  exitCode: 0 | 1;
}

export interface ShutdownCoordinatorOptions {
  drainTimeoutMs?: number;
  now?: () => number;
}

export interface ShutdownRunOptions {
  drainTimeoutMs?: number;
  server?: ShutdownHttpServer | null;
}

type DrainHookFn = () => Promise<void> | void;

interface RegisteredDrainHook {
  sequence: number;
  name: string;
  fn: DrainHookFn;
  priority: number;
  critical: boolean;
}

type TimedOutcome<T> =
  | { timedOut: false; rejected: false; value: T }
  | { timedOut: false; rejected: true; error: unknown }
  | { timedOut: true };

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function normalizeTimeoutMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  }
  return Math.max(1, Math.floor(value));
}

function waitWithRemainingTime<T>(promise: Promise<T>, remainingMs: number): Promise<TimedOutcome<T>> {
  // Always observe rejections so a late failure after timeout never triggers unhandledRejection.
  const settledPromise: Promise<TimedOutcome<T>> = promise.then(
    (value) => ({ timedOut: false as const, rejected: false as const, value }),
    (error: unknown) => ({ timedOut: false as const, rejected: true as const, error })
  );

  if (remainingMs <= 0) {
    return Promise.resolve({ timedOut: true as const });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<TimedOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true as const }), remainingMs);
    timer.unref?.();
  });

  return Promise.race([settledPromise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

export class ShutdownCoordinator {
  private draining = false;
  private shutdownPromise: Promise<ShutdownResult> | null = null;
  private abortController = new AbortController();
  private httpServer: ShutdownHttpServer | null = null;
  private databaseCloseHook: DrainHookFn | null = null;
  private readonly hooks = new Map<number, RegisteredDrainHook>();
  private nextSequence = 1;
  private readonly defaultDrainTimeoutMs: number;
  private drainTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: ShutdownCoordinatorOptions = {}) {
    this.defaultDrainTimeoutMs = normalizeTimeoutMs(options.drainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS);
    this.drainTimeoutMs = this.defaultDrainTimeoutMs;
    this.now = options.now ?? (() => Date.now());
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  isDraining(): boolean {
    return this.draining;
  }

  assertNotDraining(operation?: string): void {
    if (!this.draining) {
      return;
    }
    throw new ServiceShuttingDownError(
      operation
        ? `Server is shutting down and cannot start ${operation}.`
        : SERVICE_SHUTTING_DOWN_MESSAGE
    );
  }

  configure(options: { drainTimeoutMs?: number }): void {
    if (options.drainTimeoutMs !== undefined) {
      this.drainTimeoutMs = normalizeTimeoutMs(options.drainTimeoutMs);
    }
  }

  setHttpServer(server: ShutdownHttpServer | null): () => void {
    this.httpServer = server;
    return () => {
      if (this.httpServer === server) {
        this.httpServer = null;
      }
    };
  }

  setDatabaseCloseHook(hook: DrainHookFn | null): () => void {
    this.databaseCloseHook = hook;
    return () => {
      if (this.databaseCloseHook === hook) {
        this.databaseCloseHook = null;
      }
    };
  }

  registerDrainHook(
    name: string,
    hook: DrainHookFn,
    options: RegisterDrainHookOptions = {}
  ): () => void {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('Drain hook name must be non-empty.');
    }
    const sequence = this.nextSequence++;
    this.hooks.set(sequence, {
      sequence,
      name: trimmedName,
      fn: hook,
      priority: options.priority ?? SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK,
      critical: options.critical ?? true
    });
    return () => {
      this.hooks.delete(sequence);
    };
  }

  shutdown(reason: string, options: ShutdownRunOptions = {}): Promise<ShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.draining = true;
    this.abortController.abort(new ServiceShuttingDownError(`Server shutting down (${reason}).`));
    this.shutdownPromise = this.executeShutdown(reason, options);
    return this.shutdownPromise;
  }

  resetForTest(): void {
    this.draining = false;
    this.shutdownPromise = null;
    this.abortController = new AbortController();
    this.httpServer = null;
    this.databaseCloseHook = null;
    this.hooks.clear();
    this.nextSequence = 1;
    this.drainTimeoutMs = this.defaultDrainTimeoutMs;
  }

  private async executeShutdown(reason: string, options: ShutdownRunOptions): Promise<ShutdownResult> {
    const timeoutMs = normalizeTimeoutMs(options.drainTimeoutMs ?? this.drainTimeoutMs);
    const startedAt = this.now();
    const deadline = startedAt + timeoutMs;
    const remainingMs = () => Math.max(0, deadline - this.now());

    const completedHooks: string[] = [];
    const failedHooks: ShutdownHookFailure[] = [];
    let timedOut = false;

    // Step 2: Stop accepting new HTTP connections and close idle keep-alive sockets.
    const server = options.server !== undefined ? options.server : this.httpServer;
    if (server) {
      if (server.listening === false) {
        try {
          server.closeIdleConnections?.();
        } catch {
          // Ignore errors on an already closed server.
        }
        completedHooks.push('http-server');
      } else {
        const httpClosePromise = new Promise<void>((resolve, reject) => {
          try {
            server.close((error?: Error) => {
              if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                reject(error);
                return;
              }
              resolve();
            });
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ERR_SERVER_NOT_RUNNING') {
              resolve();
            } else {
              reject(error);
            }
          }
        });

        try {
          server.closeIdleConnections?.();
        } catch {
          // Best-effort idle socket closure; server.close remains authoritative.
        }

        const outcome = await waitWithRemainingTime(httpClosePromise, remainingMs());
        if (outcome.timedOut) {
          timedOut = true;
          failedHooks.push({
            name: 'http-server',
            error: `HTTP server close timed out after ${timeoutMs}ms`,
            critical: true,
            timedOut: true
          });
          try {
            server.closeAllConnections?.();
          } catch {
            // Best-effort cleanup after drain timeout has elapsed.
          }
        } else if (outcome.rejected) {
          failedHooks.push({
            name: 'http-server',
            error: formatError(outcome.error),
            critical: true,
            timedOut: false
          });
        } else {
          completedHooks.push('http-server');
        }
      }
    }

    // Step 3: Run registered drain hooks in ascending (priority, registration order).
    const orderedHooks = [...this.hooks.values()].sort(
      (left, right) => (left.priority - right.priority) || (left.sequence - right.sequence)
    );

    const httpTimedOut = timedOut;
    for (const entry of orderedHooks) {
      if (timedOut) {
        // Even if HTTP server close timed out, still invoke lightweight STOP_TRIGGERS
        // (watcher, automatic recovery timer, catalog updater) best-effort so background
        // triggers stop firing new work before closing SQLite.
        if (!httpTimedOut || entry.priority > SHUTDOWN_HOOK_PRIORITY.STOP_TRIGGERS) {
          break;
        }
        const stopTriggerGraceMs = Math.min(1_000, timeoutMs);
        const stopOutcome = await waitWithRemainingTime(
          Promise.resolve().then(() => entry.fn()),
          stopTriggerGraceMs
        );
        if (stopOutcome.timedOut) {
          failedHooks.push({
            name: entry.name,
            error: `Stop trigger "${entry.name}" timed out after ${stopTriggerGraceMs}ms`,
            critical: entry.critical,
            timedOut: true
          });
        } else if (stopOutcome.rejected) {
          failedHooks.push({
            name: entry.name,
            error: formatError(stopOutcome.error),
            critical: entry.critical,
            timedOut: false
          });
        } else {
          completedHooks.push(entry.name);
        }
        continue;
      }

      const budgetMs = remainingMs();
      if (budgetMs <= 0) {
        timedOut = true;
        failedHooks.push({
          name: entry.name,
          error: `Shutdown drain timeout (${timeoutMs}ms) exceeded before hook started`,
          critical: entry.critical,
          timedOut: true
        });
        break;
      }

      const hookPromise = Promise.resolve().then(() => entry.fn());
      const outcome = await waitWithRemainingTime(hookPromise, budgetMs);
      if (outcome.timedOut) {
        timedOut = true;
        failedHooks.push({
          name: entry.name,
          error: `Drain hook "${entry.name}" timed out after ${timeoutMs}ms`,
          critical: entry.critical,
          timedOut: true
        });
        break;
      }

      if (outcome.rejected) {
        failedHooks.push({
          name: entry.name,
          error: formatError(outcome.error),
          critical: entry.critical,
          timedOut: false
        });
      } else {
        completedHooks.push(entry.name);
      }
    }

    // Step 4: Always invoke the registered SQLite database close callback last,
    // even if a drain hook failed or timed out.
    const databaseClose = this.databaseCloseHook;
    if (databaseClose) {
      const dbGraceMs = Math.max(remainingMs(), Math.min(5_000, timeoutMs));
      const dbClosePromise = Promise.resolve().then(() => databaseClose());
      const outcome = await waitWithRemainingTime(dbClosePromise, dbGraceMs);
      if (outcome.timedOut) {
        timedOut = true;
        failedHooks.push({
          name: 'database',
          error: `Database close timed out after ${dbGraceMs}ms`,
          critical: true,
          timedOut: true
        });
      } else if (outcome.rejected) {
        failedHooks.push({
          name: 'database',
          error: formatError(outcome.error),
          critical: true,
          timedOut: false
        });
      } else {
        completedHooks.push('database');
      }
    }

    const hasCriticalFailure = failedHooks.some((item) => item.critical);
    const exitCode: 0 | 1 = timedOut || hasCriticalFailure ? 1 : 0;
    const elapsedMs = Math.max(0, this.now() - startedAt);

    return {
      reason,
      timedOut,
      completedHooks,
      failedHooks,
      elapsedMs,
      exitCode
    };
  }
}

export const shutdownCoordinator = new ShutdownCoordinator();
