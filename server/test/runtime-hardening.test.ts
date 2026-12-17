import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync } from 'node:zlib';

import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  ApplicationRecoveryService,
  type ApplicationRecoveryConfig
} from '../src/services/application-recovery-core.js';
import { generateRecoveryPoint } from '../src/services/application-recovery-worker.js';
import {
  DiskSpaceGuard,
  estimateSqliteTotalBytesSync,
  InsufficientDiskSpaceError
} from '../src/services/disk-space-guard.js';
import {
  LOCAL_ADMISSION_LOCK_KEY,
  runAdmissionExclusive
} from '../src/services/local-admission-lock.js';
import { LocalAdmissionWebService } from '../src/services/local-admission-web-service.js';
import {
  assertArchiveListingSafe,
  assertSafeArchiveEntry,
  LocalIngestService
} from '../src/services/local-ingest-service.js';
import type { LocalIngestSettingsService } from '../src/services/local-ingest-settings-service.js';
import { LocalReviewWebService } from '../src/services/local-review-web-service.js';
import { readFirstZipTextFile } from '../src/services/place-service.js';
import {
  buildSafeRecycleEnv,
  RecycleBinAdapter
} from '../src/services/recycle-bin-adapter.js';
import {
  MovableImageSizeLimitError,
  readMovableImageMetadata
} from '../src/utils/movable-image-metadata.js';
import {
  clearProcessStartTimeCache,
  formatOwnerTokenWithIdentity,
  getCurrentProcessIdentity,
  getCurrentProcessStartTimeMs,
  inspectLockOwnerLiveness,
  isLockOwnerAlive,
  probeProcessStartTimeMs,
  writeReviewSessionOwnerIdentity
} from '../src/utils/process-identity.js';
import {
  ProcessAbortedError,
  ProcessOutputLimitError,
  ProcessTimeoutError,
  runProcessWithTimeout
} from '../src/utils/run-process.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

describe('runProcessWithTimeout hardening', () => {
  it('truncates noisy stdout and stderr safely at configured byte limits while draining pipes', async () => {
    const result = await runProcessWithTimeout(
      process.execPath,
      [
        '-e',
        'process.stdout.write("A".repeat(4096)); process.stderr.write("B".repeat(4096));'
      ],
      10_000,
      {
        maxStdoutBytes: 128,
        maxStderrBytes: 64,
        overflowBehavior: 'truncate'
      }
    );

    expect(result.code).toBe(0);
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBe(128);
    expect(Buffer.byteLength(result.stderr, 'utf8')).toBe(64);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
  });

  it('aborts and rejects with ProcessOutputLimitError when overflowBehavior is abort', async () => {
    await expect(
      runProcessWithTimeout(
        process.execPath,
        ['-e', 'process.stdout.write("X".repeat(8192));'],
        10_000,
        {
          maxStdoutBytes: 256,
          overflowBehavior: 'abort'
        }
      )
    ).rejects.toBeInstanceOf(ProcessOutputLimitError);
  });

  it('aborts cleanly via AbortSignal and tree-kills descendant processes', async () => {
    const root = await makeTempDir('cosgallery-abort-tree-');
    const logPath = path.join(root, 'descendant.log');
    const childScript = path.join(root, 'child.mjs');
    const parentScript = path.join(root, 'parent.mjs');
    await fsPromises.writeFile(
      childScript,
      `
        import fs from 'node:fs';
        const target = process.argv[2];
        fs.appendFileSync(target, 'started\\n');
        setInterval(() => fs.appendFileSync(target, 'tick\\n'), 25);
      `
    );
    await fsPromises.writeFile(
      parentScript,
      `
        import { spawn } from 'node:child_process';
        const child = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore', windowsHide: true });
        child.unref();
        setInterval(() => {}, 1000);
      `
    );

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 400);
    try {
      await expect(
        runProcessWithTimeout(process.execPath, [parentScript, childScript, logPath], 10_000, {
          signal: controller.signal
        })
      ).rejects.toBeInstanceOf(ProcessAbortedError);
    } finally {
      clearTimeout(abortTimer);
    }

    const sizeAfterAbort = fs.existsSync(logPath) ? (await fsPromises.stat(logPath)).size : 0;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const sizeLater = fs.existsSync(logPath) ? (await fsPromises.stat(logPath)).size : 0;
    expect(sizeLater).toBe(sizeAfterAbort);
  }, 15_000);

  it('rejects immediately when AbortSignal is already aborted and enforces timeout cleanup', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runProcessWithTimeout(process.execPath, ['-e', 'process.exit(0)'], 5_000, {
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(ProcessAbortedError);

    await expect(
      runProcessWithTimeout(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 250)
    ).rejects.toBeInstanceOf(ProcessTimeoutError);
  });
});

