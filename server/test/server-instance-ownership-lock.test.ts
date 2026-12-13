import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { initializePersistentDatabase } from '../src/db/init-database.js';
import {
  acquireServerInstanceLock,
  inspectServerInstanceLock,
  resolveServerInstanceLockPaths,
  SERVER_INSTANCE_LOCK_ROLE,
  SERVER_INSTANCE_LOCK_VERSION,
  ServerInstanceLockError,
  type ServerInstanceLockOwner
} from '../src/services/server-instance-lock.js';
import { SHUTDOWN_HOOK_PRIORITY, ShutdownCoordinator } from '../src/services/shutdown-coordinator.js';
import {
  getCurrentProcessIdentity,
  getCurrentProcessStartTimeMs
} from '../src/utils/process-identity.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(testDir, '..');
const tsxLoader = pathToFileURL(path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function buildIsolatedProductionEnv(
  root: string,
  port: number,
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    COS_GALLERY_MODE: '1',
    DATA_ROOT: path.join(root, 'data'),
    DATA_DIR: path.join(root, 'data'),
    DB_DIR: path.join(root, 'data', 'db'),
    GALLERY_ROOT: path.join(root, 'data', 'gallery'),
    THUMBNAILS_DIR: path.join(root, 'data', 'thumbnails'),
    PREVIEWS_DIR: path.join(root, 'data', 'previews'),
    BACKUP_ROOT: path.join(root, 'backups'),
    APP_ENV_FILE: path.join(root, 'isolated.env'),
    APP_RUN_CONFIG_FILE: path.join(root, 'isolated.run.xml'),
    BACKUP_AUTO_ENABLED: 'false',
    LOCAL_INGEST_STARTUP_SCAN: 'false',
    DERIVATIVE_MODE: 'eager',
    SHUTDOWN_DRAIN_TIMEOUT_MS: '5000',
    SERVER_HOST: '127.0.0.1',
    SERVER_PORT: String(port),
    SERVER_ALLOWED_HOSTS: '',
    CSRF_TRUSTED_ORIGINS: ''
  };

  for (const key of [
    'VITEST',
    'VITEST_POOL_ID',
    'VITEST_WORKER_ID',
    'COSGALLERY_TEST_MIGRATION_TEMPLATE',
    'COSGALLERY_TEST_MIGRATION_TEMPLATE_PATH'
  ]) {
    delete env[key];
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return env;
}

async function prepareIsolatedDeployment(prefix: string): Promise<{
  root: string;
  dataRoot: string;
  dbDir: string;
  dbPath: string;
  galleryRoot: string;
}> {
  const root = await makeTempDir(prefix);
  const dataRoot = path.join(root, 'data');
  const dbDir = path.join(dataRoot, 'db');
  const dbPath = path.join(dbDir, 'gallery.sqlite');
  const galleryRoot = path.join(dataRoot, 'gallery');

  await Promise.all([
    fs.mkdir(dbDir, { recursive: true }),
    fs.mkdir(galleryRoot, { recursive: true }),
    fs.mkdir(path.join(dataRoot, 'thumbnails'), { recursive: true }),
    fs.mkdir(path.join(dataRoot, 'previews'), { recursive: true }),
    fs.mkdir(path.join(root, 'backups'), { recursive: true })
  ]);

  initializePersistentDatabase({
    databasePath: dbPath,
    dataRoot
  });

  return { root, dataRoot, dbDir, dbPath, galleryRoot };
}

async function httpGetHealth(port: number): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/health',
        headers: { host: `127.0.0.1:${port}` },
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

interface RunningIsolatedServer {
  pid: number;
  port: number;
  stopGracefully: () => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
  killHard: () => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
  logs: () => { stdout: string; stderr: string };
}

async function startIsolatedProductionServer(
  env: NodeJS.ProcessEnv,
  port: number
): Promise<RunningIsolatedServer> {
  const childBootstrap = `
    process.on('message', (msg) => {
      if (msg === 'trigger-sigterm') {
        if (typeof process.disconnect === 'function') {
          process.disconnect();
        }
        process.emit('SIGTERM', 'SIGTERM');
      }
    });
    await import('./src/index.ts');
  `;

  const child = spawn(
    process.execPath,
    ['--import', tsxLoader, '--input-type=module', '-e', childBootstrap],
    {
      cwd: serverRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    }
  );
  activeChildren.add(child);

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      activeChildren.delete(child);
      resolve({ code, signal });
    });
  });

  const deadline = Date.now() + 25_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Isolated server exited early (code=${child.exitCode})\nstdout=${stdout}\nstderr=${stderr}`);
    }
    try {
      const health = await httpGetHealth(port);
      if (health.status === 200 && health.body?.readiness === 'ready') {
        ready = true;
        break;
      }
    } catch {
      // Still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!ready) {
    child.kill();
    await exitPromise;
    throw new Error(`Timed out waiting for isolated server readiness\nstdout=${stdout}\nstderr=${stderr}`);
  }

  return {
    pid: child.pid!,
    port,
    logs: () => ({ stdout, stderr }),
    stopGracefully: async () => {
      if (child.exitCode === null) {
        if (child.connected) {
          child.send('trigger-sigterm');
        } else {
          child.kill();
        }
      }
      const exit = await Promise.race([
        exitPromise,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`Server did not shut down cleanly\nstdout=${stdout}\nstderr=${stderr}`)),
            15_000
          )
        )
      ]);
      return { ...exit, stdout, stderr };
    },
    killHard: async () => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      const exit = await Promise.race([
        exitPromise,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`Server did not terminate after hard kill\nstdout=${stdout}\nstderr=${stderr}`)),
            10_000
          )
        )
      ]);
      return { ...exit, stdout, stderr };
    }
  };
}

function runServerProcessSync(env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--import', tsxLoader, path.join(serverRoot, 'src', 'index.ts')], {
    cwd: serverRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000
  });
}

function seedActiveTasks(dbPath: string, suffix: string): { jobId: number; scanRunId: number } {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const creatorRes = db
      .prepare(
        `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id)
         VALUES (?, ?, 'costuan', ?)`
      )
      .run(`SyntheticCreator-${suffix}`, `syntheticcreator-${suffix}`, `seed-${suffix}`);
    const creatorId = Number(creatorRes.lastInsertRowid);

    const jobRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           creator_id, source, source_archive_path, source_archive_name,
           source_archive_size, source_archive_mtime, source_archive_sha256, status
         ) VALUES (?, 'costuan', ?, ?, 1024, 1700000000000, 'abcdef0123456789', 'unpacking')`
      )
      .run(creatorId, `/synthetic/${suffix}.zip`, `${suffix}.zip`);
    const jobId = Number(jobRes.lastInsertRowid);

    const scanRes = db
      .prepare("INSERT INTO scan_runs (started_at, status) VALUES (CURRENT_TIMESTAMP, 'running')")
      .run();
    const scanRunId = Number(scanRes.lastInsertRowid);

    return { jobId, scanRunId };
  } finally {
    db.close();
  }
}

