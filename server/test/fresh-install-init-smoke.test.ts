import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(testDir, '..');
const migrationsDir = path.join(serverRoot, 'db', 'migrations');
const tsxLoader = pathToFileURL(path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

// Valid 1x1 RGB synthetic PNG fixture (zero real media).
const SYNTHETIC_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);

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

function getExpectedMigrationVersions(): string[] {
  return fsSync
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort((left, right) => left.localeCompare(right))
    .map((name) => name.split('_')[0]!)
    .filter((version) => version.length > 0);
}

function buildFreshProductionEnv(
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

  // Strip Vitest / test-template markers so child processes execute real production paths.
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

function runTsxScriptSync(
  relativeScriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv
) {
  const scriptPath = path.join(serverRoot, relativeScriptPath);
  return spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, ...args], {
    cwd: serverRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000
  });
}

interface HttpJsonResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | unknown[] | null;
  rawBody: string;
}

async function httpRequestJson(
  port: number,
  method: string,
  reqPath: string,
  options: {
    body?: unknown;
    cookie?: string;
    intent?: boolean;
  } = {}
): Promise<HttpJsonResponse> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    host: `127.0.0.1:${port}`
  };
  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (options.intent) {
    headers.origin = `http://127.0.0.1:${port}`;
    headers['x-foldergram-intent'] = '1';
  }
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }

  return await new Promise<HttpJsonResponse>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> | unknown[] | null = null;
          if (rawBody.length > 0) {
            try {
              parsed = JSON.parse(rawBody) as Record<string, unknown> | unknown[];
            } catch {
              parsed = null;
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: parsed,
            rawBody
          });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function extractCookieHeader(headers: http.IncomingHttpHeaders): string {
  const raw = headers['set-cookie'];
  if (!raw || raw.length === 0) {
    return '';
  }
  return raw.map((entry) => entry.split(';')[0]!).join('; ');
}

interface RunningProductionServer {
  port: number;
  stop: () => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
  logs: () => { stdout: string; stderr: string };
}

async function startIsolatedProductionServer(
  env: NodeJS.ProcessEnv,
  port: number
): Promise<RunningProductionServer> {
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
      throw new Error(`Production server exited early (code=${child.exitCode})\nstdout=${stdout}\nstderr=${stderr}`);
    }
    try {
      const health = await httpRequestJson(port, 'GET', '/api/health');
      if (health.status === 200 && health.body && !Array.isArray(health.body) && health.body.readiness === 'ready') {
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
    throw new Error(`Timed out waiting for isolated production server readiness\nstdout=${stdout}\nstderr=${stderr}`);
  }

  return {
    port,
    logs: () => ({ stdout, stderr }),
    stop: async () => {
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
    }
  };
}

