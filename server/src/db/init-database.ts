import type { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  assertNoSymlinkOrJunction,
  DatabaseOpenGuardError,
  inspectCosGalleryDatabase
} from './database-open-guard.js';
import {
  defaultMigrationsDirectory,
  runDbmateUp,
  validatePostsMigrationCompleteness
} from './migration.js';
import {
  canUseTestMigrationTemplate,
  copyTestMigrationTemplate
} from './test-migration-template.js';

const INIT_LOCK_DIR_NAME = '.gallery-init-lock';
const DEPLOYMENT_EVIDENCE_SIBLING_DIRS = [
  'thumbnails',
  'previews',
  'private',
  'scan-errors',
  'catalog'
] as const;

export interface InitializePersistentDatabaseOptions {
  databasePath?: string;
  dataRoot?: string;
  thumbnailsDir?: string;
  previewsDir?: string;
  scanErrorReportDir?: string;
  migrationsDirectory?: string;
  spawnSyncImpl?: typeof spawnSync;
  _beforePublishForTest?: (tempDbPath: string) => void;
}

export interface InitializePersistentDatabaseResult {
  databasePath: string;
  initialized: true;
  migrationsApplied: number;
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

function cleanupTempDatabaseArtifacts(tempDbPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      unlinkIfExists(`${tempDbPath}${suffix}`);
    } catch {
      // Best-effort cleanup of temp artifacts owned by this invocation.
    }
  }
}

function assertNoExistingDeploymentEvidence(directories: string[]): void {
  const seen = new Set<string>();

  for (const rawDir of directories) {
    const resolvedDir = path.resolve(rawDir);
    const key = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    if (!fs.existsSync(resolvedDir)) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolvedDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    if (!stat.isDirectory()) {
      continue;
    }

    const entries = fs.readdirSync(resolvedDir);
    const businessEntries = entries.filter((name) => name !== '.gitkeep');
    if (businessEntries.length > 0) {
      throw new DatabaseOpenGuardError(
        'EXISTING_DEPLOYMENT_DATA_PRESENT',
        `Refusing to initialize a brand-new database because existing deployment data was found in "${path.basename(resolvedDir)}/". ` +
          'Restore your original gallery.sqlite from backup instead of initializing an empty database over existing data.'
      );
    }
  }
}

/**
 * Explicit, non-overwriting atomic database initialization for brand-new installations.
 *
 * Guarantees:
 * 1. Refuses symlinks/junctions on dbDir, ancestors, or target path;
 * 2. Acquires an exclusive same-dir lock (.gallery-init-lock via atomic mkdirSync);
 * 3. Refuses if gallery.sqlite already exists (EVEN IF 0 BYTES);
 * 4. Refuses if sibling business directories under dataRoot already hold non-.gitkeep data;
 * 5. Migrates and validates (including PRAGMA foreign_key_check & PRAGMA integrity_check)
 *    into a same-dir temp file;
 * 6. Publishes atomically via fs.linkSync (fails with EEXIST, NEVER overwrites an existing target)
 *    followed by fs.unlinkSync(tempDbPath).
 */
