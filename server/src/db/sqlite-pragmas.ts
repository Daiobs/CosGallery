import type { DatabaseSync } from 'node:sqlite';

export type SqlitePragmaMode = 'runtime' | 'validation' | 'worker';

export interface SqliteRuntimePragmaOptions {
  databasePath: string;
  mode?: SqlitePragmaMode;
  nodeEnv?: string;
}

/**
 * Applies read/write runtime PRAGMAs that keep SQLite's page cache, temp B-trees,
 * and memory-mapped I/O appropriately sized for multi-hundred-MB libraries without
 * altering journal durability, schema, or backup/recovery-point compatibility.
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
  const mmapSizeBytes = mode === 'worker' ? 268_435_456 : 1_073_741_824;

  db.exec(`PRAGMA cache_size = ${cacheSizeKib}`);
  try {
    db.exec(`PRAGMA mmap_size = ${mmapSizeBytes}`);
  } catch {
    // Ignore if the platform or SQLite build does not support mmap_size.
  }
}