async function waitForCondition(
  description: string,
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

afterEach(async () => {
  for (const child of [...activeChildren]) {
    if (child.exitCode === null) {
      child.kill();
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
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.sequential('Day-1 fresh installation explicit DB init & production lifecycle smoke test (§7.2)', () => {
  it('enforces fail-closed startup before init, succeeds after explicit init-db across restart, and fails closed if DB goes missing later', async () => {
    const root = await makeTempDir('cosgallery-day1-smoke-');
    const dataRoot = path.join(root, 'data');
    const dbDir = path.join(dataRoot, 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    const galleryRoot = path.join(dataRoot, 'gallery');
    const thumbnailsDir = path.join(dataRoot, 'thumbnails');
    const previewsDir = path.join(dataRoot, 'previews');
    const backupRoot = path.join(root, 'backups');

    // Mirror a brand-new clone layout (.gitkeep placeholders, no gallery.sqlite) + 1 synthetic image.
    const syntheticPhotoPath = path.join(galleryRoot, 'SyntheticCreator', 'SyntheticWork01', '01.png');
    await Promise.all([
      fs.mkdir(dbDir, { recursive: true }),
      fs.mkdir(path.dirname(syntheticPhotoPath), { recursive: true }),
      fs.mkdir(thumbnailsDir, { recursive: true }),
      fs.mkdir(previewsDir, { recursive: true }),
      fs.mkdir(backupRoot, { recursive: true })
    ]);
    await Promise.all([
      fs.writeFile(path.join(dbDir, '.gitkeep'), ''),
      fs.writeFile(path.join(thumbnailsDir, '.gitkeep'), ''),
      fs.writeFile(path.join(previewsDir, '.gitkeep'), ''),
      fs.writeFile(syntheticPhotoPath, SYNTHETIC_1X1_PNG),
      fs.writeFile(
        path.join(root, 'isolated.env'),
        [
          'COS_GALLERY_MODE=1',
          `DATA_ROOT=${dataRoot}`,
          `DB_DIR=${dbDir}`,
          `GALLERY_ROOT=${galleryRoot}`,
          `THUMBNAILS_DIR=${thumbnailsDir}`,
          `PREVIEWS_DIR=${previewsDir}`,
          `BACKUP_ROOT=${backupRoot}`,
          'BACKUP_AUTO_ENABLED=false',
          'LOCAL_INGEST_STARTUP_SCAN=false'
        ].join('\n'),
        'utf8'
      )
    ]);

    const port1 = await allocateEphemeralPort();
    const env1 = buildFreshProductionEnv(root, port1);

    // (a) Brand-new empty environment WITHOUT explicit init:
    //     both normal migrate AND production server startup MUST fail closed and create 0 DB files.
    const preInitMigrate = runTsxScriptSync('src/scripts/migrate.ts', [], env1);
    expect(preInitMigrate.status).not.toBe(0);
    expect(`${preInitMigrate.stdout}\n${preInitMigrate.stderr}`).toMatch(/init-db|does not exist/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);
    expect(await fs.readdir(dbDir)).toEqual(['.gitkeep']);

    const preInitServer = runTsxScriptSync('src/index.ts', [], env1);
    expect(preInitServer.status).not.toBe(0);
    expect(`${preInitServer.stdout}\n${preInitServer.stderr}`).toMatch(/Server startup failed|init-db|does not exist/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);
    expect(await fs.readdir(dbDir)).toEqual(['.gitkeep']);

    // (b) Explicit fresh-DB initialization succeeds and creates DB at latest schema.
    const initResult = runTsxScriptSync('src/scripts/init-db.ts', [], env1);
    expect(initResult.status, `stdout=${initResult.stdout}\nstderr=${initResult.stderr}`).toBe(0);
    expect(initResult.stdout).toMatch(/Initialized new SQLite database/i);
    expect(fsSync.existsSync(dbPath)).toBe(true);
    expect((await fs.readdir(dbDir)).sort()).toEqual(['.gitkeep', 'gallery.sqlite']);

    const expectedVersions = getExpectedMigrationVersions();
    expect(expectedVersions.length).toBeGreaterThan(0);

    const initializedDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(initializedDb.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(initializedDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const appliedRows = initializedDb
        .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
        .all() as Array<{ version: string }>;
      expect(appliedRows.map((row) => row.version)).toEqual(expectedVersions);
    } finally {
      initializedDb.close();
    }

    // (c) First production start (migrate + server) succeeds and persists synthetic user/setting/gallery records.
    const firstStartMigrate = runTsxScriptSync('src/scripts/migrate.ts', [], env1);
    expect(firstStartMigrate.status, `${firstStartMigrate.stdout}\n${firstStartMigrate.stderr}`).toBe(0);

    const server1 = await startIsolatedProductionServer(env1, port1);
    try {
      const health1 = await httpRequestJson(port1, 'GET', '/api/health');
      expect(health1.status).toBe(200);
      expect(health1.body).toMatchObject({
        contractVersion: 1,
        ok: true,
        readiness: 'ready',
        authState: 'uninitialized',
        storage: {
          available: true,
          usingInMemoryDatabase: false,
          persistenceMode: 'persistent'
        },
        capabilities: {
          databaseWritable: true,
          libraryReadable: true,
          libraryMutationsAllowed: true,
          draining: false
        }
      });

      // Wait for initial gallery scan to index the synthetic gallery photo & generate eager derivatives.
      await waitForCondition('initial synthetic gallery folder scan', async () => {
        const foldersRes = await httpRequestJson(port1, 'GET', '/api/folders');
        if (foldersRes.status !== 200 || !foldersRes.body || Array.isArray(foldersRes.body)) {
          return false;
        }
        const items = foldersRes.body.items;
        if (!Array.isArray(items)) {
          return false;
        }
        return items.some(
          (folder) =>
            typeof folder === 'object' &&
            folder !== null &&
            (folder as { name?: string }).name === 'SyntheticCreator' &&
            Number((folder as { imageCount?: number }).imageCount ?? 0) >= 1
        );
      });

      // Write synthetic user/admin password record.
      const adminPassword = 'synthetic-day1-admin-pass-2026';
      const setPasswordRes = await httpRequestJson(port1, 'PUT', '/api/auth/password', {
        intent: true,
        body: { password: adminPassword }
      });
      expect(setPasswordRes.status, setPasswordRes.rawBody).toBe(200);
      expect(setPasswordRes.body).toMatchObject({
        ok: true,
        auth: {
          authState: 'enabled',
          enabled: true,
          authenticated: true,
          role: 'admin'
        }
      });
      const adminCookie1 = extractCookieHeader(setPasswordRes.headers);
      expect(adminCookie1.length).toBeGreaterThan(0);

      // Write synthetic site appearance setting record.
      const saveAppearanceRes = await httpRequestJson(port1, 'PUT', '/api/admin/settings/appearance', {
        intent: true,
        cookie: adminCookie1,
        body: { theme: 'dark', accent: 'teal' }
      });
      expect(saveAppearanceRes.status, saveAppearanceRes.rawBody).toBe(200);
      expect(saveAppearanceRes.body).toEqual({ theme: 'dark', accent: 'teal' });

      // Write synthetic gallery collection record.
      const createCollectionRes = await httpRequestJson(port1, 'POST', '/api/collections', {
        intent: true,
        cookie: adminCookie1,
        body: { name: 'Day1 Smoke Collection' }
      });
      expect(createCollectionRes.status, createCollectionRes.rawBody).toBe(200);
      expect(createCollectionRes.body).toMatchObject({
        ok: true,
        collection: {
          name: 'Day1 Smoke Collection'
        }
      });
    } finally {
      const stop1 = await server1.stop();
      expect(stop1.code, `stdout=${stop1.stdout}\nstderr=${stop1.stderr}`).toBe(0);
      expect(stop1.signal).toBeNull();
    }

    // (d) Second production startup (restart) succeeds and retains all written records.
    const port2 = await allocateEphemeralPort();
    const env2 = buildFreshProductionEnv(root, port2);

    const secondStartMigrate = runTsxScriptSync('src/scripts/migrate.ts', [], env2);
    expect(secondStartMigrate.status, `${secondStartMigrate.stdout}\n${secondStartMigrate.stderr}`).toBe(0);

    const server2 = await startIsolatedProductionServer(env2, port2);
    try {
      const health2 = await httpRequestJson(port2, 'GET', '/api/health');
      expect(health2.status).toBe(200);
      expect(health2.body).toMatchObject({
        contractVersion: 1,
        ok: true,
        readiness: 'ready',
        authState: 'enabled',
        storage: {
          available: true,
          usingInMemoryDatabase: false,
          persistenceMode: 'persistent'
        },
        capabilities: {
          databaseWritable: true,
          libraryReadable: true,
          libraryMutationsAllowed: true,
          draining: false
        }
      });

      // Unauthenticated protected endpoints stay locked after restart.
      const unauthCollections = await httpRequestJson(port2, 'GET', '/api/collections');
      expect([401, 403]).toContain(unauthCollections.status);

      // Retained admin password works on login after restart.
      const loginRes = await httpRequestJson(port2, 'POST', '/api/auth/login', {
        intent: true,
        body: { password: 'synthetic-day1-admin-pass-2026' }
      });
      expect(loginRes.status, loginRes.rawBody).toBe(200);
      const adminCookie2 = extractCookieHeader(loginRes.headers);
      expect(adminCookie2.length).toBeGreaterThan(0);

      // Retained appearance setting.
      const appearanceAfterRestart = await httpRequestJson(port2, 'GET', '/api/appearance', {
        cookie: adminCookie2
      });
      expect(appearanceAfterRestart.status).toBe(200);
      expect(appearanceAfterRestart.body).toEqual({ theme: 'dark', accent: 'teal' });

      // Retained custom gallery collection.
      const collectionsAfterRestart = await httpRequestJson(port2, 'GET', '/api/collections', {
        cookie: adminCookie2
      });
      expect(collectionsAfterRestart.status).toBe(200);
      expect(collectionsAfterRestart.body).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ name: 'Day1 Smoke Collection' })
        ])
      });

      // Retained indexed synthetic gallery folder record.
      const foldersAfterRestart = await httpRequestJson(port2, 'GET', '/api/folders', {
        cookie: adminCookie2
      });
      expect(foldersAfterRestart.status).toBe(200);
      expect(foldersAfterRestart.body).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ name: 'SyntheticCreator', imageCount: 1 })
        ])
      });
    } finally {
      const stop2 = await server2.stop();
      expect(stop2.code, `stdout=${stop2.stdout}\nstderr=${stop2.stderr}`).toBe(0);
      expect(stop2.signal).toBeNull();
    }

    // (e) Simulated existing-instance missing DB (e.g., lost file / unmounted drive):
    //     Move gallery.sqlite (and any SQLite sidecars / validation stamp) aside while existing derivatives remain.
    const movedAsideDir = path.join(root, 'moved-aside');
    await fs.mkdir(movedAsideDir, { recursive: true });
    for (const filename of await fs.readdir(dbDir)) {
      if (filename === '.gitkeep') {
        continue;
      }
      await fs.rename(path.join(dbDir, filename), path.join(movedAsideDir, filename));
    }
    expect(fsSync.existsSync(dbPath)).toBe(false);

    // Confirm real sibling deployment artifacts exist on disk from the prior run.
    const thumbnailEntries = (await fs.readdir(thumbnailsDir)).filter((name) => name !== '.gitkeep');
    expect(thumbnailEntries.length).toBeGreaterThan(0);

    const port3 = await allocateEphemeralPort();
    const env3 = buildFreshProductionEnv(root, port3);

    // Normal migrate MUST fail closed without auto-creating an empty DB.
    const missingDbMigrate = runTsxScriptSync('src/scripts/migrate.ts', [], env3);
    expect(missingDbMigrate.status).not.toBe(0);
    expect(`${missingDbMigrate.stdout}\n${missingDbMigrate.stderr}`).toMatch(/init-db|does not exist/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);

    // Normal production server startup MUST fail closed (refuse boot & writes, create 0 DB files).
    const missingDbServer = runTsxScriptSync('src/index.ts', [], env3);
    expect(missingDbServer.status).not.toBe(0);
    expect(`${missingDbServer.stdout}\n${missingDbServer.stderr}`).toMatch(/Server startup failed|init-db|does not exist/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);

    // Mistakenly running explicit fresh init on an existing deployment with sibling data MUST ALSO fail closed!
    const mistakenInitDb = runTsxScriptSync('src/scripts/init-db.ts', [], env3);
    expect(mistakenInitDb.status).not.toBe(0);
    expect(`${mistakenInitDb.stdout}\n${mistakenInitDb.stderr}`).toMatch(/existing deployment data/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);

    const mistakenMigrateInit = runTsxScriptSync('src/scripts/migrate.ts', ['--init'], env3);
    expect(mistakenMigrateInit.status).not.toBe(0);
    expect(`${mistakenMigrateInit.stdout}\n${mistakenMigrateInit.stderr}`).toMatch(/existing deployment data/i);
    expect(fsSync.existsSync(dbPath)).toBe(false);
    expect(await fs.readdir(dbDir)).toEqual(['.gitkeep']);
  }, 90_000);

  it('supports migrate --init on brand-new missing DB_DIR, refuses re-init over existing DB, and rejects unknown flags', async () => {
    const root = await makeTempDir('cosgallery-day1-migrate-init-');
    const dbDir = path.join(root, 'data', 'db');
    const dbPath = path.join(dbDir, 'gallery.sqlite');
    const port = await allocateEphemeralPort();
    const env = buildFreshProductionEnv(root, port);

    // Brand-new missing DB_DIR: normal migrate fails closed and does NOT create DB_DIR.
    const preInit = runTsxScriptSync('src/scripts/migrate.ts', [], env);
    expect(preInit.status).not.toBe(0);
    expect(`${preInit.stdout}\n${preInit.stderr}`).toMatch(/DATABASE_DIR_MISSING|does not exist|init-db/i);
    expect(fsSync.existsSync(dbDir)).toBe(false);

    // Unknown flag is rejected without creating DB_DIR.
    const unknownFlag = runTsxScriptSync('src/scripts/migrate.ts', ['--bogus'], env);
    expect(unknownFlag.status).not.toBe(0);
    expect(`${unknownFlag.stdout}\n${unknownFlag.stderr}`).toMatch(/Unknown migrate flag/i);
    expect(fsSync.existsSync(dbDir)).toBe(false);

    // Explicit `migrate.ts --init` creates DB_DIR + latest-schema gallery.sqlite with 0 leftover artifacts.
    const initViaMigrate = runTsxScriptSync('src/scripts/migrate.ts', ['--init'], env);
    expect(initViaMigrate.status, `${initViaMigrate.stdout}\n${initViaMigrate.stderr}`).toBe(0);
    expect(initViaMigrate.stdout).toMatch(/Initialized new SQLite database/i);
    expect(fsSync.existsSync(dbPath)).toBe(true);
    expect(await fs.readdir(dbDir)).toEqual(['gallery.sqlite']);

    const expectedVersions = getExpectedMigrationVersions();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      const appliedRows = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
        .all() as Array<{ version: string }>;
      expect(appliedRows.map((row) => row.version)).toEqual(expectedVersions);
    } finally {
      db.close();
    }

    // Re-running `migrate.ts --init` on an already-initialized DB refuses to overwrite it.
    const beforeBytes = await fs.readFile(dbPath);
    const repeatInit = runTsxScriptSync('src/scripts/migrate.ts', ['--init'], env);
    expect(repeatInit.status).not.toBe(0);
    expect(`${repeatInit.stdout}\n${repeatInit.stderr}`).toMatch(/already exists/i);
    expect(await fs.readFile(dbPath)).toEqual(beforeBytes);
  }, 60_000);
});
