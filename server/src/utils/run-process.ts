import * as childProcess from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SEVEN_ZIP_LIST_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
export const TASKKILL_TIMEOUT_MS = 10_000;
const POST_KILL_CLOSE_GRACE_MS = 2_000;

export type ProcessOverflowBehavior = 'truncate' | 'abort';

export type ProcessRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  aborted?: boolean;
};

export type ProcessBinaryRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  aborted?: boolean;
};

export interface RunProcessOptions extends childProcess.SpawnOptionsWithoutStdio {
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  overflowBehavior?: ProcessOverflowBehavior;
  signal?: AbortSignal;
}

export class ProcessTimeoutError extends Error {
  readonly code = 'PROCESS_TIMEOUT';

  constructor() {
    super('Process timed out and its process tree was terminated');
    this.name = 'ProcessTimeoutError';
  }
}

export class ProcessAbortedError extends Error {
  readonly code = 'ABORT_ERR';
  readonly aborted = true;

  constructor(message = 'Process was aborted and its process tree was terminated') {
    super(message);
    this.name = 'ProcessAbortedError';
  }
}

export class ProcessOutputLimitError extends Error {
  readonly code = 'PROCESS_OUTPUT_LIMIT_EXCEEDED';

  constructor(
    readonly stream: 'stdout' | 'stderr',
    readonly limitBytes: number
  ) {
    super(`Process ${stream} exceeded maximum buffer limit of ${limitBytes} bytes`);
    this.name = 'ProcessOutputLimitError';
  }
}

function normalizeLimitBytes(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function runTaskkill(pid: number, timeoutMs = TASKKILL_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    let killer: childProcess.ChildProcess;
    try {
      killer = childProcess.spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      try {
        killer.kill('SIGKILL');
      } catch {
        // Ignore taskkill force-kill errors after timeout.
      }
      done();
    }, Math.max(100, timeoutMs));
    timer.unref?.();

    killer.once('error', done);
    killer.once('close', done);
  });
}

export async function killProcessTree(pid: number, timeoutMs = TASKKILL_TIMEOUT_MS): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await runTaskkill(pid, timeoutMs);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code !== 'ESRCH') throw fallbackError;
      }
    }
  }
}

export const terminateProcessTree = killProcessTree;