describe('RecycleBinAdapter hardening (NEW-10)', () => {
  it('builds a minimal env allowlist that never inherits archive passwords or auth secrets', () => {
    const env = buildSafeRecycleEnv('synthetic-target.txt', {
      SystemRoot: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32',
      TEMP: 'C:\\Temp',
      LOCAL_INGEST_ARCHIVE_PASSWORD: 'secret-archive-password',
      ARCHIVE_BRIDGE_TOKEN: 'secret-bridge-token',
      SESSION_SECRET: 'secret-session',
      CUSTOM_PRIVATE_KEY: 'do-not-leak'
    });

    expect(env.FOLDERGRAM_RECYCLE_TARGET).toBe('synthetic-target.txt');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.PATH).toBe('C:\\Windows\\System32');
    expect(env.TEMP).toBe('C:\\Temp');
    expect(env.LOCAL_INGEST_ARCHIVE_PASSWORD).toBeUndefined();
    expect(env.ARCHIVE_BRIDGE_TOKEN).toBeUndefined();
    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.CUSTOM_PRIVATE_KEY).toBeUndefined();
  });

  it('drains >64KB stdout without pipe deadlock and isolates secrets from the child process', async () => {
    const root = await makeTempDir('cosgallery-recycle-hardening-');
    const targetFile = path.join(root, 'sample.txt');
    const capturedEnvPath = path.join(root, 'child-env.json');
    await fsPromises.writeFile(targetFile, 'synthetic');

    const adapter = new RecycleBinAdapter({
      platform: 'win32',
      timeoutMs: 10_000,
      command: process.execPath,
      envSource: {
        ...process.env,
        LOCAL_INGEST_ARCHIVE_PASSWORD: 'top-secret-password',
        ARCHIVE_BRIDGE_TOKEN: 'top-secret-token'
      },
      argsBuilder: () => [
        '-e',
        `
          const fs = require('node:fs');
          process.stdout.write('X'.repeat(256 * 1024));
          fs.writeFileSync(${JSON.stringify(capturedEnvPath)}, JSON.stringify(process.env));
          fs.unlinkSync(process.env.FOLDERGRAM_RECYCLE_TARGET);
        `
      ]
    });

    const result = await adapter.recycle(targetFile);
    expect(result).toEqual({ targetPath: path.resolve(targetFile), recycled: true });

    const observedEnv = JSON.parse(await fsPromises.readFile(capturedEnvPath, 'utf8')) as Record<string, string>;
    expect(observedEnv.FOLDERGRAM_RECYCLE_TARGET).toBe(path.resolve(targetFile));
    expect(observedEnv.LOCAL_INGEST_ARCHIVE_PASSWORD).toBeUndefined();
    expect(observedEnv.ARCHIVE_BRIDGE_TOKEN).toBeUndefined();
  });

  it('terminates a stalled recycle child cleanly on timeout', async () => {
    const root = await makeTempDir('cosgallery-recycle-timeout-');
    const targetFile = path.join(root, 'stalled.txt');
    await fsPromises.writeFile(targetFile, 'keep');

    const adapter = new RecycleBinAdapter({
      platform: 'win32',
      timeoutMs: 300,
      command: process.execPath,
      argsBuilder: () => ['-e', 'setInterval(() => {}, 1000)']
    });

    await expect(adapter.recycle(targetFile)).rejects.toThrow(/timed out/i);
    expect(fs.existsSync(targetFile)).toBe(true);
  });
});