export function initializePersistentDatabase(
  options: InitializePersistentDatabaseOptions = {}
): InitializePersistentDatabaseResult {
  const resolvedDbPath = path.resolve(options.databasePath ?? appConfig.databasePath);
  const dbDir = path.dirname(resolvedDbPath);
  const resolvedDataRoot = path.resolve(options.dataRoot ?? appConfig.dataRoot);

  assertNoSymlinkOrJunction(dbDir, 'Database directory');
  assertNoSymlinkOrJunction(resolvedDbPath, 'Database file');

  if (fs.existsSync(dbDir)) {
    const dirStat = fs.lstatSync(dbDir);
    if (dirStat.isSymbolicLink()) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNSAFE_SYMLINK',
        'Database directory cannot be a symlink or NTFS junction.'
      );
    }
    if (!dirStat.isDirectory()) {
      throw new DatabaseOpenGuardError(
        'DATABASE_DIR_NOT_DIRECTORY',
        'Configured database directory path is not a directory.'
      );
    }
  } else {
    fs.mkdirSync(dbDir, { recursive: true });
    assertNoSymlinkOrJunction(dbDir, 'Database directory');
  }

  const lockDir = path.join(dbDir, INIT_LOCK_DIR_NAME);
  let lockAcquired = false;
  try {
    fs.mkdirSync(lockDir);
    lockAcquired = true;
    try {
      fs.writeFileSync(
        path.join(lockDir, 'owner.json'),
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })
      );
    } catch {
      // Lock ownership is the directory itself; owner.json is diagnostic only.
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'EEXIST') {
      throw new DatabaseOpenGuardError(
        'DATABASE_INIT_IN_PROGRESS',
        'Database initialization lock (.gallery-init-lock) already exists. Wait for the active initialization to finish or inspect the directory before retrying.'
      );
    }
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Failed to acquire database initialization lock (${code ?? 'IO_ERROR'}).`
    );
  }

  let tempDbPath: string | null = null;
  try {
    // Refuse if target path already exists — EVEN IF 0 BYTES!
    let targetExists = false;
    try {
      fs.lstatSync(resolvedDbPath);
      targetExists = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT') {
        throw new DatabaseOpenGuardError(
          'DATABASE_UNACCESSIBLE',
          `Cannot inspect target database path (${code ?? 'IO_ERROR'}).`
        );
      }
    }
    if (targetExists) {
      throw new DatabaseOpenGuardError(
        'DATABASE_TARGET_EXISTS',
        'Target database file already exists (refusing to overwrite even a 0-byte file). ' +
          'If this is an existing deployment, verify DB_DIR or restore from backup.'
      );
    }

    const siblingDirectories = [
      ...DEPLOYMENT_EVIDENCE_SIBLING_DIRS.map((name) => path.join(resolvedDataRoot, name)),
      ...(options.thumbnailsDir ? [options.thumbnailsDir] : []),
      ...(options.previewsDir ? [options.previewsDir] : []),
      ...(options.scanErrorReportDir ? [options.scanErrorReportDir] : []),
      ...(!options.dataRoot
        ? [appConfig.thumbnailsDir, appConfig.previewsDir, appConfig.scanErrorReportDir]
        : [])
    ];
    assertNoExistingDeploymentEvidence(siblingDirectories);

    tempDbPath = path.join(dbDir, `gallery.sqlite.init-${process.pid}-${randomUUID()}.tmp`);
    const migrationsDirectory = options.migrationsDirectory ?? defaultMigrationsDirectory();
    const useTemplate = canUseTestMigrationTemplate({
      targetDatabasePath: resolvedDbPath,
      nodeEnv: appConfig.nodeEnv,
      migrationsDirectory,
      defaultMigrationsDirectory: defaultMigrationsDirectory(),
      hasCustomSpawnSync: options.spawnSyncImpl !== undefined
    });
    if (useTemplate) {
      copyTestMigrationTemplate(tempDbPath, {
        migrationsDirectory,
        exclusive: true,
        materialize: (templateTempPath, migrationsDir) => {
          runDbmateUp(templateTempPath, { migrationsDirectory: migrationsDir });
          const templateDb = new DatabaseSync(templateTempPath);
          try {
            validatePostsMigrationCompleteness(templateDb);
          } finally {
            templateDb.close();
          }
        }
      });
    } else {
      fs.closeSync(fs.openSync(tempDbPath, 'wx'));
      runDbmateUp(tempDbPath, {
        migrationsDirectory,
        spawnSyncImpl: options.spawnSyncImpl
      });
    }

    let migrationsApplied = 0;
    const database = new DatabaseSync(tempDbPath);
    try {
      validatePostsMigrationCompleteness(database);
      const countRow = database
        .prepare('SELECT COUNT(*) AS count FROM schema_migrations')
        .get() as { count: number };
      migrationsApplied = countRow.count;
      try {
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore if not in WAL mode.
      }
    } finally {
      database.close();
    }

    inspectCosGalleryDatabase(tempDbPath);

    // Clean any SQLite sidecars owned by our temp file before atomic publish.
    for (const suffix of ['-wal', '-shm', '-journal']) {
      unlinkIfExists(`${tempDbPath}${suffix}`);
    }

    options._beforePublishForTest?.(tempDbPath);

    // Non-overwriting atomic publish: linkSync atomically fails with EEXIST if target appeared concurrently.
    try {
      fs.linkSync(tempDbPath, resolvedDbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code === 'EEXIST') {
        throw new DatabaseOpenGuardError(
          'DATABASE_TARGET_EXISTS',
          'Target database file appeared concurrently during initialization; refusing to overwrite.'
        );
      }
      throw error;
    }

    // Target is now published; unlink our temporary link name only.
    const publishedTempPath = tempDbPath;
    tempDbPath = null;
    unlinkIfExists(publishedTempPath);

    return {
      databasePath: resolvedDbPath,
      initialized: true,
      migrationsApplied
    };
  } catch (error) {
    if (tempDbPath) {
      cleanupTempDatabaseArtifacts(tempDbPath);
    }
    throw error;
  } finally {
    if (lockAcquired) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // Ignore secondary cleanup error.
      }
    }
  }
}