export function runProcessWithTimeout(
  command: string,
  args: string[],
  timeoutMs: number,
  options: RunProcessOptions = {}
): Promise<ProcessRunResult> {
  const {
    maxStdoutBytes: rawMaxStdoutBytes,
    maxStderrBytes: rawMaxStderrBytes,
    overflowBehavior = 'truncate',
    signal,
    ...spawnOptions
  } = options;

  if (signal?.aborted) {
    return Promise.reject(new ProcessAbortedError());
  }

  const maxStdoutBytes = normalizeLimitBytes(rawMaxStdoutBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const maxStderrBytes = normalizeLimitBytes(rawMaxStderrBytes, DEFAULT_MAX_OUTPUT_BYTES);

  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(command, args, {
      ...spawnOptions,
      detached: process.platform === 'win32' ? false : true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    let closed = false;
    let closeResult: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let terminating = false;
    let terminationFinished = false;
    let terminationError: Error | null = null;
    let settled = false;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (postKillTimer !== undefined) clearTimeout(postKillTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (forceAfterKill = false): void => {
      if (settled) return;
      if (!forceAfterKill && (!closed || (terminating && !terminationFinished))) return;
      settled = true;
      cleanupListeners();

      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();

      if (terminationError) {
        reject(terminationError);
        return;
      }

      const result: ProcessRunResult = {
        code: closeResult?.code ?? null,
        signal: closeResult?.signal ?? null,
        stdout,
        stderr
      };
      if (stdoutTruncated) result.stdoutTruncated = true;
      if (stderrTruncated) result.stderrTruncated = true;
      resolve(result);
    };

    const triggerTermination = (error: Error): void => {
      if (terminating || closed || settled) return;
      terminating = true;
      terminationError = error;
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);

      const pid = child.pid;
      const onTreeKilled = (): void => {
        terminationFinished = true;
        if (!closed) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Child may already have exited.
          }
          child.stdout.destroy();
          child.stderr.destroy();
          postKillTimer = setTimeout(() => finish(true), POST_KILL_CLOSE_GRACE_MS);
          postKillTimer.unref?.();
        }
        finish();
      };

      if (!pid) {
        onTreeKilled();
        return;
      }

      void killProcessTree(pid).catch(() => undefined).finally(onTreeKilled);
    };

    const onAbort = (): void => {
      triggerTermination(new ProcessAbortedError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Decode accepted UTF-8 bytes incrementally so multi-byte characters split
    // across pipe chunks stay intact while capping memory strictly.
    child.stdout.on('data', (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (stdoutTruncated) return;
      if (stdoutBytes + chunk.length <= maxStdoutBytes) {
        stdoutBytes += chunk.length;
        stdout += stdoutDecoder.write(chunk);
        return;
      }
      if (overflowBehavior === 'abort') {
        stdoutTruncated = true;
        triggerTermination(new ProcessOutputLimitError('stdout', maxStdoutBytes));
        return;
      }
      const remaining = Math.max(0, maxStdoutBytes - stdoutBytes);
      if (remaining > 0) {
        stdoutBytes += remaining;
        stdout += stdoutDecoder.write(chunk.subarray(0, remaining));
      }
      stdoutTruncated = true;
    });

    child.stderr.on('data', (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (stderrTruncated) return;
      if (stderrBytes + chunk.length <= maxStderrBytes) {
        stderrBytes += chunk.length;
        stderr += stderrDecoder.write(chunk);
        return;
      }
      if (overflowBehavior === 'abort') {
        stderrTruncated = true;
        triggerTermination(new ProcessOutputLimitError('stderr', maxStderrBytes));
        return;
      }
      const remaining = Math.max(0, maxStderrBytes - stderrBytes);
      if (remaining > 0) {
        stderrBytes += remaining;
        stderr += stderrDecoder.write(chunk.subarray(0, remaining));
      }
      stderrTruncated = true;
    });

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    });

    child.once('close', (code, exitSignal) => {
      closed = true;
      closeResult = { code, signal: exitSignal };
      finish();
    });

    const timer: ReturnType<typeof setTimeout> | undefined =
      Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? setTimeout(() => {
            triggerTermination(new ProcessTimeoutError());
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
  });
}

/**
 * Binary-stdout variant of runProcessWithTimeout for image/media pipe output
 * (e.g. FFmpeg image2pipe PNG). Collects raw Buffer chunks without UTF-8
 * decoding and defaults overflowBehavior to 'abort' to prevent corrupt bytes.
 */
export function runProcessBinaryWithTimeout(
  command: string,
  args: string[],
  timeoutMs: number,
  options: RunProcessOptions = {}
): Promise<ProcessBinaryRunResult> {
  const {
    maxStdoutBytes: rawMaxStdoutBytes,
    maxStderrBytes: rawMaxStderrBytes,
    overflowBehavior = 'abort',
    signal,
    ...spawnOptions
  } = options;

  if (signal?.aborted) {
    return Promise.reject(new ProcessAbortedError());
  }

  const maxStdoutBytes = normalizeLimitBytes(rawMaxStdoutBytes, 16 * 1024 * 1024);
  const maxStderrBytes = normalizeLimitBytes(rawMaxStderrBytes, DEFAULT_MAX_OUTPUT_BYTES);

  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(command, args, {
      ...spawnOptions,
      detached: process.platform === 'win32' ? false : true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const stdoutChunks: Buffer[] = [];
    const stderrDecoder = new StringDecoder('utf8');
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    let closed = false;
    let closeResult: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let terminating = false;
    let terminationFinished = false;
    let terminationError: Error | null = null;
    let settled = false;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupListeners = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (postKillTimer !== undefined) clearTimeout(postKillTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (forceAfterKill = false): void => {
      if (settled) return;
      if (!forceAfterKill && (!closed || (terminating && !terminationFinished))) return;
      settled = true;
      cleanupListeners();

      stderr += stderrDecoder.end();

      if (terminationError) {
        reject(terminationError);
        return;
      }

      const result: ProcessBinaryRunResult = {
        code: closeResult?.code ?? null,
        signal: closeResult?.signal ?? null,
        stdout: stdoutChunks.length === 1 ? stdoutChunks[0]! : Buffer.concat(stdoutChunks, stdoutBytes),
        stderr
      };
      if (stdoutTruncated) result.stdoutTruncated = true;
      if (stderrTruncated) result.stderrTruncated = true;
      resolve(result);
    };

    const triggerTermination = (error: Error): void => {
      if (terminating || closed || settled) return;
      terminating = true;
      terminationError = error;
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);

      const pid = child.pid;
      const onTreeKilled = (): void => {
        terminationFinished = true;
        if (!closed) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Child may already have exited.
          }
          child.stdout.destroy();
          child.stderr.destroy();
          postKillTimer = setTimeout(() => finish(true), POST_KILL_CLOSE_GRACE_MS);
          postKillTimer.unref?.();
        }
        finish();
      };

      if (!pid) {
        onTreeKilled();
        return;
      }

      void killProcessTree(pid).catch(() => undefined).finally(onTreeKilled);
    };

    const onAbort = (): void => {
      triggerTermination(new ProcessAbortedError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (stdoutTruncated) return;
      if (stdoutBytes + chunk.length <= maxStdoutBytes) {
        stdoutBytes += chunk.length;
        stdoutChunks.push(chunk);
        return;
      }
      if (overflowBehavior === 'abort') {
        stdoutTruncated = true;
        triggerTermination(new ProcessOutputLimitError('stdout', maxStdoutBytes));
        return;
      }
      const remaining = Math.max(0, maxStdoutBytes - stdoutBytes);
      if (remaining > 0) {
        stdoutBytes += remaining;
        stdoutChunks.push(chunk.subarray(0, remaining));
      }
      stdoutTruncated = true;
    });

    child.stderr.on('data', (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (stderrTruncated) return;
      if (stderrBytes + chunk.length <= maxStderrBytes) {
        stderrBytes += chunk.length;
        stderr += stderrDecoder.write(chunk);
        return;
      }
      if (overflowBehavior === 'abort') {
        stderrTruncated = true;
        triggerTermination(new ProcessOutputLimitError('stderr', maxStderrBytes));
        return;
      }
      const remaining = Math.max(0, maxStderrBytes - stderrBytes);
      if (remaining > 0) {
        stderrBytes += remaining;
        stderr += stderrDecoder.write(chunk.subarray(0, remaining));
      }
      stderrTruncated = true;
    });

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    });

    child.once('close', (code, exitSignal) => {
      closed = true;
      closeResult = { code, signal: exitSignal };
      finish();
    });

    const timer: ReturnType<typeof setTimeout> | undefined =
      Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? setTimeout(() => {
            triggerTermination(new ProcessTimeoutError());
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
  });
}