describe('7-Zip archive bomb and path safety guards', () => {
  it('allows normal safe archive listings and returns measured metrics', () => {
    const listing = [
      '7-Zip 24.09',
      '----------',
      'Path = work-01/001.jpg',
      'Size = 524288',
      'Attributes = A',
      '',
      'Path = work-01/002.jpg',
      'Size = 1048576',
      'Attributes = A'
    ].join('\n');

    const summary = assertArchiveListingSafe(listing, 1_000_000);
    expect(summary.entryCount).toBe(2);
    expect(summary.totalUncompressedBytes).toBe(524_288 + 1_048_576);
    expect(summary.maxEntryBytes).toBe(1_048_576);
    expect(summary.compressionRatio).toBeCloseTo(1.572864, 4);
  });

  it('allows highly compressible small text files under the ratio threshold without false positives', () => {
    const listing = [
      '----------',
      'Path = notes.txt',
      'Size = 1048576',
      'Attributes = A'
    ].join('\n');

    const summary = assertArchiveListingSafe(listing, 1024);
    expect(summary.compressionRatio).toBe(1024);
    expect(summary.totalUncompressedBytes).toBe(1_048_576);
  });

  it('rejects zip-bomb total uncompressed size, single entry size, entry count, and extreme compression ratios', () => {
    const hugeTotal = [
      '----------',
      'Path = a.bin',
      `Size = ${20 * 1024 * 1024 * 1024}`,
      '',
      'Path = b.bin',
      `Size = ${20 * 1024 * 1024 * 1024}`
    ].join('\n');
    expect(() =>
      assertArchiveListingSafe(hugeTotal, 100_000_000, {
        maxSingleEntryBytes: 25 * 1024 * 1024 * 1024,
        maxTotalUncompressedBytes: 32 * 1024 * 1024 * 1024
      })
    ).toThrow(/total uncompressed size/i);

    const hugeSingle = [
      '----------',
      'Path = monster.bin',
      `Size = ${9 * 1024 * 1024 * 1024}`
    ].join('\n');
    expect(() => assertArchiveListingSafe(hugeSingle, 1_000_000_000)).toThrow(/single-entry/i);

    const manyEntries = [
      '----------',
      ...Array.from({ length: 6 }, (_, index) => `Path = file-${index}.jpg\nSize = 100\n`)
    ].join('\n');
    expect(() => assertArchiveListingSafe(manyEntries, 10_000, { maxEntries: 5 })).toThrow(/entry count/i);

    const bombRatio = [
      '----------',
      'Path = zeros.bin',
      `Size = ${512 * 1024 * 1024}`
    ].join('\n');
    expect(() => assertArchiveListingSafe(bombRatio, 100_000)).toThrow(/compression ratio/i);
  });

  it('rejects symlink/reparse attributes, ADS colons, reserved Windows device names, and traversal', () => {
    const symlinkListing = [
      '----------',
      'Path = escape-link',
      'Size = 0',
      'Attributes = D....L'
    ].join('\n');
    expect(() => assertArchiveListingSafe(symlinkListing, 1024)).toThrow(/symlink|reparse/i);

    const posixSymlink = [
      '----------',
      'Path = posix-link',
      'Size = 0',
      'Mode = lrwxrwxrwx'
    ].join('\n');
    expect(() => assertArchiveListingSafe(posixSymlink, 1024)).toThrow(/symlink|reparse/i);

    for (const unsafePath of [
      '../escape.jpg',
      'sub/../../escape.jpg',
      '/etc/passwd',
      'photo.jpg:hidden.exe',
      'folder/CON.jpg',
      'PRN',
      'AUX.txt',
      'sub/NUL',
      'COM1.jpg',
      'LPT9.mp4'
    ]) {
      expect(() => assertSafeArchiveEntry(unsafePath), unsafePath).toThrow(/unsafe path/i);
    }
  });
});

