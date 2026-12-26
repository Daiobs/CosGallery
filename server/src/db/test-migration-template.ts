import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { isIsolatedTestDatabaseAllowed } from './database-open-guard.js';

// dbmate reads the working directory's .env independently of Node's APP_ENV_FILE.
// Pin the table as well: an inherited shell setting takes precedence over dotenv.
export const TEST_DBMATE_FLAGS = ['--env-file', os.devNull, '--migrations-table', 'schema_migrations'] as const;

export const TEST_MIGRATION_TEMPLATE_ENV = 'COSGALLERY_TEST_MIGRATION_TEMPLATE';
export const TEST_MIGRATION_TEMPLATE_PATH_ENV = 'COSGALLERY_TEST_MIGRATION_TEMPLATE_PATH';

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

let cachedMigrationsSignature: { dir: string; hash: string } | null = null;
const processOwnedTemplates = new Set<() => void>();
let exitCleanupRegistered = false;

function unlinkIfExists(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

function registerProcessExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const release of processOwnedTemplates) {
      try {
        release();
      } catch {
        // Best-effort cleanup of temp template file on process exit.
      }
    }
    processOwnedTemplates.clear();
  });
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function computeMigrationsDirectorySignature(migrationsDirectory: string): string {
  const resolved = path.resolve(migrationsDirectory);
  if (cachedMigrationsSignature && cachedMigrationsSignature.dir === resolved) {
    return cachedMigrationsSignature.hash;
  }

  const sqlFiles = fs
    .readdirSync(resolved)
    .filter((name) => name.endsWith('.sql'))
    .sort((left, right) => left.localeCompare(right));

  const hash = createHash('sha256');
  for (const filename of sqlFiles) {
    hash.update(filename);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(resolved, filename)));
    hash.update('\0');
  }
  const digest = hash.digest('hex').slice(0, 16);
  cachedMigrationsSignature = { dir: resolved, hash: digest };
  return digest;
}

export function canUseTestMigrationTemplate(options: {
  targetDatabasePath: string;
  nodeEnv: string;
  migrationsDirectory: string;
  defaultMigrationsDirectory: string;
  hasCustomSpawnSync: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options.env ?? process.env;
  if (env.VITEST !== 'true') {
    return false;
  }
  if (options.nodeEnv !== 'test') {
    return false;
  }
  if (env[TEST_MIGRATION_TEMPLATE_ENV] === '0') {
    return false;
  }
  if (options.hasCustomSpawnSync) {
    return false;
  }
  if (
    normalizePathForCompare(options.migrationsDirectory) !==
    normalizePathForCompare(options.defaultMigrationsDirectory)
  ) {
    return false;
  }
  return isIsolatedTestDatabaseAllowed(options.targetDatabasePath, {
    nodeEnv: options.nodeEnv
  });
}

function isUsableTemplateFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
  } catch {
    return false;
  }
}

export function ensureTestMigrationTemplate(options: {
  migrationsDirectory: string;
  materialize: (tempDbPath: string, migrationsDirectory: string) => void;
  scopePid?: number;
  env?: NodeJS.ProcessEnv;
}): { templatePath: string; release?: () => void } {
  const env = options.env ?? process.env;
  const hash16 = computeMigrationsDirectorySignature(options.migrationsDirectory);

  const prewarmedPath = env[TEST_MIGRATION_TEMPLATE_PATH_ENV];
  if (
    prewarmedPath &&
    path.basename(prewarmedPath).includes(`-${hash16}.sqlite`) &&
    isUsableTemplateFile(prewarmedPath)
  ) {
    return { templatePath: prewarmedPath };
  }

  const pid = options.scopePid ?? process.pid;
  const templatePath = path.join(
    os.tmpdir(),
    `cosgallery-vitest-migrated-${pid}-${hash16}.sqlite`
  );
  if (isUsableTemplateFile(templatePath)) {
    return { templatePath };
  }

  const tempPath = path.join(
    os.tmpdir(),
    `cosgallery-vitest-migrated-${pid}-${hash16}-${randomUUID()}.tmp`
  );
  let published = false;
  try {
    fs.closeSync(fs.openSync(tempPath, 'wx'));
    options.materialize(tempPath, options.migrationsDirectory);

    const db = new DatabaseSync(tempPath);
    try {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore if database is not in WAL mode.
      }
    } finally {
      db.close();
    }

    for (const suffix of SIDECAR_SUFFIXES) {
      unlinkIfExists(`${tempPath}${suffix}`);
    }

    // Only the publisher owns the file. Capture its identity before exposing the shared name.
    const original = fs.lstatSync(tempPath, { bigint: true });
    try {
      fs.linkSync(tempPath, templatePath);
      published = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'EEXIST' || !isUsableTemplateFile(templatePath)) {
        throw error;
      }
    }
    unlinkIfExists(tempPath);

    if (!published) return { templatePath };

    const release = () => {
      const current = fs.lstatSync(templatePath, { bigint: true, throwIfNoEntry: false });
      if (current?.isFile() && current.dev === original.dev && current.ino === original.ino &&
          current.size === original.size && current.mtimeNs === original.mtimeNs) {
        unlinkIfExists(templatePath);
      }
    };
    if (options.scopePid === undefined) {
      processOwnedTemplates.add(release);
      registerProcessExitCleanup();
    }
    return { templatePath, release };
  } catch (error) {
    for (const suffix of SIDECAR_SUFFIXES) {
      try {
        unlinkIfExists(`${tempPath}${suffix}`);
      } catch {
        // Ignore cleanup failure on error path.
      }
    }
    try {
      unlinkIfExists(tempPath);
    } catch {
      // Ignore cleanup failure on error path.
    }
    throw error;
  }
}

export function copyTestMigrationTemplate(
  targetPath: string,
  options: {
    migrationsDirectory: string;
    materialize: (tempDbPath: string, migrationsDirectory: string) => void;
    exclusive?: boolean;
    env?: NodeJS.ProcessEnv;
  }
): void {
  const { templatePath } = ensureTestMigrationTemplate({
    migrationsDirectory: options.migrationsDirectory,
    materialize: options.materialize,
    env: options.env
  });
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(
    templatePath,
    targetPath,
    options.exclusive ? fs.constants.COPYFILE_EXCL : 0
  );
}
