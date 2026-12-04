import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout } from 'node:timers/promises';
import { openGuardedDatabase } from '../db/database-open-guard.js';
import { applySqliteRuntimePragmas } from '../db/sqlite-pragmas.js';
import { ResourceCatalogReadModel } from './resource-catalog-read-model.js';

// Never imports application database initialization, migrations, scanners or media services.
const databasePath = String(workerData.databasePath);
const db = openGuardedDatabase(databasePath, { mode: 'write' });
applySqliteRuntimePragmas(db, { databasePath, mode: 'worker' });
const model = new ResourceCatalogReadModel(db);
let stopping = false;
parentPort?.on('message', message => { if (message === 'stop') stopping = true; });
try {
  while (!stopping) {
    const pending = model.pending(1);
    if (!pending.length) { await setTimeout(1000); continue; }
    try {
      const started = performance.now();
      const published = model.rebuildCreator(pending[0]!);
      parentPort?.postMessage({ type: 'published', creatorId: pending[0], published,
        durationMs: Math.round(performance.now() - started) });
    } catch {
      // No paths, raw SQL, media names or credentials in background diagnostics.
      parentPort?.postMessage({ type: 'failure', creatorId: pending[0] });
    }
    await setTimeout(25);
  }
} finally { db.close(); parentPort?.close(); }