describe('process-identity PID-reuse protection across all 4 lock sites', () => {
  it('detects reused PID via mismatched processStartTimeMs, handles ESRCH, and supports legacy heartbeat fallback', () => {
    const nowMs = Date.now();
    const myStart = getCurrentProcessStartTimeMs();

    // Same PID as current process, matching start time -> alive.
    expect(
      inspectLockOwnerLiveness(
        { pid: process.pid, processStartTimeMs: myStart, hostname: os.hostname() },
        { nowMs }
      )
    ).toEqual({ alive: true, reason: 'alive' });

    // Same PID as current process, start time off by > 5s -> PID was reused -> stale!
    expect(
      inspectLockOwnerLiveness(
        { pid: process.pid, processStartTimeMs: myStart - 60_000, hostname: os.hostname() },
        { nowMs }
      )
    ).toEqual({ alive: false, reason: 'stale_pid_reused' });

    // Dead PID (ESRCH) -> dead.
    expect(
      inspectLockOwnerLiveness(
        { pid: 999_999, processStartTimeMs: nowMs - 10_000, hostname: os.hostname() },
        { nowMs, checkPidExists: () => 'dead' }
      )
    ).toEqual({ alive: false, reason: 'dead' });

    // Different PID alive, probed start time differs by > 5s -> PID reused -> stale!
    expect(
      inspectLockOwnerLiveness(
        { pid: 4242, processStartTimeMs: nowMs - 120_000, hostname: os.hostname() },
        {
          nowMs,
          currentPid: 1000,
          checkPidExists: () => 'alive',
          probeStartTime: () => nowMs - 5_000
        }
      )
    ).toEqual({ alive: false, reason: 'stale_pid_reused' });

    // Legacy { pid }-only lock with fresh/absent heartbeat -> alive; with expired heartbeat -> stale.
    expect(
      isLockOwnerAlive(
        { pid: 4242 },
        { nowMs, currentPid: 1000, checkPidExists: () => 'alive', probeStartTime: () => null }
      )
    ).toBe(true);
    expect(
      inspectLockOwnerLiveness(
        { pid: 4242, heartbeatAt: new Date(nowMs - 60 * 60_000).toISOString() },
        {
          nowMs,
          currentPid: 1000,
          staleAfterMs: 10 * 60_000,
          checkPidExists: () => 'alive',
          probeStartTime: () => null
        }
      )
    ).toEqual({ alive: false, reason: 'stale_expired' });

    // Different hostname relies on heartbeat lease.
    expect(
      inspectLockOwnerLiveness(
        {
          pid: process.pid,
          hostname: 'other-machine.local',
          heartbeatAt: new Date(nowMs - 60 * 60_000).toISOString()
        },
        { nowMs, staleAfterMs: 10 * 60_000 }
      )
    ).toEqual({ alive: false, reason: 'stale_expired' });
  });

  it('uses bounded .NET GetProcessById probe without sync retry chaining, caches positive results, and trips cooldown on consecutive ETIMEDOUTs', () => {
    clearProcessStartTimeCache();
    const targetPid = process.pid + 700_001;
    const timeoutErr = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const expectedStart = 1_750_000_000_123;
    const t0 = 1_800_000_000_000;

    // 1) Single transient ETIMEDOUT makes only 1 bounded attempt (<= 5s), is NOT cached, and next call succeeds immediately.
    const calls1: Array<{ cmd: string; args: readonly string[]; timeout?: number }> = [];
    const mockSpawnTransientThenOk = vi.fn((cmd: string, args?: readonly string[], opts?: { timeout?: number }) => {
      calls1.push({ cmd, args: args ?? [], timeout: opts?.timeout });
      if (calls1.length === 1) {
        return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM', error: timeoutErr };
      }
      return { pid: 0, output: [], stdout: `${expectedStart}\r\n`, stderr: '', status: 0, signal: null };
    });

    expect(
      probeProcessStartTimeMs(targetPid, {
        platform: 'win32',
        nowMs: t0,
        spawnSync: mockSpawnTransientThenOk as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBeNull();
    expect(calls1).toHaveLength(1);
    expect(calls1[0]!.cmd).toBe('powershell.exe');
    expect(calls1[0]!.args.join(' ')).toContain('[System.Diagnostics.Process]::GetProcessById(');
    expect(calls1[0]!.args.join(' ')).not.toContain('Get-Process');
    expect(calls1[0]!.timeout).toBe(5_000);

    // Immediate next call recovers and caches positive start time for 10s.
    expect(
      probeProcessStartTimeMs(targetPid, {
        platform: 'win32',
        nowMs: t0 + 100,
        spawnSync: mockSpawnTransientThenOk as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBe(expectedStart);
    expect(calls1).toHaveLength(2);

    // Positive cache hit at +5s avoids spawning PowerShell again.
    expect(
      probeProcessStartTimeMs(targetPid, {
        platform: 'win32',
        nowMs: t0 + 5_100,
        spawnSync: mockSpawnTransientThenOk as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBe(expectedStart);
    expect(calls1).toHaveLength(2);

    // 2) Two consecutive ETIMEDOUTs open a 15s circuit breaker so live HTTP handlers skip spawnSync until cooldown expires.
    clearProcessStartTimeCache();
    const targetPid2 = targetPid + 1;
    let spawnCount = 0;
    const mockSpawnRepeatedTimeouts = vi.fn(() => {
      spawnCount += 1;
      if (spawnCount <= 2) {
        return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM', error: timeoutErr };
      }
      return { pid: 0, output: [], stdout: `${expectedStart}\r\n`, stderr: '', status: 0, signal: null };
    });

    expect(
      probeProcessStartTimeMs(targetPid2, {
        platform: 'win32',
        nowMs: t0,
        spawnSync: mockSpawnRepeatedTimeouts as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBeNull();
    expect(spawnCount).toBe(1);

    // 2nd consecutive timeout trips the 15s breaker.
    expect(
      probeProcessStartTimeMs(targetPid2, {
        platform: 'win32',
        nowMs: t0 + 1_000,
        spawnSync: mockSpawnRepeatedTimeouts as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBeNull();
    expect(spawnCount).toBe(2);

    // During cooldown (+10s), probe returns null immediately with 0 spawnSync calls (even for another PID).
    expect(
      probeProcessStartTimeMs(targetPid2 + 1, {
        platform: 'win32',
        nowMs: t0 + 10_000,
        spawnSync: mockSpawnRepeatedTimeouts as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBeNull();
    expect(spawnCount).toBe(2);

    // After 15s cooldown elapses (+16_001ms), probe resumes and succeeds.
    expect(
      probeProcessStartTimeMs(targetPid2, {
        platform: 'win32',
        nowMs: t0 + 16_001,
        spawnSync: mockSpawnRepeatedTimeouts as unknown as typeof import('node:child_process').spawnSync
      })
    ).toBe(expectedStart);
    expect(spawnCount).toBe(3);

    clearProcessStartTimeCache();
  });

  it('reclaims a reused-PID lock in local-admission-lock.ts (both same-PID and live child-PID reuse)', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true
    });
    await once(child, 'spawn');
    try {
      // Case 1: Lock holds current PID but with a stale start time -> PID reused -> reclaimed!
      const staleSamePid = {
        pid: process.pid,
        processStartTimeMs: getCurrentProcessStartTimeMs() - 3_600_000,
        hostname: os.hostname(),
        acquiredAt: new Date(Date.now() - 3_600_000).toISOString(),
        heartbeatAt: new Date().toISOString(),
        token: 'reused-same-pid',
        kind: 'admission'
      };
      db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?)').run(
        LOCAL_ADMISSION_LOCK_KEY,
        JSON.stringify(staleSamePid)
      );

      let acquiredToken = '';
      await runAdmissionExclusive(db, async () => {
        const stored = JSON.parse(
          (db.prepare('SELECT value FROM app_settings WHERE key=?').get(LOCAL_ADMISSION_LOCK_KEY) as { value: string }).value
        );
        acquiredToken = stored.token;
        expect(stored.pid).toBe(process.pid);
        expect(typeof stored.processStartTimeMs).toBe('number');
      });
      expect(acquiredToken).not.toBe('reused-same-pid');

      // Case 2: Lock holds a live foreign PID with a mismatched old start time -> reclaimed via OS start-time check!
      const staleChildPid = {
        pid: child.pid,
        processStartTimeMs: Date.now() - 24 * 3_600_000,
        hostname: os.hostname(),
        acquiredAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
        heartbeatAt: new Date().toISOString(),
        token: 'reused-child-pid',
        kind: 'admission'
      };
      db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?)').run(
        LOCAL_ADMISSION_LOCK_KEY,
        JSON.stringify(staleChildPid)
      );

      let reclaimed = false;
      await runAdmissionExclusive(db, async () => {
        reclaimed = true;
      });
      expect(reclaimed).toBe(true);
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      db.close();
    }
  }, 15_000);

  it('reclaims a reused-PID lock in application-recovery-worker and reports interrupted in getStatus()', async () => {
    const root = await makeTempDir('cosgallery-recovery-pid-reuse-');
    const sourceDbPath = path.join(root, 'data', 'gallery.sqlite');
    await fsPromises.mkdir(path.dirname(sourceDbPath), { recursive: true });
    const db = new DatabaseSync(sourceDbPath);
    try {
      db.exec("CREATE TABLE facts(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO facts VALUES(1, 'ok');");
    } finally {
      db.close();
    }

    const config: ApplicationRecoveryConfig = {
      backupRoot: path.join(root, 'backups'),
      sourceDbPath,
      instanceId: 'pid-reuse-test',
      codeVersion: 'test',
      configFiles: [],
      forbiddenRoots: []
    };
    const lockDir = path.join(config.backupRoot, '.recovery-lock');
    await fsPromises.mkdir(lockDir, { recursive: true });
    await fsPromises.writeFile(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        processStartTimeMs: getCurrentProcessStartTimeMs() - 3_600_000,
        hostname: os.hostname(),
        acquiredAt: new Date(Date.now() - 3_600_000).toISOString(),
        heartbeatAt: new Date().toISOString(),
        id: 'stale-reused-pid',
        startedAt: new Date().toISOString(),
        reason: 'manual'
      })
    );

    const service = new ApplicationRecoveryService(config);
    expect(service.getStatus().active).toBeNull();
    expect(service.getStatus().lastFailure?.code).toBe('RECOVERY_INTERRUPTED');

    const point = await generateRecoveryPoint(config, 'manual');
    expect(point.status).toBe('success');
  });

  it('treats reused-PID rows in local-admission-web-service and local-review-web-service as interrupted', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO archive_catalog_creators (
           id, canonical_name, normalized_name, preference, effective_rating,
           seed_source, seed_source_creator_id, created_at, updated_at
         ) VALUES (1, 'Creator One', 'creatorone', 'liked', 'R15', 'test', 'c1', ?, ?)`
      ).run(now, now);

      const staleIdentity = {
        ...getCurrentProcessIdentity(),
        processStartTimeMs: getCurrentProcessStartTimeMs() - 3_600_000
      };
      const staleToken = formatOwnerTokenWithIdentity('batch-token', staleIdentity);
      db.prepare(
        `INSERT INTO local_admission_web_batches (
           id, creator_id, input_root, state, created_at, updated_at, context_json, owner_pid, owner_token
         ) VALUES ('batch-1', 1, '/tmp/in', 'running', ?, ?, '{}', ?, ?)`
      ).run(now, now, process.pid, staleToken);

      const admissionWeb = new LocalAdmissionWebService(db, os.tmpdir());
      expect(admissionWeb.get('batch-1').state).toBe('interrupted');

      db.prepare(
        `INSERT INTO local_review_web_sessions (
           id, creator_id, target_key, target_json, request_key, status, phase, owner_pid, created_at, updated_at
         ) VALUES ('rev-1', 1, 'admission:plan-1:item-1', '{"kind":"admission","planId":"plan-1","itemKey":"item-1"}', 'req-1', 'running', 'verifying', ?, ?, ?)`
      ).run(process.pid, now, now);
      writeReviewSessionOwnerIdentity(db, 'rev-1', staleIdentity);

      const reviewWeb = new LocalReviewWebService(db, { galleryRoot: os.tmpdir() });
      expect(reviewWeb.get('rev-1').status).toBe('interrupted');
    } finally {
      db.close();
    }
  });
});

describe('DiskSpaceGuard (NEW-13)', () => {
  it('passes with ample space and throws structured sanitized INSUFFICIENT_DISK_SPACE without raw paths', async () => {
    const root = await makeTempDir('cosgallery-disk-guard-');
    const nestedMissing = path.join(root, 'does-not-exist-yet', 'deep-dir');

    const ampleGuard = new DiskSpaceGuard({
      defaultReserveBytes: 2 * 1024 * 1024 * 1024,
      statfs: async () => ({ bavail: 10 * 1024 * 1024, bsize: 4096 }) // 40 GiB
    });
    const okResult = await ampleGuard.assertSufficientSpace({
      targetPath: nestedMissing,
      role: 'processingRoot',
      requiredBytes: 100 * 1024 * 1024
    });
    expect(okResult.ok).toBe(true);

    const lowGuard = new DiskSpaceGuard({
      defaultReserveBytes: 2 * 1024 * 1024 * 1024,
      statfs: async () => ({ bavail: 256 * 1024, bsize: 4096 }) // 1 GiB
    });
    let caught: unknown;
    try {
      await lowGuard.assertSufficientSpace({
        targetPath: nestedMissing,
        role: 'previewsDir',
        requiredBytes: 512 * 1024 * 1024
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InsufficientDiskSpaceError);
    const err = caught as InsufficientDiskSpaceError;
    expect(err.code).toBe('INSUFFICIENT_DISK_SPACE');
    expect(err.status).toBe(507);
    expect(err.message).toContain('previewsDir');
    expect(err.message).not.toContain(root);
    expect(err.message).not.toContain('does-not-exist-yet');
    expect(err.message).toMatch(/without deleting original gallery media or historical recovery points/i);
  });

  it('accounts for SQLite main + -wal + -shm sizes in recovery point preflight', async () => {
    const root = await makeTempDir('cosgallery-wal-space-');
    const dbPath = path.join(root, 'data', 'gallery.sqlite');
    await fsPromises.mkdir(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, body TEXT);');
    db.close();

    // Write a large synthetic -wal file alongside the small main DB.
    const walBytes = 4 * 1024 * 1024;
    await fsPromises.writeFile(`${dbPath}-wal`, Buffer.alloc(walBytes, 1));
    const totalMeasured = estimateSqliteTotalBytesSync(dbPath);
    expect(totalMeasured).toBeGreaterThanOrEqual(walBytes);

    // Mock statfsSync to allow main DB alone + reserve, but NOT (main + wal) * 2 + 16 MiB + reserve.
    const mainOnlySize = (await fsPromises.stat(dbPath)).size;
    const tightAvailable = mainOnlySize * 2 + 16 * 1024 * 1024 + 1024 * 1024;
    vi.stubEnv('COSGALLERY_DISK_MIN_RESERVE_BYTES', '0');
    vi.spyOn(fs, 'statfsSync').mockReturnValue({
      bavail: Math.floor(tightAvailable / 4096),
      bsize: 4096
    } as never);

    try {
      await expect(
        generateRecoveryPoint(
          {
            backupRoot: path.join(root, 'backups'),
            sourceDbPath: dbPath,
            instanceId: 'wal-preflight',
            codeVersion: 'test',
            configFiles: [],
            forbiddenRoots: []
          },
          'manual'
        )
      ).rejects.toMatchObject({ code: 'RECOVERY_NO_SPACE' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('fails local ingest cleanly with recoverable INSUFFICIENT_DISK_SPACE before extraction', async () => {
    const root = await makeTempDir('cosgallery-ingest-low-disk-');
    const libraryRoot = path.join(root, 'library');
    const inboxRoot = path.join(root, 'inbox');
    const processingRoot = path.join(root, 'processing');
    const creatorName = 'Creator LowDisk';
    await Promise.all([libraryRoot, inboxRoot, processingRoot].map((d) => fsPromises.mkdir(d, { recursive: true })));
    const sourcePath = path.join(inboxRoot, creatorName, '001.7z');
    await fsPromises.mkdir(path.dirname(sourcePath), { recursive: true });
    await fsPromises.writeFile(sourcePath, 'synthetic archive');

    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO archive_catalog_creators (
         id, canonical_name, normalized_name, preference, effective_rating,
         seed_source, seed_source_creator_id, created_at, updated_at
       ) VALUES (1, ?, ?, 'liked', 'R15', 'test', 'c1', ?, ?)`
    ).run(creatorName, 'creatorlowdisk', now, now);
    db.prepare(
      `INSERT INTO archive_catalog_collections (
         id, creator_id, source, source_collection_id, title, observed_at,
         is_active, created_at, updated_at
       ) VALUES (1, 1, 'costuan', 'col1', 'Col', ?, 1, ?, ?)`
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO archive_catalog_works (id, creator_id, display_title, created_at, updated_at)
       VALUES (1, 1, 'Work 001', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO archive_catalog_source_works (
         id, work_id, collection_id, source, source_work_id, source_order,
         source_order_label, source_title, raw_title, media_summary, is_active,
         first_seen_at, last_seen_at
       ) VALUES (1, 1, 1, 'costuan', 'sw1', 1, 'NO.001', 'Work 001', 'Work 001', '1P', 1, ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO archive_catalog_download_tasks (
         id, source_work_id, provider, target_root, target_relative_directory,
         target_filename, status, created_at, updated_at
       ) VALUES (1, 1, 'baidu', 'inbox', ?, '001.7z', 'staged', ?, ?)`
    ).run(creatorName, now, now);

    const settings = {
      get: () => ({
        libraryRoot,
        inboxRoot,
        processingRoot,
        sevenZipPath: 'synthetic-7z',
        fileStableSeconds: 1,
        recycleAfterIngest: false,
        maxExtractionDepth: 2 as const,
        allowlist: [creatorName],
        archivePasswordConfigured: true
      }),
      getArchivePassword: () => 'pw'
    } as unknown as LocalIngestSettingsService;

    let clock = Date.now();
    let extractCalled = false;
    const lowDiskGuard = new DiskSpaceGuard({
      defaultReserveBytes: 2 * 1024 * 1024 * 1024,
      statfs: async () => ({ bavail: 100 * 1024, bsize: 4096 }) // ~400 MiB
    });
    const service = new LocalIngestService(
      db,
      settings,
      { recycle: vi.fn(), smokeTest: vi.fn() } as unknown as RecycleBinAdapter,
      async () => undefined,
      {
        now: () => new Date(clock),
        expectedGalleryRoot: libraryRoot,
        diskSpaceGuard: lowDiskGuard,
        runCommand: async (_cmd, args) => {
          if (args[0] === 'l') {
            return { code: 0, stdout: '----------\nPath = 001.7zz\nSize = 104857600\n', stderr: '' };
          }
          if (args[0] === 't') return { code: 0, stdout: '', stderr: '' };
          extractCalled = true;
          return { code: 0, stdout: '', stderr: '' };
        }
      }
    );

    try {
      await service.scanInbox();
      clock += 2_000;
      const discovery = await service.scanInbox();
      const job = await service.runJob(discovery.jobs[0]!.id);
      expect(extractCalled).toBe(false);
      expect(job.status).toBe('failed');
      expect(job.errorCode).toBe('INSUFFICIENT_DISK_SPACE');
      expect(job.errorDetail).not.toContain(root);
    } finally {
      db.close();
    }
  });
});

describe('movable-image-metadata and place-service bounds', () => {
  it('rejects oversized image files cleanly without reading them into memory', async () => {
    const root = await makeTempDir('cosgallery-movable-limit-');
    const validPath = path.join(root, 'valid.jpg');
    const oversizedPath = path.join(root, 'oversized.jpg');
    const jpeg = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#336699' }
    })
      .jpeg()
      .toBuffer();
    await fsPromises.writeFile(validPath, jpeg);
    await fsPromises.writeFile(oversizedPath, Buffer.concat([jpeg, Buffer.alloc(4096)]));

    const meta = await readMovableImageMetadata(validPath, { maxBytes: 1024 * 1024 });
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(8);

    await expect(
      readMovableImageMetadata(oversizedPath, { maxBytes: 1024 })
    ).rejects.toBeInstanceOf(MovableImageSizeLimitError);
  });

  it('rejects GeoNames ZIP entries whose decompressed size exceeds the configured limit', () => {
    const payload = Buffer.alloc(64 * 1024, 0x41);
    const compressed = deflateRawSync(payload);
    const fileName = Buffer.from('cities500.txt', 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(payload.length, 22);
    header.writeUInt16LE(fileName.length, 26);
    header.writeUInt16LE(0, 28);
    const zip = Buffer.concat([header, fileName, compressed]);

    expect(readFirstZipTextFile(zip, 128 * 1024)).toHaveLength(64 * 1024);
    expect(() => readFirstZipTextFile(zip, 4 * 1024)).toThrow(/maximum uncompressed size/i);

    // Also reject a zip that lies about uncompressedSize = 0 in the local header (streaming bomb).
    const deceptiveHeader = Buffer.from(header);
    deceptiveHeader.writeUInt32LE(0, 22);
    const deceptiveZip = Buffer.concat([deceptiveHeader, fileName, compressed]);
    expect(() => readFirstZipTextFile(deceptiveZip, 4 * 1024)).toThrow(/maximum uncompressed size/i);
  });
});
