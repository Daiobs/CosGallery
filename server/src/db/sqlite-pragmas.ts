import type { DatabaseSync } from 'node:sqlite';

export type SqlitePragmaMode = 'runtime' | 'validation' | 'worker';

export interface SqliteRuntimePragmaOptions {
  databasePath: string;
  mode?: SqlitePragmaMode;
  nodeEnv?: string;
}

/**
 * Applies read/write runtime PRAGMAs that keep SQLite's page cache, temp B-trees,
 * and memory-mapped I/O appropriately sized for multi-GiB libraries without
 * altering journal durability, schema, or backup/recovery-point compatibility.
 *
 * WAL evaluation note (Track 1 #3): journal_mode remains DELETE (default) because
 * application-recovery-worker.ts opens the live DB with `{ readOnly: true }`, single-file
 * recovery copies rely on self-contained `.sqlite` files without `-wal`/`-shm` sidecars,
 * and existing writer-contention contracts enforce DELETE mode. On 64-bit runtimes,
 * mmap_size is raised to 4 GiB (clamped by SQLite to SQLITE_MAX_MMAP_SIZE) so libraries
 * exceeding 1 GiB stay memory-mapped across Vol 2 scale-out.
 */
export function applySqliteRuntimePragmas(
  db: DatabaseSync,
  options: SqliteRuntimePragmaOptions
): void {
  db.exec('PRAGMA busy_timeout = 5000');
  if (options.databasePath === ':memory:') {
    return;
  }

  db.exec('PRAGMA temp_store = MEMORY');

  const isTest = (options.nodeEnv ?? process.env.NODE_ENV) === 'test';
  const mode = options.mode ?? 'runtime';
  if (isTest) {
    // Keep test runs lean across hundreds of short-lived isolated temp databases.
    db.exec('PRAGMA cache_size = -16384');
    return;
  }

  const cacheSizeKib = mode === 'validation' ? -262144 : mode === 'worker' ? -32768 : -131072;
  const is64Bit = process.arch === 'x64' || process.arch === 'arm64';
  const mmapSizeBytes =
    mode === 'worker'
      ? 268_435_456
      : is64Bit
        ? 4_294_967_296
        : 1_073_741_824;

  db.exec(`PRAGMA cache_size = ${cacheSizeKib}`);
  try {
    db.exec(`PRAGMA mmap_size = ${mmapSizeBytes}`);
  } catch {
    // Ignore if the platform or SQLite build does not support mmap_size.
  }
}