function readTaskStatusesReadOnly(dbPath: string, jobId: number, scanRunId: number): {
  job: { id: number; status: string; error_code: string | null } | undefined;
  scan: { id: number; status: string; error_text: string | null } | undefined;
} {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const job = db
      .prepare('SELECT id, status, error_code FROM upstream_unpack_jobs WHERE id = ?')
      .get(jobId) as { id: number; status: string; error_code: string | null } | undefined;
    const scan = db
      .prepare('SELECT id, status, error_text FROM scan_runs WHERE id = ?')
      .get(scanRunId) as { id: number; status: string; error_text: string | null } | undefined;
    return { job, scan };
  } finally {
    db.close();
  }
}

afterEach(async () => {
  for (const child of [...activeChildren]) {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 3_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    activeChildren.delete(child);
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe.sequential('Per-persistent-database server instance ownership lock (§7.1)', () => {
  it('Test 1 & Test 2: blocks a second server on the SAME DB (both same port and different port) BEFORE startup recovery, preserving active tasks and allowing read-only SQLite inspection', async () => {
    const deployment = await prepareIsolatedDeployment('cosgallery-owner-lock-conflict-');
    const port1 = await allocateEphemeralPort();
    const port2 = await allocateEphemeralPort();
    const env1 = buildIsolatedProductionEnv(deployment.root, port1);

    const server1 = await startIsolatedProductionServer(env1, port1);
    try {
      const lockPaths = resolveServerInstanceLockPaths(deployment.dbPath);
      expect(fsSync.existsSync(lockPaths.lockDir)).toBe(true);
      const initialInspection = inspectServerInstanceLock(deployment.dbPath);
      expect(initialInspection.state).toBe('alive');
      expect(initialInspection.owner?.pid).toBe(server1.pid);
      expect(initialInspection.owner?.role).toBe(SERVER_INSTANCE_LOCK_ROLE);
      expect(initialInspection.owner?.port).toBe(port1);

      // Seed active unpacking job + active scan run while Server 1 is running.
      const { jobId, scanRunId } = seedActiveTasks(deployment.dbPath, 'conflict');

      // Test 1: Second server on SAME DB and SAME port MUST fail closed BEFORE running recovery.
      const samePortAttempt = runServerProcessSync(env1);
      expect(samePortAttempt.status).not.toBe(0);
      expect(samePortAttempt.stderr).toContain('SERVER_DB_OWNERSHIP_CONFLICT');
      expect(samePortAttempt.stderr).not.toContain(deployment.root);
      expect(samePortAttempt.stdout).not.toMatch(/Recovered \d+ interrupted/i);

      const afterSamePort = readTaskStatusesReadOnly(deployment.dbPath, jobId, scanRunId);
      expect(afterSamePort.job).toEqual({ id: jobId, status: 'unpacking', error_code: null });
      expect(afterSamePort.scan).toEqual({ id: scanRunId, status: 'running', error_text: null });

      // Server 1 remains healthy and still owns the exact same lock.
      const healthAfterSamePort = await httpGetHealth(port1);
      expect(healthAfterSamePort.status).toBe(200);
      expect(healthAfterSamePort.body?.readiness).toBe('ready');

      // Test 2: Second server on SAME DB and DIFFERENT port MUST ALSO fail closed BEFORE running recovery.
      const envDifferentPort = buildIsolatedProductionEnv(deployment.root, port2);
      const diffPortAttempt = runServerProcessSync(envDifferentPort);
      expect(diffPortAttempt.status).not.toBe(0);
      expect(diffPortAttempt.stderr).toContain('SERVER_DB_OWNERSHIP_CONFLICT');
      expect(diffPortAttempt.stderr).not.toContain(deployment.root);
      expect(diffPortAttempt.stdout).not.toMatch(/Recovered \d+ interrupted/i);

      // Read-only SQLite open while Server 1 holds the lock succeeds cleanly and confirms tasks untouched.
      const afterDiffPort = readTaskStatusesReadOnly(deployment.dbPath, jobId, scanRunId);
      expect(afterDiffPort.job).toEqual({ id: jobId, status: 'unpacking', error_code: null });
      expect(afterDiffPort.scan).toEqual({ id: scanRunId, status: 'running', error_text: null });

      const healthAfterDiffPort = await httpGetHealth(port1);
      expect(healthAfterDiffPort.status).toBe(200);
      expect(healthAfterDiffPort.body?.readiness).toBe('ready');

      const lockAfterAttempts = inspectServerInstanceLock(deployment.dbPath);
      expect(lockAfterAttempts.state).toBe('alive');
      expect(lockAfterAttempts.owner?.token).toBe(initialInspection.owner?.token);
    } finally {
      const stopResult = await server1.stopGracefully();
      expect(stopResult.code, `stdout=${stopResult.stdout}\nstderr=${stopResult.stderr}`).toBe(0);
    }
  }, 60_000);

  it('Test 3: allows two servers pointing to DIFFERENT independent databases to run simultaneously', async () => {
    const depA = await prepareIsolatedDeployment('cosgallery-owner-lock-db-a-');
    const depB = await prepareIsolatedDeployment('cosgallery-owner-lock-db-b-');
    const portA = await allocateEphemeralPort();
    const portB = await allocateEphemeralPort();

    const serverA = await startIsolatedProductionServer(buildIsolatedProductionEnv(depA.root, portA), portA);
    let serverB: RunningIsolatedServer | null = null;
    try {
      serverB = await startIsolatedProductionServer(buildIsolatedProductionEnv(depB.root, portB), portB);

      const [healthA, healthB] = await Promise.all([httpGetHealth(portA), httpGetHealth(portB)]);
      expect(healthA.status).toBe(200);
      expect(healthA.body?.readiness).toBe('ready');
      expect(healthB.status).toBe(200);
      expect(healthB.body?.readiness).toBe('ready');

      const lockA = inspectServerInstanceLock(depA.dbPath);
      const lockB = inspectServerInstanceLock(depB.dbPath);
      expect(lockA.state).toBe('alive');
      expect(lockB.state).toBe('alive');
      expect(lockA.owner?.pid).toBe(serverA.pid);
      expect(lockB.owner?.pid).toBe(serverB.pid);
      expect(lockA.databasePathHash).not.toBe(lockB.databasePathHash);
    } finally {
      if (serverB) {
        const stopB = await serverB.stopGracefully();
        expect(stopB.code, `stdout=${stopB.stdout}\nstderr=${stopB.stderr}`).toBe(0);
      }
      const stopA = await serverA.stopGracefully();
      expect(stopA.code, `stdout=${stopA.stdout}\nstderr=${stopA.stderr}`).toBe(0);
    }
  }, 60_000);

  it('Test 4: releases the server ownership lock on normal graceful SIGTERM exit so restart succeeds cleanly', async () => {
    const deployment = await prepareIsolatedDeployment('cosgallery-owner-lock-restart-');
    const lockPaths = resolveServerInstanceLockPaths(deployment.dbPath);
    const port1 = await allocateEphemeralPort();

    const server1 = await startIsolatedProductionServer(
      buildIsolatedProductionEnv(deployment.root, port1),
      port1
    );
    const owner1Token = inspectServerInstanceLock(deployment.dbPath).owner?.token;
    expect(owner1Token).toBeTruthy();

    const stop1 = await server1.stopGracefully();
    expect(stop1.code, `stdout=${stop1.stdout}\nstderr=${stop1.stderr}`).toBe(0);
    expect(stop1.signal).toBeNull();
    expect(fsSync.existsSync(lockPaths.lockDir)).toBe(false);

    const port2 = await allocateEphemeralPort();
    const server2 = await startIsolatedProductionServer(
      buildIsolatedProductionEnv(deployment.root, port2),
      port2
    );
    try {
      const inspection2 = inspectServerInstanceLock(deployment.dbPath);
      expect(inspection2.state).toBe('alive');
      expect(inspection2.owner?.pid).toBe(server2.pid);
      expect(inspection2.owner?.token).not.toBe(owner1Token);

      const health2 = await httpGetHealth(port2);
      expect(health2.status).toBe(200);
      expect(health2.body?.readiness).toBe('ready');
    } finally {
      const stop2 = await server2.stopGracefully();
      expect(stop2.code, `stdout=${stop2.stdout}\nstderr=${stop2.stderr}`).toBe(0);
      expect(fsSync.existsSync(lockPaths.lockDir)).toBe(false);
    }
  }, 60_000);

  it('Test 5: detects dead PID after hard crash (SIGKILL), atomically reclaims stale lock, and runs interrupted-job recovery cleanly', async () => {
    const deployment = await prepareIsolatedDeployment('cosgallery-owner-lock-crash-');
    const lockPaths = resolveServerInstanceLockPaths(deployment.dbPath);
    const port1 = await allocateEphemeralPort();

    const crashedServer = await startIsolatedProductionServer(
      buildIsolatedProductionEnv(deployment.root, port1),
      port1
    );
    const crashedPid = crashedServer.pid;
    const { jobId, scanRunId } = seedActiveTasks(deployment.dbPath, 'crash-orphan');

    // Simulate abrupt power loss / SIGKILL without graceful cleanup.
    await crashedServer.killHard();

    // Stale lock directory MUST still exist on disk with the dead PID.
    expect(fsSync.existsSync(lockPaths.lockDir)).toBe(true);
    const staleInspection = inspectServerInstanceLock(deployment.dbPath);
    expect(staleInspection.state).toBe('provably_dead');
    expect(staleInspection.reason).toBe('dead');
    expect(staleInspection.owner?.pid).toBe(crashedPid);

    // Next server startup reclaims stale lock atomically and recovers the crashed server's orphaned tasks.
    const port2 = await allocateEphemeralPort();
    const recoveredServer = await startIsolatedProductionServer(
      buildIsolatedProductionEnv(deployment.root, port2),
      port2
    );
    try {
      const activeInspection = inspectServerInstanceLock(deployment.dbPath);
      expect(activeInspection.state).toBe('alive');
      expect(activeInspection.owner?.pid).toBe(recoveredServer.pid);
      expect(activeInspection.owner?.pid).not.toBe(crashedPid);

      // No leftover reclaim/reaper directories in dbDir.
      const dbEntries = await fs.readdir(deployment.dbDir);
      expect(dbEntries.some((entry) => entry.includes('reclaimed'))).toBe(false);

      // Orphaned tasks from the crashed server WERE recovered cleanly.
      const recovered = readTaskStatusesReadOnly(deployment.dbPath, jobId, scanRunId);
      expect(recovered.job?.status).toBe('failed');
      expect(recovered.job?.error_code).toBe('UNPACK_INTERRUPTED');
      expect(recovered.scan?.status).toBe('failed');

      const health = await httpGetHealth(port2);
      expect(health.status).toBe(200);
      expect(health.body?.readiness).toBe('ready');
    } finally {
      const stop2 = await recoveredServer.stopGracefully();
      expect(stop2.code, `stdout=${stop2.stdout}\nstderr=${stop2.stderr}`).toBe(0);
      expect(fsSync.existsSync(lockPaths.lockDir)).toBe(false);
    }
  }, 60_000);

  it('releases DB ownership lock cleanly when startup fails with EADDRINUSE from an unrelated non-CosGallery listener', async () => {
    const deployment = await prepareIsolatedDeployment('cosgallery-owner-lock-eaddrinuse-');
    const lockPaths = resolveServerInstanceLockPaths(deployment.dbPath);

    // Occupy port1 with an unrelated plain TCP listener (not CosGallery).
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const blockedPort = (blocker.address() as net.AddressInfo).port;

    try {
      const failedStart = runServerProcessSync(buildIsolatedProductionEnv(deployment.root, blockedPort));
      expect(failedStart.status).not.toBe(0);
      expect(failedStart.stderr).toMatch(/already in use/i);
      // Lock MUST have been released cleanly on server.on('error').
      expect(fsSync.existsSync(lockPaths.lockDir)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    // Subsequent start on a free port succeeds immediately with no stale lock.
    const freePort = await allocateEphemeralPort();
    const server = await startIsolatedProductionServer(
      buildIsolatedProductionEnv(deployment.root, freePort),
      freePort
    );
    try {
      const health = await httpGetHealth(freePort);
      expect(health.status).toBe(200);
      expect(health.body?.readiness).toBe('ready');
    } finally {
      const stopResult = await server.stopGracefully();
      expect(stopResult.code, `stdout=${stopResult.stdout}\nstderr=${stopResult.stderr}`).toBe(0);
      expect(fsSync.existsSync(lockPaths.lockDir)).toBe(false);
    }
  }, 60_000);
});

describe('ServerInstanceLock unit hardening (Test 6: PID reuse, unknown/corrupt owner, shutdown drain ordering, read-only SQLite)', () => {
  it('reclaims lock safely when PID is alive (process.pid or foreign PID) but processStartTimeMs mismatches (provable PID reuse)', async () => {
    const root = await makeTempDir('cosgallery-lock-pid-reuse-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');

    const paths = resolveServerInstanceLockPaths(dbPath);
    await fs.mkdir(paths.lockDir);
    const reusedOwner: ServerInstanceLockOwner = {
      version: SERVER_INSTANCE_LOCK_VERSION,
      role: SERVER_INSTANCE_LOCK_ROLE,
      token: 'stale-reused-token',
      pid: process.pid,
      processStartTimeMs: getCurrentProcessStartTimeMs() - 120_000,
      hostname: os.hostname(),
      databasePathHash: paths.databasePathHash,
      port: 4141,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date().toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(reusedOwner), 'utf8');

    const inspection = inspectServerInstanceLock(dbPath);
    expect(inspection.state).toBe('provably_dead');
    expect(inspection.reason).toBe('stale_pid_reused');

    const handle = await acquireServerInstanceLock({
      databasePath: dbPath,
      port: 4142,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 50
    });
    try {
      expect(handle.skipped).toBe(false);
      expect(handle.owner?.pid).toBe(process.pid);
      expect(handle.owner?.token).not.toBe('stale-reused-token');
      expect(handle.owner?.port).toBe(4142);

      // Also verify foreign alive PID with mismatched observed start time is provably reused.
      const foreignReused: ServerInstanceLockOwner = {
        ...reusedOwner,
        token: 'foreign-reused-token',
        pid: 424242,
        processStartTimeMs: 1_700_000_000_000
      };
      await fs.writeFile(paths.ownerFilePath, JSON.stringify(foreignReused), 'utf8');
      const foreignInspection = inspectServerInstanceLock(dbPath, {
        checkPidExists: () => 'alive',
        probeStartTime: () => 1_700_000_120_000
      });
      expect(foreignInspection.state).toBe('provably_dead');
      expect(foreignInspection.reason).toBe('stale_pid_reused');

      // Restore our own token so release() removes cleanly.
      await fs.writeFile(paths.ownerFilePath, JSON.stringify(handle.owner), 'utf8');
    } finally {
      expect(handle.release()).toBe(true);
      expect(fsSync.existsSync(paths.lockDir)).toBe(false);
    }
  });

  it('fails closed when owner metadata is corrupt JSON, missing liveness identity, empty lock dir, cross-host, EPERM, or unprobeable alive PID', async () => {
    const root = await makeTempDir('cosgallery-lock-unknown-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');

    const paths = resolveServerInstanceLockPaths(dbPath);

    // 1. Corrupt unparseable JSON -> FAIL CLOSED (SERVER_DB_OWNERSHIP_UNKNOWN).
    await fs.mkdir(paths.lockDir);
    await fs.writeFile(paths.ownerFilePath, '{not-valid-json', 'utf8');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40,
        racePollIntervalMs: 10
      })
    ).rejects.toMatchObject({
      name: 'ServerInstanceLockError',
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });
    expect(fsSync.existsSync(paths.ownerFilePath)).toBe(true);

    // 2. Missing liveness identity (no processStartTimeMs / hostname, even with dead PID) -> FAIL CLOSED.
    await fs.writeFile(
      paths.ownerFilePath,
      JSON.stringify({ version: 1, role: 'server', pid: 999999999, token: 'partial-only' }),
      'utf8'
    );
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40,
        racePollIntervalMs: 10
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });

    // 3. Missing owner.json inside existing lock dir -> FAIL CLOSED after retry window.
    await fs.unlink(paths.ownerFilePath);
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40,
        racePollIntervalMs: 10
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });

    // 4. Different hostname -> cannot verify PID remotely -> FAIL CLOSED.
    const remoteOwner: ServerInstanceLockOwner = {
      version: SERVER_INSTANCE_LOCK_VERSION,
      role: SERVER_INSTANCE_LOCK_ROLE,
      token: 'remote-host-token',
      pid: 999999999,
      processStartTimeMs: Date.now() - 10_000,
      hostname: `${os.hostname()}-other-host`,
      databasePathHash: paths.databasePathHash,
      acquiredAt: new Date(Date.now() - 10_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 10_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(remoteOwner), 'utf8');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });

    // 5. EPERM on PID existence check with unprobeable start time -> FAIL CLOSED (never steal).
    const localOwner: ServerInstanceLockOwner = {
      ...remoteOwner,
      hostname: os.hostname(),
      pid: 55555,
      acquiredAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(localOwner), 'utf8');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40,
        livenessOptions: {
          checkPidExists: () => 'eperm',
          probeStartTime: () => null
        }
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });

    // 6. Existing alive PID with unprobeable start time -> FAIL CLOSED with SERVER_DB_OWNERSHIP_UNKNOWN (after 1 bounded retry) and include lock dir name!
    let probeCount = 0;
    let unknownErr: unknown;
    try {
      await acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40,
        livenessOptions: {
          checkPidExists: () => 'alive',
          probeStartTime: () => {
            probeCount += 1;
            return null;
          }
        }
      });
    } catch (error) {
      unknownErr = error;
    }
    expect(unknownErr).toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });
    expect((unknownErr as Error).message).toContain('.cosgallery-server-owner.lock');
    expect(probeCount).toBe(2);

    // 7. Non-directory file at lock path -> FAIL CLOSED (SERVER_DB_OWNERSHIP_UNSAFE_PATH).
    await fs.rm(paths.lockDir, { recursive: true, force: true });
    await fs.writeFile(paths.lockDir, 'not-a-dir', 'utf8');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNSAFE_PATH'
    });
  });

  it('waits briefly for concurrent startup publication and rejects with SERVER_DB_OWNERSHIP_CONFLICT once owner.json appears', async () => {
    const root = await makeTempDir('cosgallery-lock-startup-race-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');

    const paths = resolveServerInstanceLockPaths(dbPath);
    await fs.mkdir(paths.lockDir);

    const publishTimer = setTimeout(() => {
      const identity = getCurrentProcessIdentity();
      const owner: ServerInstanceLockOwner = {
        version: SERVER_INSTANCE_LOCK_VERSION,
        role: SERVER_INSTANCE_LOCK_ROLE,
        token: 'published-during-race',
        pid: identity.pid,
        processStartTimeMs: identity.processStartTimeMs!,
        hostname: identity.hostname,
        databasePathHash: paths.databasePathHash,
        port: 4141,
        acquiredAt: identity.acquiredAt,
        heartbeatAt: identity.heartbeatAt
      };
      fsSync.writeFileSync(paths.ownerFilePath, JSON.stringify(owner), 'utf8');
    }, 60);

    try {
      await expect(
        acquireServerInstanceLock({
          databasePath: dbPath,
          heartbeatIntervalMs: 0,
          raceRetryWindowMs: 400,
          racePollIntervalMs: 15
        })
      ).rejects.toMatchObject({
        code: 'SERVER_DB_OWNERSHIP_CONFLICT'
      });
    } finally {
      clearTimeout(publishTimer);
    }
  });

  it('does NOT release lock while graceful shutdown is still draining and releases only after shutdown and DB close complete', async () => {
    const root = await makeTempDir('cosgallery-lock-drain-order-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    initializePersistentDatabase({ databasePath: dbPath, dataRoot: root });

    const lock = await acquireServerInstanceLock({
      databasePath: dbPath,
      port: 4141,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 40
    });

    // Read-only SQLite open works cleanly while the lock is held.
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(roDb.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      roDb.close();
    }

    const events: string[] = [];
    let finishDrain!: () => void;
    const drainStarted = new Promise<void>((resolve) => {
      const coordinator = new ShutdownCoordinator({ drainTimeoutMs: 5_000 });
      coordinator.registerDrainHook(
        'slow-worker',
        async () => {
          events.push('drain-start');
          resolve();
          await new Promise<void>((done) => {
            finishDrain = done;
          });
          events.push('drain-end');
        },
        { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
      );
      coordinator.setDatabaseCloseHook(() => {
        // Lock MUST STILL be held when database close begins.
        expect(lock.isReleased()).toBe(false);
        expect(inspectServerInstanceLock(dbPath).state).toBe('alive');
        events.push('db-close');
      });

      const shutdownPromise = coordinator.shutdown('SIGTERM').then((result) => {
        if (!result.timedOut) {
          events.push('lock-release');
          lock.release();
        }
        return result;
      });

      void shutdownPromise.then((result) => {
        expect(result.timedOut).toBe(false);
        expect(result.exitCode).toBe(0);
      });
    });

    await drainStarted;

    // While draining is in progress, lock MUST STILL be held and block a second server.
    expect(lock.isReleased()).toBe(false);
    expect(inspectServerInstanceLock(dbPath).state).toBe('alive');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        port: 4142,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 40
      })
    ).rejects.toBeInstanceOf(ServerInstanceLockError);

    // Complete drain -> DB closes -> lock is released.
    finishDrain();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(events).toEqual(['drain-start', 'drain-end', 'db-close', 'lock-release']);
    expect(lock.isReleased()).toBe(true);
    expect(inspectServerInstanceLock(dbPath).state).toBe('unlocked');

    // A subsequent server can now cleanly acquire the lock.
    const nextLock = await acquireServerInstanceLock({
      databasePath: dbPath,
      port: 4142,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 40
    });
    expect(nextLock.release()).toBe(true);
  });

  it('skips locking for :memory: databases and never deletes another token on release()', async () => {
    const memoryHandle = await acquireServerInstanceLock({
      databasePath: ':memory:',
      port: 4141
    });
    expect(memoryHandle.skipped).toBe(true);
    expect(memoryHandle.lockDir).toBeNull();
    expect(memoryHandle.release()).toBe(false);

    const root = await makeTempDir('cosgallery-lock-token-guard-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');

    const lock = await acquireServerInstanceLock({
      databasePath: dbPath,
      heartbeatIntervalMs: 0
    });
    expect(lock.ownerFilePath).toBeTruthy();

    // Simulate another owner occupying the lock directory (different token).
    const otherOwner: ServerInstanceLockOwner = {
      ...lock.owner!,
      token: 'different-owner-token'
    };
    await fs.writeFile(lock.ownerFilePath!, JSON.stringify(otherOwner), 'utf8');

    // Old handle MUST NOT delete the lock belonging to a different token!
    expect(lock.release()).toBe(false);
    expect(fsSync.existsSync(lock.lockDir!)).toBe(true);
    expect(fsSync.existsSync(lock.ownerFilePath!)).toBe(true);
  });

  it('recovers from a crashed prior reaper marker (.reaper with dead PID) and fails closed if reaper is alive or corrupt', async () => {
    const root = await makeTempDir('cosgallery-lock-reaper-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');

    const paths = resolveServerInstanceLockPaths(dbPath);
    const reaperDir = path.join(paths.lockDir, '.reaper');
    const reaperOwnerPath = path.join(reaperDir, 'owner.json');
    await fs.mkdir(reaperDir, { recursive: true });

    const deadOwner: ServerInstanceLockOwner = {
      version: SERVER_INSTANCE_LOCK_VERSION,
      role: SERVER_INSTANCE_LOCK_ROLE,
      token: 'dead-server-token',
      pid: 999991,
      processStartTimeMs: Date.now() - 120_000,
      hostname: os.hostname(),
      databasePathHash: paths.databasePathHash,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(deadOwner), 'utf8');

    // 1. Corrupt reaper owner -> FAIL CLOSED (SERVER_DB_OWNERSHIP_UNKNOWN).
    await fs.writeFile(reaperOwnerPath, '{corrupt', 'utf8');
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 30,
        racePollIntervalMs: 10,
        livenessOptions: {
          checkPidExists: () => 'dead'
        }
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNKNOWN'
    });

    // 2. Alive reaper owner -> FAIL CLOSED (SERVER_DB_OWNERSHIP_CONFLICT).
    const identity = getCurrentProcessIdentity();
    await fs.writeFile(
      reaperOwnerPath,
      JSON.stringify({
        version: 1,
        token: 'alive-reaper-token',
        pid: identity.pid,
        processStartTimeMs: identity.processStartTimeMs,
        hostname: identity.hostname,
        acquiredAt: identity.acquiredAt,
        heartbeatAt: identity.heartbeatAt
      }),
      'utf8'
    );
    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 30,
        racePollIntervalMs: 10,
        livenessOptions: {
          checkPidExists: (pid) => (pid === deadOwner.pid ? 'dead' : 'alive')
        }
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_CONFLICT'
    });

    // 3. Dead reaper owner -> cleans up dead .reaper and atomically acquires lock!
    await fs.writeFile(
      reaperOwnerPath,
      JSON.stringify({
        version: 1,
        token: 'dead-reaper-token',
        pid: 999992,
        processStartTimeMs: Date.now() - 60_000,
        hostname: os.hostname(),
        acquiredAt: new Date(Date.now() - 60_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 60_000).toISOString()
      }),
      'utf8'
    );
    const acquired = await acquireServerInstanceLock({
      databasePath: dbPath,
      port: 4145,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 30,
      racePollIntervalMs: 10,
      livenessOptions: {
        checkPidExists: () => 'dead'
      }
    });
    try {
      expect(acquired.skipped).toBe(false);
      expect(acquired.owner?.pid).toBe(process.pid);
      expect(acquired.owner?.port).toBe(4145);
    } finally {
      expect(acquired.release()).toBe(true);
      expect(fsSync.existsSync(paths.lockDir)).toBe(false);
    }
  });

  it('rejects symlink/NTFS junction lock path fail-closed without modifying target', async () => {
    const root = await makeTempDir('cosgallery-lock-junction-');
    const dbDir = path.join(root, 'db');
    const outsideTarget = path.join(root, 'outside-target');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.writeFile(dbPath, '');
    await fs.writeFile(path.join(outsideTarget, 'sentinel.txt'), 'keep');

    const paths = resolveServerInstanceLockPaths(dbPath);
    await fs.symlink(outsideTarget, paths.lockDir, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(
      acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 30
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNSAFE_PATH'
    });
    expect(await fs.readFile(path.join(outsideTarget, 'sentinel.txt'), 'utf8')).toBe('keep');
  });

  it('[PR51-P2-1] rejects symlink/NTFS junction DB_DIR itself BEFORE resolveNearestRealPath dereferences it', async () => {
    const root = await makeTempDir('cosgallery-lock-dbdir-link-');
    const realDbDir = path.join(root, 'real-db');
    const linkDbDir = path.join(root, 'link-db');
    await fs.mkdir(realDbDir, { recursive: true });
    await fs.writeFile(path.join(realDbDir, 'gallery.sqlite'), '');
    await fs.symlink(realDbDir, linkDbDir, process.platform === 'win32' ? 'junction' : 'dir');

    const linkedDbPath = path.join(linkDbDir, 'gallery.sqlite');
    await expect(
      acquireServerInstanceLock({
        databasePath: linkedDbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 30
      })
    ).rejects.toMatchObject({
      code: 'SERVER_DB_OWNERSHIP_UNSAFE_PATH'
    });
    expect(inspectServerInstanceLock(linkedDbPath).state).toBe('unsafe_path');
  });

  it('[PR51-P1-2] treats prior-boot EPERM/unprobeable PID as provably_dead across Windows reboot, retries transient probe once, and keeps same-boot EPERM fail-closed', async () => {
    const root = await makeTempDir('cosgallery-lock-reboot-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');
    const paths = resolveServerInstanceLockPaths(dbPath);
    await fs.mkdir(paths.lockDir, { recursive: true });

    const nowMs = Date.now();
    const bootTimeMs = nowMs - 300_000; // Host booted 5 minutes ago

    // 1. Prior-boot owner (both processStartTimeMs and heartbeatAt strictly before bootTimeMs - 60s),
    //    even if Windows 11 reassigned PID 1060 to svchost.exe (EPERM + probeStartTime=null) -> provably_dead('prior_boot') & reclaimed!
    const priorBootOwner: ServerInstanceLockOwner = {
      version: SERVER_INSTANCE_LOCK_VERSION,
      role: SERVER_INSTANCE_LOCK_ROLE,
      token: 'prior-boot-token',
      pid: 1060,
      processStartTimeMs: bootTimeMs - 3_600_000,
      hostname: os.hostname(),
      databasePathHash: paths.databasePathHash,
      acquiredAt: new Date(bootTimeMs - 3_600_000).toISOString(),
      heartbeatAt: new Date(bootTimeMs - 120_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(priorBootOwner), 'utf8');

    const inspection = inspectServerInstanceLock(dbPath, {
      nowMs,
      bootTimeMs,
      checkPidExists: () => 'eperm',
      probeStartTime: () => null
    });
    expect(inspection.state).toBe('provably_dead');
    expect(inspection.reason).toBe('prior_boot');

    const reclaimed = await acquireServerInstanceLock({
      databasePath: dbPath,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 30,
      livenessOptions: {
        nowMs,
        bootTimeMs,
        checkPidExists: () => 'eperm',
        probeStartTime: () => null
      }
    });
    try {
      expect(reclaimed.owner?.pid).toBe(process.pid);
    } finally {
      expect(reclaimed.release()).toBe(true);
    }

    // 2. Transient probe timeout on same-boot reused PID: attempt 1 returns null (unknown_probe), attempt 2 returns mismatched start time -> reclaimed!
    await fs.mkdir(paths.lockDir, { recursive: true });
    const sameBootOwner: ServerInstanceLockOwner = {
      ...priorBootOwner,
      token: 'same-boot-reused',
      pid: 22222,
      processStartTimeMs: bootTimeMs + 10_000,
      acquiredAt: new Date(bootTimeMs + 10_000).toISOString(),
      heartbeatAt: new Date(bootTimeMs + 15_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(sameBootOwner), 'utf8');

    let calls = 0;
    const retried = await acquireServerInstanceLock({
      databasePath: dbPath,
      heartbeatIntervalMs: 0,
      raceRetryWindowMs: 30,
      livenessOptions: {
        nowMs,
        bootTimeMs,
        checkPidExists: () => 'alive',
        probeStartTime: () => {
          calls += 1;
          return calls === 1 ? null : bootTimeMs + 120_000;
        }
      }
    });
    try {
      expect(calls).toBe(2);
      expect(retried.owner?.pid).toBe(process.pid);
    } finally {
      expect(retried.release()).toBe(true);
    }
  });

  it('[PR51-P2-3] tolerates transient Windows EACCES/EBUSY/EPERM during stale lock rename reclaim', async () => {
    const root = await makeTempDir('cosgallery-lock-eacces-');
    const dbDir = path.join(root, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    await fs.mkdir(dbDir, { recursive: true });
    await fs.writeFile(dbPath, '');
    const paths = resolveServerInstanceLockPaths(dbPath);
    await fs.mkdir(paths.lockDir, { recursive: true });

    const deadOwner: ServerInstanceLockOwner = {
      version: SERVER_INSTANCE_LOCK_VERSION,
      role: SERVER_INSTANCE_LOCK_ROLE,
      token: 'dead-eacces-token',
      pid: 999993,
      processStartTimeMs: Date.now() - 60_000,
      hostname: os.hostname(),
      databasePathHash: paths.databasePathHash,
      acquiredAt: new Date(Date.now() - 60_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 60_000).toISOString()
    };
    await fs.writeFile(paths.ownerFilePath, JSON.stringify(deadOwner), 'utf8');

    const realRename = fsSync.renameSync.bind(fsSync);
    let injectedFailures = 0;
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((src, dest) => {
      if (String(src) === paths.lockDir && injectedFailures < 3) {
        injectedFailures += 1;
        const code = injectedFailures === 1 ? 'EACCES' : injectedFailures === 2 ? 'EBUSY' : 'EPERM';
        throw Object.assign(new Error(`transient ${code}`), { code });
      }
      return realRename(src, dest);
    });

    try {
      const handle = await acquireServerInstanceLock({
        databasePath: dbPath,
        heartbeatIntervalMs: 0,
        raceRetryWindowMs: 30,
        livenessOptions: {
          checkPidExists: () => 'dead'
        }
      });
      try {
        expect(injectedFailures).toBe(3);
        expect(handle.owner?.pid).toBe(process.pid);
      } finally {
        expect(handle.release()).toBe(true);
      }
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('[PR51-P1-1] blocks migrate.ts (pnpm start / pnpm migrate) with SERVER_DB_OWNERSHIP_CONFLICT while Server 1 holds the lock, then succeeds cleanly once released', async () => {
    const root = await makeTempDir('cosgallery-migrate-lock-');
    const port = await allocateEphemeralPort();
    const env = buildIsolatedProductionEnv(root, port);
    await fs.mkdir(env.DATA_ROOT!, { recursive: true });
    await fs.mkdir(env.GALLERY_ROOT!, { recursive: true });
    await fs.mkdir(env.DB_DIR!, { recursive: true });
    const dbPath = path.join(env.DB_DIR!, 'gallery.sqlite');
    initializePersistentDatabase({
      databasePath: dbPath,
      dataRoot: env.DATA_ROOT!,
      thumbnailsDir: env.THUMBNAILS_DIR!,
      previewsDir: env.PREVIEWS_DIR!
    });

    const lock = await acquireServerInstanceLock({
      databasePath: dbPath,
      host: '127.0.0.1',
      port,
      nodeEnv: 'production',
      heartbeatIntervalMs: 0
    });

    const migrateScript = path.join(serverRoot, 'src', 'scripts', 'migrate.ts');
    const stampPath = path.join(env.DB_DIR!, '.startup-validation-stamp.json');
    try {
      const blocked = spawnSync(process.execPath, ['--import', tsxLoader, migrateScript], {
        cwd: serverRoot,
        env,
        encoding: 'utf8',
        timeout: 25_000,
        windowsHide: true
      });
      expect(blocked.status).not.toBe(0);
      expect(`${blocked.stdout}\n${blocked.stderr}`).toContain('SERVER_DB_OWNERSHIP_CONFLICT');
      // Must NOT have touched validation stamp or created backups while blocked!
      expect(fsSync.existsSync(stampPath)).toBe(false);
      expect(fsSync.existsSync(env.BACKUP_ROOT!)).toBe(false);
    } finally {
      expect(lock.release()).toBe(true);
    }

    // Once Server 1 releases the lock, migrate.ts acquires, validates, and cleanly releases the lock!
    const allowed = spawnSync(process.execPath, ['--import', tsxLoader, migrateScript], {
      cwd: serverRoot,
      env,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true
    });
    expect(allowed.status).toBe(0);
    expect(fsSync.existsSync(stampPath)).toBe(true);
    expect(inspectServerInstanceLock(dbPath).state).toBe('unlocked');
  }, 60_000);
});
