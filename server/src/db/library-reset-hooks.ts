import type { DatabaseSync } from 'node:sqlite';

const libraryIndexResetHooks = new Set<(database: DatabaseSync) => void>();

export function registerLibraryIndexResetHook(hook: (database: DatabaseSync) => void): void {
  libraryIndexResetHooks.add(hook);
}

export function notifyLibraryIndexReset(database: DatabaseSync): void {
  for (const hook of libraryIndexResetHooks) {
    hook(database);
  }
}
