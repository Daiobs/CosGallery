import { spawnSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AUTH_PASSWORD_HASH_SETTING_KEY,
  AUTH_PASSWORD_SALT_SETTING_KEY,
  AUTH_SESSION_SECRET_SETTING_KEY,
  AUTH_SESSION_VERSION_SETTING_KEY,
  AUTH_STATE_SETTING_KEY,
  AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
  AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
  AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
} from '../src/constants/app-setting-keys.js';
import {
  assertPersistentDatabaseOpenAllowed,
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  openGuardedDatabase
} from '../src/db/database-open-guard.js';
import { initializePersistentDatabase } from '../src/db/init-database.js';
import { requestTestApp } from './http-test-utils.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(testDir, '..');
const worktreeRoot = path.resolve(serverRoot, '..');
const tsxLoader = pathToFileURL(path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildIsolatedProcessEnv(
  root: string,
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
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
    SERVER_HOST: '127.0.0.1',
    SERVER_PORT: '4399'
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function runTsxScript(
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

function runTsxEval(code: string, env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    ['--import', tsxLoader, '--input-type=module', '-e', code],
    {
      cwd: serverRoot,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000
    }
  );
}

function createLegacyPreBaselineDb(databasePath: string): void {
  fsSync.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        folder_path TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id INTEGER NOT NULL,
        filename TEXT NOT NULL,
        extension TEXT NOT NULL,
        relative_path TEXT NOT NULL UNIQUE,
        absolute_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        checksum_or_fingerprint TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        first_seen_at TEXT NOT NULL,
        sort_timestamp INTEGER NOT NULL,
        thumbnail_path TEXT NOT NULL,
        preview_path TEXT NOT NULL,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
      );
    `);
  } finally {
    db.close();
  }
}

function simulateLegacyOldAuthWrite(
  db: DatabaseSync,
  mode: 'enable' | 'disable',
  password = 'legacy-old-password-123'
): { hash: string; salt: string; secret: string } | null {
  const keys = [
    AUTH_PASSWORD_HASH_SETTING_KEY,
    AUTH_PASSWORD_SALT_SETTING_KEY,
    AUTH_SESSION_SECRET_SETTING_KEY,
    AUTH_SESSION_VERSION_SETTING_KEY,
    AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
    AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
    AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
  ];
  if (mode === 'disable') {
    for (const key of keys) {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
    }
    return null;
  }

  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFKC'), salt, 64);
  const secret = randomBytes(32);
  const upsert = db.prepare(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  upsert.run(AUTH_PASSWORD_HASH_SETTING_KEY, hash.toString('base64url'));
  upsert.run(AUTH_PASSWORD_SALT_SETTING_KEY, salt.toString('base64url'));
  upsert.run(AUTH_SESSION_SECRET_SETTING_KEY, secret.toString('base64url'));
  upsert.run(AUTH_SESSION_VERSION_SETTING_KEY, '1');
  upsert.run(AUTH_VIEWER_ACCESS_MODE_SETTING_KEY, 'off');
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY);
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY);
  return {
    hash: hash.toString('base64url'),
    salt: salt.toString('base64url'),
    secret: secret.toString('base64url')
  };
}

function simulateLegacyOldAuthRead(db: DatabaseSync): {
  enabled: boolean;
  verifyPassword: (password: string) => boolean;
} {
  const get = (key: string) =>
    (db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  const hashRaw = get(AUTH_PASSWORD_HASH_SETTING_KEY);
  const saltRaw = get(AUTH_PASSWORD_SALT_SETTING_KEY);
  const secretRaw = get(AUTH_SESSION_SECRET_SETTING_KEY);
  const svRaw = get(AUTH_SESSION_VERSION_SETTING_KEY);
  const hash = hashRaw ? Buffer.from(hashRaw, 'base64url') : null;
  const salt = saltRaw ? Buffer.from(saltRaw, 'base64url') : null;
  const secret = secretRaw ? Buffer.from(secretRaw, 'base64url') : null;
  const sv = svRaw ? Number.parseInt(svRaw, 10) : 0;
  const enabled = Boolean(hash?.length && salt?.length && secret?.length && Number.isInteger(sv) && sv > 0);
  return {
    enabled,
    verifyPassword(password: string) {
      if (!enabled || !hash || !salt) return false;
      return scryptSync(password.normalize('NFKC'), salt, 64).equals(hash);
    }
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.sequential('W1-S2A persistence fail-closed, init-db, auth state machine & HealthResponseV1', () => {
  describe('1. ESM import zero-DB-side-effect proof', () => {
    it('importing auth-service, scanner-service, and app in production with missing DB creates 0 files', async () => {
      const root = await makeTempDir('cosgallery-esm-zero-db-');
      const dbDir = path.join(root, 'data', 'db');
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxEval(
        `
        await import('./src/services/auth-service.ts');
        await import('./src/services/scanner-service.ts');
        await import('./src/app.ts');
        console.log('IMPORT_OK');
        `,
        env
      );

      expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('IMPORT_OK');
      expect(fsSync.existsSync(dbDir)).toBe(false);
      expect(fsSync.existsSync(path.join(dbDir, 'gallery.sqlite'))).toBe(false);
    });
  });

  describe('2. Process-level DB open guard fault matrix', () => {
    it('fails closed on missing gallery.sqlite in production and creates 0 files', async () => {
      const root = await makeTempDir('cosgallery-guard-missing-');
      const dbDir = path.join(root, 'data', 'db');
      await fs.mkdir(dbDir, { recursive: true });
      const env = buildIsolatedProcessEnv(root);

      const migrateResult = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(migrateResult.status).not.toBe(0);
      expect(`${migrateResult.stdout}\n${migrateResult.stderr}`).toMatch(/init-db|does not exist/i);
      expect(await fs.readdir(dbDir)).toEqual([]);
    });

    it('fails closed on 0-byte gallery.sqlite without overwriting it', async () => {
      const root = await makeTempDir('cosgallery-guard-zero-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(dbDir, { recursive: true });
      await fs.writeFile(dbPath, Buffer.alloc(0));
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/0 bytes/i);
      expect((await fs.stat(dbPath)).size).toBe(0);
    });

    it('fails closed when gallery.sqlite path is a directory', async () => {
      const root = await makeTempDir('cosgallery-guard-dir-');
      const dbPath = path.join(root, 'data', 'db', 'gallery.sqlite');
      await fs.mkdir(dbPath, { recursive: true });
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/directory/i);
      expect((await fs.lstat(dbPath)).isDirectory()).toBe(true);
    });

    it('fails closed without :memory: fallback when DB_DIR is a regular file in production', async () => {
      const root = await makeTempDir('cosgallery-guard-file-dbdir-');
      const dataDir = path.join(root, 'data');
      const occupied = path.join(dataDir, 'db');
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(occupied, 'not-a-directory');
      const env = buildIsolatedProcessEnv(root, { DB_DIR: occupied });

      const result = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).not.toContain('Skipping Dbmate migrations');
      expect(await fs.readFile(occupied, 'utf8')).toBe('not-a-directory');
    });

    it('fails closed on symlink / NTFS junction at DB_DIR and gallery.sqlite', async () => {
      const root = await makeTempDir('cosgallery-guard-link-');
      const realDbDir = path.join(root, 'real-db');
      const realDbPath = path.join(realDbDir, 'gallery.sqlite');
      initializePersistentDatabase({ databasePath: realDbPath, dataRoot: path.join(root, 'real-data') });

      const linkedDbDir = path.join(root, 'linked-db');
      fsSync.symlinkSync(realDbDir, linkedDbDir, process.platform === 'win32' ? 'junction' : 'dir');

      const dirLinkEnv = buildIsolatedProcessEnv(root, { DB_DIR: linkedDbDir });
      const dirLinkResult = runTsxScript('src/scripts/migrate.ts', [], dirLinkEnv);
      expect(dirLinkResult.status).not.toBe(0);
      expect(`${dirLinkResult.stdout}\n${dirLinkResult.stderr}`).toMatch(/symlink|junction/i);

      // File symlink (best-effort on Windows if privilege allows; junction for file path always tested via guard)
      const fileLinkDir = path.join(root, 'file-link-dir');
      await fs.mkdir(fileLinkDir, { recursive: true });
      const fileLink = path.join(fileLinkDir, 'gallery.sqlite');
      let fileLinkCreated = false;
      try {
        fsSync.symlinkSync(realDbPath, fileLink, 'file');
        fileLinkCreated = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'ENOTSUP') throw error;
      }
      if (fileLinkCreated) {
        const fileLinkEnv = buildIsolatedProcessEnv(root, { DB_DIR: fileLinkDir });
        const fileLinkResult = runTsxScript('src/scripts/migrate.ts', [], fileLinkEnv);
        expect(fileLinkResult.status).not.toBe(0);
        expect(`${fileLinkResult.stdout}\n${fileLinkResult.stderr}`).toMatch(/symlink|junction/i);
      }
    });

    it('rejects valid SQLite files from unrelated apps (including schema_migrations-only) without modifying them', async () => {
      const root = await makeTempDir('cosgallery-guard-foreign-');
      for (const [label, ddl] of [
        ['unrelated tables', 'CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT); CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT);'],
        ['schema_migrations only', "CREATE TABLE schema_migrations(version TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES('000001');"]
      ] as const) {
        const caseRoot = path.join(root, label.replaceAll(' ', '-'));
        const dbDir = path.join(caseRoot, 'data', 'db');
        const dbPath = path.join(dbDir, 'gallery.sqlite');
        await fs.mkdir(dbDir, { recursive: true });
        const foreign = new DatabaseSync(dbPath);
        try {
          foreign.exec(ddl);
        } finally {
          foreign.close();
        }
        const beforeBytes = await fs.readFile(dbPath);
        const env = buildIsolatedProcessEnv(caseRoot);

        const result = runTsxScript('src/scripts/migrate.ts', [], env);
        expect(result.status, label).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`, label).toMatch(/recognized CosGallery\/Foldergram/i);
        expect(await fs.readFile(dbPath)).toEqual(beforeBytes);
      }
    });

    it('rejects corrupted SQLite bytes without overwriting the file', async () => {
      const root = await makeTempDir('cosgallery-guard-corrupt-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(dbDir, { recursive: true });
      const garbage = Buffer.from('not-a-valid-sqlite-header-payload-1234567890');
      await fs.writeFile(dbPath, garbage);
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/SQLite 3 header|corrupt/i);
      expect(await fs.readFile(dbPath)).toEqual(garbage);
    });

    it('rejects NODE_ENV=test pointing inside repositoryRoot (<worktree>/data/db/gallery.sqlite)', () => {
      const repoDbPath = path.join(worktreeRoot, 'data', 'db', 'gallery.sqlite');
      expect(isIsolatedTestDatabaseAllowed(repoDbPath, { nodeEnv: 'test' })).toBe(false);
      expect(() =>
        assertPersistentDatabaseOpenAllowed(repoDbPath, {
          mode: 'write',
          allowCreateInIsolatedTest: true,
          nodeEnv: 'test'
        })
      ).toThrow(DatabaseOpenGuardError);
    });

    it('isolates NODE_ENV=test from linked main Git repo, sibling worktrees, and arbitrary paths outside temp (CG5-03)', async () => {
      const root = await makeTempDir('cosgallery-cg5-03-');
      const fakeMainRepo = path.join(root, 'main-repo');
      const fakeWorktree = path.join(root, 'temp-root', 'wt-candidate');
      const fakeSiblingWorktree = path.join(root, 'temp-root', 'wt-sibling');
      const allowedTempRoot = path.join(root, 'temp-root');
      const outsideHostDir = path.join(root, 'host-prod-data');

      // Build a real Git worktree pointer structure (fakeWorktree/.git -> fakeMainRepo/.git/worktrees/wt-candidate).
      const worktreeGitDir = path.join(fakeMainRepo, '.git', 'worktrees', 'wt-candidate');
      await fs.mkdir(worktreeGitDir, { recursive: true });
      await fs.writeFile(path.join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');
      await fs.mkdir(fakeWorktree, { recursive: true });
      await fs.writeFile(path.join(fakeWorktree, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');
      await fs.mkdir(fakeSiblingWorktree, { recursive: true });
      await fs.writeFile(path.join(fakeSiblingWorktree, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');
      await fs.mkdir(outsideHostDir, { recursive: true });

      // 1) Main repo DB must be rejected when running from linked temp worktree.
      const mainRepoDb = path.join(fakeMainRepo, 'data', 'db', 'gallery.sqlite');
      expect(
        isIsolatedTestDatabaseAllowed(mainRepoDb, {
          nodeEnv: 'test',
          repoRoot: fakeWorktree,
          tempRoot: allowedTempRoot
        })
      ).toBe(false);
      expect(() =>
        assertPersistentDatabaseOpenAllowed(mainRepoDb, {
          mode: 'write',
          allowCreateInIsolatedTest: true,
          nodeEnv: 'test',
          repoRoot: fakeWorktree,
          tempRoot: allowedTempRoot
        })
      ).toThrow(DatabaseOpenGuardError);

      // 2) Sibling Git worktree inside tempRoot must also be rejected.
      const siblingWorktreeDb = path.join(fakeSiblingWorktree, 'data', 'db', 'gallery.sqlite');
      expect(
        isIsolatedTestDatabaseAllowed(siblingWorktreeDb, {
          nodeEnv: 'test',
          repoRoot: fakeWorktree,
          tempRoot: allowedTempRoot
        })
      ).toBe(false);

      // 3) Arbitrary non-temp host path outside tempRoot must be rejected even though outside repoRoot.
      const outsideHostDb = path.join(outsideHostDir, 'db', 'gallery.sqlite');
      expect(
        isIsolatedTestDatabaseAllowed(outsideHostDb, {
          nodeEnv: 'test',
          repoRoot: fakeWorktree,
          tempRoot: allowedTempRoot
        })
      ).toBe(false);

      // 4) Clean non-Git subdirectory strictly inside tempRoot is allowed.
      const isolatedTestDb = path.join(allowedTempRoot, 'vitest-isolated-run', 'db', 'gallery.sqlite');
      expect(
        isIsolatedTestDatabaseAllowed(isolatedTestDb, {
          nodeEnv: 'test',
          repoRoot: fakeWorktree,
          tempRoot: allowedTempRoot
        })
      ).toBe(true);
    });

    it('guards against stat-to-open disappearance race and removes only the newly created empty stub', async () => {
      const root = await makeTempDir('cosgallery-guard-race-');
      const dbPath = path.join(root, 'db', 'gallery.sqlite');
      initializePersistentDatabase({ databasePath: dbPath, dataRoot: path.join(root, 'data') });

      expect(() =>
        openGuardedDatabase(dbPath, {
          mode: 'write',
          nodeEnv: 'production',
          _beforeOpenForTest: () => {
            fsSync.unlinkSync(dbPath);
          }
        })
      ).toThrowError(expect.objectContaining({ code: 'DATABASE_FILE_MISSING' }));

      expect(fsSync.existsSync(dbPath)).toBe(false);
    });

    it('opens and migrates valid pre-baseline legacy and current CosGallery DBs in production while preserving integrity_check & pre-migration recovery', async () => {
      const root = await makeTempDir('cosgallery-guard-valid-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      const backupRoot = path.join(root, 'backups');
      createLegacyPreBaselineDb(dbPath);

      const env = buildIsolatedProcessEnv(root, { BACKUP_ROOT: backupRoot });
      const firstMigrate = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(firstMigrate.status, `${firstMigrate.stdout}\n${firstMigrate.stderr}`).toBe(0);

      // Verify pre-migration recovery point was created and DB passes integrity_check.
      const backupPoints = (await fs.readdir(backupRoot)).filter((name) => name.startsWith('point-'));
      expect(backupPoints.length).toBeGreaterThanOrEqual(1);

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }

      // Second production startup against current migrated DB succeeds cleanly.
      const secondMigrate = runTsxScript('src/scripts/migrate.ts', [], env);
      expect(secondMigrate.status, `${secondMigrate.stdout}\n${secondMigrate.stderr}`).toBe(0);
    });
  });

  describe('3. Explicit CLI init-db, migrate --init, maintenance CLIs & catalog worker', () => {
    it('initializes fresh DB via both init-db.ts and migrate.ts --init with 0 leftover tmp/lock files', async () => {
      for (const [script, args] of [
        ['src/scripts/init-db.ts', []],
        ['src/scripts/migrate.ts', ['--init']]
      ] as const) {
        const root = await makeTempDir('cosgallery-init-fresh-');
        const dbDir = path.join(root, 'data', 'db');
        const dbPath = path.join(dbDir, 'gallery.sqlite');
        // .gitkeep in sibling dirs must be allowed
        await fs.mkdir(path.join(root, 'data', 'thumbnails'), { recursive: true });
        await fs.writeFile(path.join(root, 'data', 'thumbnails', '.gitkeep'), '');
        const env = buildIsolatedProcessEnv(root);

        const result = runTsxScript(script, [...args], env);
        expect(result.status, `${script}: ${result.stdout}\n${result.stderr}`).toBe(0);
        expect(fsSync.existsSync(dbPath)).toBe(true);
        expect(await fs.readdir(dbDir)).toEqual(['gallery.sqlite']);

        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
          expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        } finally {
          db.close();
        }
      }
    });

    it('refuses init-db when gallery.sqlite already exists (even if 0 bytes)', async () => {
      const root = await makeTempDir('cosgallery-init-exists-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(dbDir, { recursive: true });
      await fs.writeFile(dbPath, Buffer.alloc(0));
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/init-db.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/already exists/i);
      expect((await fs.stat(dbPath)).size).toBe(0);
    });

    it('refuses init-db when sibling deployment data exists (thumbnails/aa/x.webp)', async () => {
      const root = await makeTempDir('cosgallery-init-sibling-');
      const thumbFile = path.join(root, 'data', 'thumbnails', 'aa', 'x.webp');
      await fs.mkdir(path.dirname(thumbFile), { recursive: true });
      await fs.writeFile(thumbFile, 'existing-derivative');
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/init-db.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/existing deployment data/i);
      expect(fsSync.existsSync(path.join(root, 'data', 'db', 'gallery.sqlite'))).toBe(false);
    });

    it('refuses concurrent init-db when .gallery-init-lock exists and preserves existing lock', async () => {
      const root = await makeTempDir('cosgallery-init-lock-');
      const dbDir = path.join(root, 'data', 'db');
      const lockDir = path.join(dbDir, '.gallery-init-lock');
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999 }));
      const env = buildIsolatedProcessEnv(root);

      const result = runTsxScript('src/scripts/init-db.ts', [], env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/lock/i);
      expect(fsSync.existsSync(lockDir)).toBe(true);
      expect(fsSync.existsSync(path.join(dbDir, 'gallery.sqlite'))).toBe(false);
    });

    it('cleans up temp files and never publishes target when init fails mid-init or target appears concurrently', async () => {
      const root = await makeTempDir('cosgallery-init-midfail-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');

      expect(() =>
        initializePersistentDatabase({
          databasePath: dbPath,
          dataRoot: path.join(root, 'data'),
          _beforePublishForTest: () => {
            throw new Error('simulated mid-init crash');
          }
        })
      ).toThrow('simulated mid-init crash');

      expect(await fs.readdir(dbDir)).toEqual([]);

      // Concurrent target appearance before linkSync: refuses to overwrite target and cleans temp.
      expect(() =>
        initializePersistentDatabase({
          databasePath: dbPath,
          dataRoot: path.join(root, 'data'),
          _beforePublishForTest: () => {
            fsSync.writeFileSync(dbPath, 'concurrent-winner');
          }
        })
      ).toThrowError(expect.objectContaining({ code: 'DATABASE_TARGET_EXISTS' }));

      expect(await fs.readFile(dbPath, 'utf8')).toBe('concurrent-winner');
      expect(await fs.readdir(dbDir)).toEqual(['gallery.sqlite']);
    });

    it('maintenance CLIs and resource-catalog-worker respect DB open guard without creating missing DB', async () => {
      const root = await makeTempDir('cosgallery-cli-guard-');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(dbDir, { recursive: true });
      const env = buildIsolatedProcessEnv(root);

      // reconcile-costuan-numbering dry-run & apply on missing DB
      const reconcileDry = runTsxScript(
        'src/scripts/reconcile-costuan-numbering.ts',
        ['--creator', 'Synthetic', '--database', dbPath],
        env
      );
      expect(reconcileDry.status).not.toBe(0);
      expect(fsSync.existsSync(dbPath)).toBe(false);

      const reconcileApply = runTsxScript(
        'src/scripts/reconcile-costuan-numbering.ts',
        ['--creator', 'Synthetic', '--database', dbPath, '--apply', '--confirm', 'COSTUAN_NUMBERING_RECONCILIATION_V1'],
        env
      );
      expect(reconcileApply.status).not.toBe(0);
      expect(fsSync.existsSync(dbPath)).toBe(false);

      // rescan.ts on missing DB
      const rescanResult = runTsxScript('src/scripts/rescan.ts', [], env);
      expect(rescanResult.status).not.toBe(0);
      expect(fsSync.existsSync(dbPath)).toBe(false);

      // local-ingest.ts on missing DB
      const ingestResult = runTsxScript('src/scripts/local-ingest.ts', ['jobs'], env);
      expect(ingestResult.status).not.toBe(0);
      expect(fsSync.existsSync(dbPath)).toBe(false);

      // resource-catalog-worker.ts on missing DB
      const workerUrl = pathToFileURL(path.join(serverRoot, 'src', 'services', 'resource-catalog-worker.ts'));
      const workerError = await new Promise<Error | null>((resolve) => {
        const worker = new Worker(workerUrl, {
          workerData: { databasePath: dbPath },
          execArgv: ['--import', tsxLoader],
          env
        });
        worker.once('error', (error) => resolve(error));
        worker.once('exit', (code) => {
          if (code === 0) resolve(null);
        });
      });
      expect(workerError).not.toBeNull();
      expect(fsSync.existsSync(dbPath)).toBe(false);
    });
  });

  describe('4. Auth state machine, atomic transaction, protocol boundaries & bidirectional rollback', () => {
    async function setupIsolatedApp(nodeEnv: 'test' | 'production' = 'production') {
      const root = await makeTempDir('cosgallery-auth-s2a-');
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('SERVER_HOST', '127.0.0.1');
      vi.stubEnv('SERVER_PORT', '4141');
      vi.stubEnv('SERVER_ALLOWED_HOSTS', '');
      vi.stubEnv('CSRF_TRUSTED_ORIGINS', '');
      vi.stubEnv('APP_ENV_FILE', path.join(root, 'missing.env'));
      vi.stubEnv('APP_RUN_CONFIG_FILE', path.join(root, 'missing.xml'));
      for (const [key, suffix] of Object.entries({
        DATA_ROOT: 'data',
        DB_DIR: 'data/db',
        GALLERY_ROOT: 'data/gallery',
        THUMBNAILS_DIR: 'data/thumbnails',
        PREVIEWS_DIR: 'data/previews',
        BACKUP_ROOT: 'backups'
      })) {
        const target = path.join(root, suffix);
        await fs.mkdir(target, { recursive: true });
        vi.stubEnv(key, target);
      }

      vi.resetModules();
      const { initializePersistentDatabase: initDb } = await import('../src/db/init-database.js');
      initDb();

      const { databaseManager } = await import('../src/db/database.js');
      const { appSettingsRepository } = await import('../src/db/repositories.js');
      const { authService } = await import('../src/services/auth-service.js');
      const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
      const { CompanionGrantService } = await import('../src/services/companion-grant-service.js');
      const { createApp } = await import('../src/app.js');

      const app = createApp();
      return {
        root,
        app,
        databaseManager,
        appSettingsRepository,
        authService,
        ArchiveBridgeService,
        CompanionGrantService
      };
    }

    it('classifies uninitialized, disabled, enabled, and all partial/corrupt states with strict fail-closed HTTP/Media/Bridge/Companion boundaries', async () => {
      const ctx = await setupIsolatedApp('production');
      const host = { host: 'localhost:4141' };
      const intent = { ...host, 'x-foldergram-intent': '1' };

      try {
        // 1) uninitialized (0 keys)
        expect(ctx.authService.getAuthState()).toBe('uninitialized');
        const uninitStatus = await requestTestApp(ctx.app, 'GET', '/api/auth/status', host);
        expect(uninitStatus.status).toBe(200);
        expect(uninitStatus.body).toMatchObject({
          authState: 'uninitialized',
          enabled: false,
          authenticated: true,
          role: 'admin'
        });

        // Provision a bridge token and a Companion grant while auth is healthy
        const bridgeToken = new ctx.ArchiveBridgeService().rotateToken();
        const companionOrigin = `chrome-extension://${'a'.repeat(32)}`;
        const companionGrant = new ctx.CompanionGrantService().create({
          label: 'S2A Companion',
          extensionOrigin: companionOrigin,
          scopes: ['identity:read', 'summary:read']
        });

        // 2) enabled with password viewer mode
        ctx.authService.setAdminPassword('admin-secret-123');
        expect(ctx.appSettingsRepository.get(AUTH_STATE_SETTING_KEY)).toBe('enabled');
        expect(ctx.authService.getAuthState()).toBe('enabled');
        ctx.authService.setViewerAccess('password', 'viewer-secret-123');
        expect(ctx.authService.authenticatePassword('admin-secret-123')).toBe('admin');
        expect(ctx.authService.authenticatePassword('viewer-secret-123')).toBe('viewer');

        // 3) disabled explicitly sets auth.state='disabled' and removes 7 keys
        ctx.authService.disable();
        expect(ctx.authService.getAuthState()).toBe('disabled');
        expect(ctx.appSettingsRepository.get(AUTH_STATE_SETTING_KEY)).toBe('disabled');
        for (const key of [
          AUTH_PASSWORD_HASH_SETTING_KEY,
          AUTH_PASSWORD_SALT_SETTING_KEY,
          AUTH_SESSION_SECRET_SETTING_KEY,
          AUTH_SESSION_VERSION_SETTING_KEY,
          AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
          AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
          AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
        ]) {
          expect(ctx.appSettingsRepository.get(key)).toBeNull();
        }
        const disabledStatus = await requestTestApp(ctx.app, 'GET', '/api/auth/status', host);
        expect(disabledStatus.body).toMatchObject({
          authState: 'disabled',
          enabled: false,
          authenticated: true,
          role: 'admin'
        });

        // 4) All corrupt permutations must classify as 'corrupt' and fail closed!
        const validHash = randomBytes(64).toString('base64url');
        const validSalt = randomBytes(16).toString('base64url');
        const validSecret = randomBytes(32).toString('base64url');
        const corruptCases: Array<[string, Record<string, string>]> = [
          ['only 1 core key', { [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash }],
          ['3 core keys missing sv', {
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret
          }],
          ['short hash (63B)', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: randomBytes(63).toString('base64url'),
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1'
          }],
          ['short salt (15B)', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: randomBytes(15).toString('base64url'),
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1'
          }],
          ['short sessionSecret (31B)', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: randomBytes(31).toString('base64url'),
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1'
          }],
          ['non-canonical base64url with padding', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: `${validHash}=`,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1'
          }],
          ['sv=0', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '0'
          }],
          ['sv trailing garbage', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1abc'
          }],
          ['unknown auth.state', {
            [AUTH_STATE_SETTING_KEY]: 'legacy-unknown'
          }],
          ['unknown viewer mode', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1',
            [AUTH_VIEWER_ACCESS_MODE_SETTING_KEY]: 'guest'
          }],
          ['viewer=password missing viewer hash', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1',
            [AUTH_VIEWER_ACCESS_MODE_SETTING_KEY]: 'password',
            [AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY]: validSalt
          }],
          ['orphan viewer hash in off mode', {
            [AUTH_STATE_SETTING_KEY]: 'enabled',
            [AUTH_PASSWORD_HASH_SETTING_KEY]: validHash,
            [AUTH_PASSWORD_SALT_SETTING_KEY]: validSalt,
            [AUTH_SESSION_SECRET_SETTING_KEY]: validSecret,
            [AUTH_SESSION_VERSION_SETTING_KEY]: '1',
            [AUTH_VIEWER_ACCESS_MODE_SETTING_KEY]: 'off',
            [AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY]: validHash
          }]
        ];

        const allAuthKeys = [
          AUTH_STATE_SETTING_KEY,
          AUTH_PASSWORD_HASH_SETTING_KEY,
          AUTH_PASSWORD_SALT_SETTING_KEY,
          AUTH_SESSION_SECRET_SETTING_KEY,
          AUTH_SESSION_VERSION_SETTING_KEY,
          AUTH_VIEWER_ACCESS_MODE_SETTING_KEY,
          AUTH_VIEWER_PASSWORD_HASH_SETTING_KEY,
          AUTH_VIEWER_PASSWORD_SALT_SETTING_KEY
        ];

        for (const [label, rows] of corruptCases) {
          ctx.databaseManager.connection.exec('BEGIN IMMEDIATE');
          try {
            for (const key of allAuthKeys) ctx.appSettingsRepository.remove(key);
            for (const [key, value] of Object.entries(rows)) ctx.appSettingsRepository.set(key, value);
            ctx.databaseManager.connection.exec('COMMIT');
          } catch (error) {
            if (ctx.databaseManager.connection.isTransaction) {
              ctx.databaseManager.connection.exec('ROLLBACK');
            }
            throw error;
          }
          ctx.authService.refresh();
          expect(ctx.authService.getAuthState(), label).toBe('corrupt');
          expect(ctx.authService.isCorrupt(), label).toBe(true);
        }

        // Verify HTTP / Media / Bridge / Companion / Health boundaries while authState === 'corrupt'
        const health = await requestTestApp(ctx.app, 'GET', '/api/health', host);
        expect(health.status).toBe(200);
        expect(health.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'degraded',
          authState: 'corrupt',
          storage: { available: true, persistenceMode: 'persistent', libraryIdentityState: 'uninitialized' },
          capabilities: {
            databaseWritable: true,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        });

        const status = await requestTestApp(ctx.app, 'GET', '/api/auth/status', host);
        expect(status.status).toBe(200);
        expect(status.body).toMatchObject({
          authState: 'corrupt',
          enabled: false,
          authenticated: false,
          role: 'anonymous',
          capabilities: {
            canManageLibrary: false,
            canDeleteMedia: false,
            canAccessSettings: false,
            canUseSharedLikes: false,
            canUseLocalFavorites: false,
            canUseSharedCollections: false,
            canUseLocalCollections: false
          }
        });

        // Protected API, auth mutation, share, and media routes all return 503 AUTH_CONFIG_CORRUPT
        for (const [method, endpoint] of [
          ['GET', '/api/feed'],
          ['POST', '/api/auth/login'],
          ['PUT', '/api/auth/password'],
          ['GET', '/api/share/folders/demo/access'],
          ['GET', '/thumbnails/any.webp'],
          ['GET', '/previews/any.webp']
        ] as const) {
          const response = await requestTestApp(ctx.app, method, endpoint, intent, {});
          expect(response.status, `${method} ${endpoint}`).toBe(503);
          expect(response.body.code, `${method} ${endpoint}`).toBe('AUTH_CONFIG_CORRUPT');
        }

        // Archive bridge mutating routes blocked with 503 AUTH_CONFIG_CORRUPT; read ping remains valid on healthy DB
        const bridgeHeaders = { ...host, 'x-cosgallery-bridge-token': bridgeToken };
        const bridgeRead = await requestTestApp(ctx.app, 'GET', '/api/archive-bridge/ping', bridgeHeaders);
        expect(bridgeRead.status).toBe(200);
        const bridgeWrite = await requestTestApp(ctx.app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, { workerId: 'w1' });
        expect(bridgeWrite.status).toBe(503);
        expect(bridgeWrite.body.code).toBe('AUTH_CONFIG_CORRUPT');

        // Companion read-only retains independent Bearer grant boundary on healthy DB (zero protected-media bypass)
        const companionHeaders = { ...host, origin: companionOrigin, authorization: `Bearer ${companionGrant.token}` };
        const companionOk = await requestTestApp(ctx.app, 'GET', '/api/companion/v1/connection', companionHeaders);
        expect(companionOk.status).toBe(200);
        const companionMediaBlocked = await requestTestApp(ctx.app, 'GET', '/thumbnails/any.webp', companionHeaders);
        expect(companionMediaBlocked.status).toBe(503);
        expect(companionMediaBlocked.body.code).toBe('AUTH_CONFIG_CORRUPT');
      } finally {
        ctx.databaseManager.close();
      }
    }, 60_000);

    it('rolls back mid-transaction SQLite failures cleanly for setAdminPassword, setViewerAccess, and disable', async () => {
      const ctx = await setupIsolatedApp('production');
      try {
        const db = ctx.databaseManager.connection;
        const snapshotRows = () =>
          db
            .prepare("SELECT key, value FROM app_settings WHERE key LIKE 'auth.%' ORDER BY key")
            .all();

        // 1) Mid-write failure during setAdminPassword (abort when writing auth.session_version)
        db.exec(`
          CREATE TRIGGER fail_auth_sv BEFORE INSERT ON app_settings
          WHEN NEW.key = 'auth.session_version'
          BEGIN SELECT RAISE(ABORT, 'injected mid-write failure'); END;
        `);
        expect(() => ctx.authService.setAdminPassword('atomic-admin-123')).toThrow(/injected mid-write failure/);
        expect(snapshotRows()).toEqual([]);
        expect(ctx.authService.getAuthState()).toBe('uninitialized');
        db.exec('DROP TRIGGER fail_auth_sv');

        // Succeed normally
        ctx.authService.setAdminPassword('atomic-admin-123');
        const enabledSnapshot = snapshotRows();
        expect(ctx.authService.getAuthState()).toBe('enabled');

        // 2) Mid-write failure during setViewerAccess (abort on update of auth.session_version)
        db.exec(`
          CREATE TRIGGER fail_viewer_sv BEFORE UPDATE ON app_settings
          WHEN NEW.key = 'auth.session_version'
          BEGIN SELECT RAISE(ABORT, 'injected viewer failure'); END;
        `);
        expect(() => ctx.authService.setViewerAccess('password', 'atomic-viewer-123')).toThrow(/injected viewer failure/);
        expect(snapshotRows()).toEqual(enabledSnapshot);
        expect(ctx.authService.getViewerAccessMode()).toBe('off');
        expect(ctx.authService.verifyAdminPassword('atomic-admin-123')).toBe(true);
        db.exec('DROP TRIGGER fail_viewer_sv');

        // 3) Mid-delete failure during disable (abort when deleting auth.session_version)
        db.exec(`
          CREATE TRIGGER fail_disable_sv BEFORE DELETE ON app_settings
          WHEN OLD.key = 'auth.session_version'
          BEGIN SELECT RAISE(ABORT, 'injected disable failure'); END;
        `);
        expect(() => ctx.authService.disable()).toThrow(/injected disable failure/);
        expect(snapshotRows()).toEqual(enabledSnapshot);
        expect(ctx.authService.getAuthState()).toBe('enabled');
        expect(ctx.authService.verifyAdminPassword('atomic-admin-123')).toBe(true);
        db.exec('DROP TRIGGER fail_disable_sv');
      } finally {
        ctx.databaseManager.close();
      }
    }, 60_000);

    it('satisfies the full bidirectional rollback matrix between old and new auth persistence', async () => {
      const ctx = await setupIsolatedApp('production');
      try {
        const db = ctx.databaseManager.connection;
        const clearAllAuth = () => {
          db.exec("DELETE FROM app_settings WHERE key LIKE 'auth.%'");
          ctx.authService.refresh();
        };

        // Matrix 1: old(uninit) -> new -> old -> new
        clearAllAuth();
        expect(simulateLegacyOldAuthRead(db).enabled).toBe(false);
        expect(ctx.authService.getAuthState()).toBe('uninitialized');
        expect(simulateLegacyOldAuthRead(db).enabled).toBe(false);
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('uninitialized');

        // Matrix 2: old(enabled) -> new(change pw) -> old(verify) -> new
        clearAllAuth();
        simulateLegacyOldAuthWrite(db, 'enable', 'old-password-111');
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('enabled');
        expect(ctx.authService.verifyAdminPassword('old-password-111')).toBe(true);
        ctx.authService.setAdminPassword('new-password-222');
        expect(simulateLegacyOldAuthRead(db).enabled).toBe(true);
        expect(simulateLegacyOldAuthRead(db).verifyPassword('new-password-222')).toBe(true);
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('enabled');
        expect(ctx.authService.verifyAdminPassword('new-password-222')).toBe(true);

        // Matrix 3: old(enabled) -> new(disable) -> old(verify no-pw) -> new
        clearAllAuth();
        simulateLegacyOldAuthWrite(db, 'enable', 'old-password-333');
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('enabled');
        ctx.authService.disable();
        expect(simulateLegacyOldAuthRead(db).enabled).toBe(false);
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('disabled');

        // Matrix 4: new(enabled) -> old(disable deleting 7 keys only) -> new(detects auth.state='enabled' mismatch -> corrupt fail-closed!)
        clearAllAuth();
        ctx.authService.setAdminPassword('new-password-444');
        simulateLegacyOldAuthWrite(db, 'disable');
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('corrupt');
        expect(ctx.authService.isCorrupt()).toBe(true);

        // Matrix 5: new(disabled) -> old(enable/change pw without clearing auth.state='disabled') -> new(detects contradiction -> corrupt fail-closed, NEVER grants admin!)
        clearAllAuth();
        ctx.authService.setAdminPassword('new-password-555');
        ctx.authService.disable();
        expect(ctx.authService.getAuthState()).toBe('disabled');
        simulateLegacyOldAuthWrite(db, 'enable', 'old-re-enabled-666');
        ctx.authService.refresh();
        expect(ctx.authService.getAuthState()).toBe('corrupt');
        expect(ctx.authService.isCorrupt()).toBe(true);
        const statusRes = await requestTestApp(ctx.app, 'GET', '/api/auth/status', { host: 'localhost:4141' });
        expect(statusRes.body).toMatchObject({
          authState: 'corrupt',
          authenticated: false,
          role: 'anonymous'
        });
        const feedRes = await requestTestApp(ctx.app, 'GET', '/api/feed', { host: 'localhost:4141' });
        expect(feedRes.status).toBe(503);
        expect(feedRes.body.code).toBe('AUTH_CONFIG_CORRUPT');
      } finally {
        ctx.databaseManager.close();
      }
    }, 60_000);
  });

  describe('5. Non-persistent / :memory: file-side-effect blocking & HealthResponseV1 truth table', () => {
    it('blocks lazy derivatives, reel remux, HTTP mutations, scanner, derivative GC, ingest, admission, review, recovery, watcher, bridge, and companion on non-persistent DB', async () => {
      const root = await makeTempDir('cosgallery-memory-block-');
      const occupiedDbDir = path.join(root, 'occupied-db-file');
      await fs.writeFile(occupiedDbDir, 'not-a-directory');
      const galleryRoot = path.join(root, 'gallery');
      const thumbsDir = path.join(root, 'thumbnails');
      const previewsDir = path.join(root, 'previews');
      await Promise.all([
        fs.mkdir(galleryRoot, { recursive: true }),
        fs.mkdir(thumbsDir, { recursive: true }),
        fs.mkdir(previewsDir, { recursive: true })
      ]);

      // Isolated test mode with occupied DB_DIR -> explicit_memory mode
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
      vi.stubEnv('DB_DIR', occupiedDbDir);
      vi.stubEnv('GALLERY_ROOT', galleryRoot);
      vi.stubEnv('THUMBNAILS_DIR', thumbsDir);
      vi.stubEnv('PREVIEWS_DIR', previewsDir);
      vi.stubEnv('BACKUP_ROOT', path.join(root, 'backups'));
      vi.stubEnv('DERIVATIVE_MODE', 'lazy');

      vi.resetModules();
      vi.doMock('../src/services/reel-video-format.js', () => ({
        inspectReelVideo: vi.fn(async () => ({ mode: 'remux', mimeType: 'video/mp4' })),
        writeReelRemux: vi.fn(async () => {
          throw new Error('writeReelRemux must not be called on non-persistent DB');
        })
      }));
      const { storageService } = await import('../src/services/storage-service.js');
      const { databaseManager } = await import('../src/db/database.js');
      const { folderRepository, imageRepository } = await import('../src/db/repositories.js');
      const { imageDerivativeVersion } = await import('../src/utils/derivative-version.js');
      const { getReelRemuxLocation } = await import('../src/services/reel-playback-service.js');
      const { serveReelMedia } = await import('../src/routes/reel-media.js');
      const { scannerService } = await import('../src/services/scanner-service.js');
      const { derivativeMigrationService } = await import('../src/services/derivative-migration-service.js');
      const { LocalIngestService } = await import('../src/services/local-ingest-service.js');
      const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
      const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
      const { LocalReviewWebService } = await import('../src/services/local-review-web-service.js');
      const { createApplicationRecoveryService } = await import('../src/services/application-recovery-service.js');
      const { watcherService } = await import('../src/services/watcher-service.js');
      const { createApp } = await import('../src/app.js');

      try {
        expect(storageService.getDatabasePath()).toBe(':memory:');
        expect(storageService.isPersistentDatabaseWritable()).toBe(false);

        const app = createApp();
        const host = { host: 'localhost:4140' };
        const intent = { ...host, 'x-foldergram-intent': '1' };

        // HealthResponseV1 in explicit_memory mode
        const healthMemory = await requestTestApp(app, 'GET', '/api/health', host);
        expect(healthMemory.status).toBe(200);
        expect(healthMemory.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'degraded',
          authState: 'uninitialized',
          storage: {
            available: true,
            usingInMemoryDatabase: true,
            persistenceMode: 'explicit_memory',
            libraryIdentityState: 'uninitialized'
          },
          capabilities: {
            databaseWritable: false,
            libraryReadable: true,
            libraryMutationsAllowed: false,
            draining: false
          }
        });

        // Seed an image and a video record in the in-memory DB + real source files on disk
        const photoPath = path.join(galleryRoot, 'album', 'pic.jpg');
        const videoPath = path.join(galleryRoot, 'album', 'clip.mov');
        await fs.mkdir(path.dirname(photoPath), { recursive: true });
        await fs.writeFile(photoPath, 'fake-jpg');
        await fs.writeFile(videoPath, 'fake-mov');
        const photoStat = await fs.stat(photoPath);
        const videoStat = await fs.stat(videoPath);

        const folder = folderRepository.upsert({ slug: 'album', name: 'Album', folderPath: 'album' });
        const photo = imageRepository.upsert({
          folderId: folder.id,
          filename: 'pic.jpg',
          extension: '.jpg',
          relativePath: 'album/pic.jpg',
          absolutePath: photoPath,
          fileSize: photoStat.size,
          width: 100,
          height: 100,
          mediaType: 'image',
          mimeType: 'image/jpeg',
          durationMs: null,
          fingerprint: 'pic-fp',
          mtimeMs: photoStat.mtimeMs,
          firstSeenAt: new Date().toISOString(),
          sortTimestamp: photoStat.mtimeMs,
          takenAt: photoStat.mtimeMs,
          takenAtSource: 'mtime',
          exifJson: '{}',
          thumbnailPath: 'album/pic.webp',
          previewPath: 'album/pic.webp'
        });
        const video = imageRepository.upsert({
          folderId: folder.id,
          filename: 'clip.mov',
          extension: '.mov',
          relativePath: 'album/clip.mov',
          absolutePath: videoPath,
          fileSize: videoStat.size,
          width: 100,
          height: 100,
          mediaType: 'video',
          mimeType: 'video/quicktime',
          durationMs: 1000,
          fingerprint: 'clip-fp',
          mtimeMs: videoStat.mtimeMs,
          firstSeenAt: new Date().toISOString(),
          sortTimestamp: videoStat.mtimeMs,
          takenAt: videoStat.mtimeMs,
          takenAtSource: 'mtime',
          exifJson: null,
          thumbnailPath: 'album/clip.webp',
          previewPath: 'album/clip.mp4',
          playbackStrategy: 'preview'
        });

        // GET /thumbnails/... and GET /previews/... return 503 DATABASE_UNAVAILABLE and write 0 files!
        const thumbRes = await requestTestApp(
          app,
          'GET',
          `/thumbnails/${photo.thumbnail_path}?v=${imageDerivativeVersion(photo, 'thumbnail')}`,
          host
        );
        expect(thumbRes.status).toBe(503);
        expect(thumbRes.body.code).toBe('DATABASE_UNAVAILABLE');

        const previewRes = await requestTestApp(
          app,
          'GET',
          `/previews/${photo.preview_path}?v=${imageDerivativeVersion(photo, 'preview')}`,
          host
        );
        expect(previewRes.status).toBe(503);
        expect(previewRes.body.code).toBe('DATABASE_UNAVAILABLE');

        // GET /api/reels/:id/remux returns 503 DATABASE_UNAVAILABLE and writes 0 remux files!
        const remuxApp = express();
        remuxApp.get('/api/reels/media/:id/remux', async (req, res) => {
          await serveReelMedia(req, res, Number(req.params.id), 'remux', 'media');
        });
        const remuxLoc = getReelRemuxLocation(video);
        const remuxRes = await requestTestApp(
          remuxApp,
          'GET',
          `/api/reels/media/${video.id}/remux?v=${remuxLoc.version}`
        );
        expect(remuxRes.status).toBe(503);
        expect(remuxRes.body.code).toBe('DATABASE_UNAVAILABLE');

        // Zero cache files created in thumbnailsDir or previewsDir!
        expect(await fs.readdir(thumbsDir)).toEqual([]);
        expect(await fs.readdir(previewsDir)).toEqual([]);

        // Mutating HTTP API blocked with 503 DATABASE_UNAVAILABLE
        const mutateRes = await requestTestApp(app, 'POST', '/api/admin/rescan', intent, {});
        expect(mutateRes.status).toBe(503);
        expect(mutateRes.body.code).toBe('DATABASE_UNAVAILABLE');

        // Bridge and Companion blocked with 503 DATABASE_UNAVAILABLE
        const bridgeRes = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', host);
        expect(bridgeRes.status).toBe(503);
        expect(bridgeRes.body.code).toBe('DATABASE_UNAVAILABLE');

        const companionRes = await requestTestApp(app, 'GET', '/api/companion/v1/connection', host);
        expect(companionRes.status).toBe(503);
        expect(companionRes.body.code).toBe('DATABASE_UNAVAILABLE');

        // Services fail closed on non-persistent DB
        expect(() => scannerService.handleStartup('startup')).toThrow(expect.objectContaining({ code: 'DATABASE_UNAVAILABLE' }));
        await expect(scannerService.scanAll('manual')).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
        await expect(derivativeMigrationService.cleanupStaleDerivatives()).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

        const ingest = new LocalIngestService(databaseManager.connection);
        await expect(ingest.recoverInterruptedJobs()).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
        await expect(ingest.scanInbox()).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

        const folderAdmission = new LocalFolderAdmissionService(databaseManager.connection, galleryRoot);
        await expect(folderAdmission.apply({})).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

        const admissionWeb = new LocalAdmissionWebService(databaseManager.connection, galleryRoot);
        await expect(admissionWeb.saveSettings(galleryRoot)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

        const reviewWeb = new LocalReviewWebService(databaseManager.connection, { galleryRoot, admission: folderAdmission, ingest });
        expect(() => reviewWeb.create({})).toThrow(expect.objectContaining({ code: 'DATABASE_UNAVAILABLE' }));

        const recovery = createApplicationRecoveryService(':memory:');
        expect(() => recovery.create('manual')).toThrow(expect.objectContaining({ code: 'DATABASE_UNAVAILABLE' }));

        await watcherService.start(); // returns early without throwing or starting watcher
      } finally {
        vi.doUnmock('../src/services/reel-video-format.js');
        databaseManager.close();
      }
    });

    it('reports exact HealthResponseV1 truth table across ready, missing_root, and blocked states', async () => {
      const root = await makeTempDir('cosgallery-health-truth-');
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SERVER_HOST', '127.0.0.1');
      vi.stubEnv('SERVER_PORT', '4141');
      vi.stubEnv('APP_ENV_FILE', path.join(root, 'missing.env'));
      vi.stubEnv('APP_RUN_CONFIG_FILE', path.join(root, 'missing.xml'));
      for (const [key, suffix] of Object.entries({
        DATA_ROOT: 'data',
        DB_DIR: 'data/db',
        GALLERY_ROOT: 'data/gallery',
        THUMBNAILS_DIR: 'data/thumbnails',
        PREVIEWS_DIR: 'data/previews',
        BACKUP_ROOT: 'backups'
      })) {
        const target = path.join(root, suffix);
        await fs.mkdir(target, { recursive: true });
        vi.stubEnv(key, target);
      }

      vi.resetModules();
      const { initializePersistentDatabase: initDb } = await import('../src/db/init-database.js');
      initDb();
      const { storageService } = await import('../src/services/storage-service.js');
      const { databaseManager } = await import('../src/db/database.js');
      const { createApp } = await import('../src/app.js');

      try {
        const app = createApp();
        const host = { host: 'localhost:4141' };

        // 1) ready (normal persistent DB + library available + valid auth)
        const ready = await requestTestApp(app, 'GET', '/api/health', host);
        expect(ready.status).toBe(200);
        expect(ready.body).toMatchObject({
          contractVersion: 1,
          ok: true,
          readiness: 'ready',
          authState: 'uninitialized',
          storage: {
            available: true,
            reason: null,
            usingInMemoryDatabase: false,
            persistenceMode: 'persistent',
            libraryIdentityState: 'uninitialized'
          },
          capabilities: {
            databaseWritable: true,
            libraryReadable: true,
            libraryMutationsAllowed: true,
            draining: false
          }
        });

        // 2) degraded: missing_root
        const stateSpy = vi.spyOn(storageService, 'getState').mockReturnValue({
          libraryAvailable: false,
          reason: 'C:\\secret\\gallery missing',
          usingInMemoryDatabase: false,
          databasePath: path.join(root, 'data', 'db', 'gallery.sqlite'),
          persistenceMode: 'persistent'
        });
        const missingRoot = await requestTestApp(app, 'GET', '/api/health', host);
        expect(missingRoot.status).toBe(200);
        expect(missingRoot.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'degraded',
          authState: 'uninitialized',
          storage: {
            available: false,
            reason: 'Configured library storage is unavailable.',
            usingInMemoryDatabase: false,
            persistenceMode: 'persistent',
            libraryIdentityState: 'missing_root'
          },
          capabilities: {
            databaseWritable: true,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        });
        expect(JSON.stringify(missingRoot.body)).not.toContain('secret');

        // 3) degraded: blocked DB
        stateSpy.mockReturnValue({
          libraryAvailable: true,
          reason: null,
          usingInMemoryDatabase: false,
          databasePath: path.join(root, 'data', 'db', 'gallery.sqlite'),
          persistenceMode: 'blocked',
          databaseErrorCode: 'DATABASE_FILE_MISSING'
        });
        const blocked = await requestTestApp(app, 'GET', '/api/health', host);
        expect(blocked.status).toBe(200);
        expect(blocked.body).toMatchObject({
          contractVersion: 1,
          ok: false,
          readiness: 'degraded',
          authState: 'corrupt',
          storage: {
            available: false,
            reason: 'Configured database is unavailable.',
            usingInMemoryDatabase: false,
            persistenceMode: 'blocked',
            libraryIdentityState: 'unverified'
          },
          capabilities: {
            databaseWritable: false,
            libraryReadable: false,
            libraryMutationsAllowed: false,
            draining: false
          }
        });
      } finally {
        vi.doUnmock('../src/services/reel-video-format.js');
        databaseManager.close();
      }
    });

    it('flips persistent writability to blocked on runtime DB faults and blocks file side effects (CG5-05)', async () => {
      const root = await makeTempDir('cosgallery-cg5-05-runtime-fault-');
      const galleryRoot = path.join(root, 'gallery');
      const dbDir = path.join(root, 'data', 'db');
      const dbPath = path.join(dbDir, 'gallery.sqlite');
      await fs.mkdir(path.join(galleryRoot, 'Alice', 'Work01'), { recursive: true });
      const originalFile = path.join(galleryRoot, 'Alice', 'Work01', '01.jpg');
      await fs.writeFile(originalFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      await fs.mkdir(path.join(root, 'data', 'thumbnails'), { recursive: true });
      await fs.mkdir(path.join(root, 'data', 'previews'), { recursive: true });
      initializePersistentDatabase({ databasePath: dbPath, dataRoot: path.join(root, 'data') });

      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('COS_GALLERY_MODE', 'true');
      vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
      vi.stubEnv('GALLERY_ROOT', galleryRoot);
      vi.stubEnv('DB_DIR', dbDir);
      vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'data', 'thumbnails'));
      vi.stubEnv('PREVIEWS_DIR', path.join(root, 'data', 'previews'));
      vi.stubEnv('BACKUP_ROOT', path.join(root, 'backups'));
      vi.resetModules();

      vi.doMock('../src/services/derivative-service.js', () => ({
        generateDerivatives: vi.fn(async (_src: string, relativePath: string) => ({
          width: 800,
          height: 600,
          takenAt: null,
          durationMs: null,
          mediaType: 'image' as const,
          playbackStrategy: 'preview' as const,
          isAnimated: false,
          thumbnailPath: `${relativePath}.thumb.webp`,
          previewPath: `${relativePath}.preview.webp`,
          generatedThumbnail: false,
          generatedPreview: false
        })),
        generateThumbnailDerivative: vi.fn(async () => ({
          width: 800,
          height: 600,
          takenAt: null,
          durationMs: null,
          mediaType: 'image' as const,
          playbackStrategy: 'preview' as const,
          isAnimated: false,
          thumbnailPath: 'thumb.webp',
          previewPath: 'preview.webp',
          generatedThumbnail: false,
          generatedPreview: false
        })),
        readMediaMetadata: vi.fn(async () => ({
          width: 800,
          height: 600,
          takenAt: null,
          durationMs: null,
          mediaType: 'image' as const,
          playbackStrategy: 'preview' as const,
          isAnimated: false
        }))
      }));

      const { databaseManager, withImmediateTransaction } = await import('../src/db/database.js');
      const { storageService } = await import('../src/services/storage-service.js');
      const { scannerService } = await import('../src/services/scanner-service.js');
      const { permanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
      const { postRepository } = await import('../src/db/repositories.js');
      const { apiRouter } = await import('../src/routes/api.js');

      try {
        // Initial healthy state: scan indexes the work and DB is persistent writable.
        const initialScan = await scannerService.scanAll('initial');
        expect(initialScan?.status).toBe('completed');
        const post = postRepository.findBySourcePath('Alice/Work01');
        expect(post).toBeTruthy();
        expect(storageService.isPersistentDatabaseWritable()).toBe(true);

        const app = express();
        app.use(express.json());
        app.use('/api', apiRouter);
        const host = { host: 'localhost:4141' };

        const healthy = await requestTestApp(app, 'GET', '/api/health', host);
        expect(healthy.body.readiness).toBe('ready');
        expect(healthy.body.capabilities.databaseWritable).toBe(true);

        // Fault 1: Fatal SQLite persistence error during an immediate transaction trips blocked mode immediately.
        const heldConnection = databaseManager.connection;
        const heldReadStmt = heldConnection.prepare('SELECT 1 AS ok');
        expect(() =>
          withImmediateTransaction(heldConnection, () => {
            throw Object.assign(new Error('attempt to write a readonly database'), {
              errcode: 8,
              errstr: 'SQLITE_READONLY'
            });
          })
        ).toThrow(/readonly database/i);

        expect(storageService.isPersistentDatabaseWritable()).toBe(false);
        // Cached databaseManager.connection AND pre-captured handles/statements must all refuse access when blocked.
        expect(() => databaseManager.connection).toThrow(/readonly database/i);
        expect(() => heldConnection.prepare('SELECT 1')).toThrow(/readonly database/i);
        expect(() => heldConnection.exec('SELECT 1')).toThrow(/readonly database/i);
        expect(() => heldReadStmt.get()).toThrow(/readonly database/i);
        const blockedHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(blockedHealth.body).toMatchObject({
          ok: false,
          readiness: 'degraded',
          storage: {
            available: false,
            persistenceMode: 'blocked',
            libraryIdentityState: 'unverified'
          },
          capabilities: {
            databaseWritable: false,
            libraryReadable: false,
            libraryMutationsAllowed: false
          }
        });

        // File side effects (permanent deletion & scan) must fail closed without touching original files or creating quarantine.
        await expect(permanentDeletionService.deletePost(post!.id)).rejects.toThrow(/Persistent database is unavailable|readonly database/i);
        expect(fsSync.existsSync(originalFile)).toBe(true);
        expect(fsSync.existsSync(path.join(galleryRoot, '.foldergram-delete-quarantine'))).toBe(false);
        await expect(scannerService.scanAll('manual')).rejects.toThrow(/Persistent database is unavailable|readonly database/i);

        // Fault 2: Non-transactional direct SQLite write hitting native SQLITE_READONLY (via PRAGMA query_only = ON)
        // must immediately trip blocked mode and reject cached connection & file side effects without transaction wrapper.
        storageService.markDatabaseReady();
        expect(storageService.isPersistentDatabaseWritable()).toBe(true);
        const directDb = databaseManager.connection;
        directDb.exec('PRAGMA query_only = ON');
        expect(() =>
          directDb
            .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('cg5_05_probe', '1')")
            .run()
        ).toThrow(/readonly database/i);
        expect(storageService.isPersistentDatabaseWritable()).toBe(false);
        expect(() => databaseManager.connection).toThrow(/readonly database/i);
        const nonTxBlockedHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(nonTxBlockedHealth.body).toMatchObject({
          ok: false,
          readiness: 'degraded',
          storage: { persistenceMode: 'blocked', libraryIdentityState: 'unverified' },
          capabilities: { databaseWritable: false, libraryMutationsAllowed: false }
        });
        await expect(permanentDeletionService.deletePost(post!.id)).rejects.toThrow(/Persistent database is unavailable|readonly database/i);
        expect(fsSync.existsSync(originalFile)).toBe(true);

        // Fault 3: Runtime on-disk DB identity drift (unlink/replace) is caught by storageService runtime probe
        // and subsequently blocks cached databaseManager.connection as well.
        storageService.markDatabaseReady();
        databaseManager.connection.exec('PRAGMA query_only = OFF');
        expect(storageService.isPersistentDatabaseWritable()).toBe(true);
        storageService.setOpenedDatabaseIdentity({
          path: dbPath,
          dev: 999_999n,
          ino: 999_999n
        });
        expect(storageService.isPersistentDatabaseWritable()).toBe(false);
        expect(() => databaseManager.connection).toThrow(/identity changed/i);
        const driftedHealth = await requestTestApp(app, 'GET', '/api/health', host);
        expect(driftedHealth.body.storage.persistenceMode).toBe('blocked');
        expect(driftedHealth.body.capabilities.databaseWritable).toBe(false);
        await expect(permanentDeletionService.deletePost(post!.id)).rejects.toThrow(/Persistent database is unavailable|identity changed/i);
        expect(fsSync.existsSync(originalFile)).toBe(true);
      } finally {
        vi.doUnmock('../src/services/derivative-service.js');
        databaseManager.close();
      }
    });
  });
});
