import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');
const serverDistDir = path.join(repoRoot, 'server', 'dist');

if (!fs.existsSync(path.join(serverDistDir, 'db', 'schema.js'))) {
  console.error('server/dist not found. Run "corepack pnpm --dir server build" first.');
  process.exit(1);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cosgallery-wal-eval-'));

// Ensure all dynamically imported server modules are strictly isolated in tempRoot.
process.env.NODE_ENV = 'test';
process.env.DATA_ROOT = path.join(tempRoot, 'data');
process.env.GALLERY_ROOT = path.join(tempRoot, 'gallery');
process.env.DB_DIR = path.join(tempRoot, 'db');
process.env.THUMBNAILS_DIR = path.join(tempRoot, 'thumbnails');
process.env.PREVIEWS_DIR = path.join(tempRoot, 'previews');
process.env.APP_ENV_FILE = path.join(tempRoot, 'absent.env');
process.env.APP_RUN_CONFIG_FILE = path.join(tempRoot, 'absent.run.xml');

const [{ schemaSql }, { generateRecoveryPoint }, openGuard, migrationMod] = await Promise.all([
  import(pathToFileURL(path.join(serverDistDir, 'db', 'schema.js')).href),
  import(pathToFileURL(path.join(serverDistDir, 'services', 'application-recovery-worker.js')).href),
  import(pathToFileURL(path.join(serverDistDir, 'db', 'database-open-guard.js')).href),
  import(pathToFileURL(path.join(serverDistDir, 'db', 'migration.js')).href)
]);

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0
  };
}

function fileSizeOrZero(targetPath) {
  try {
    return fs.statSync(targetPath).size;
  } catch {
    return 0;
  }
}

const readerWorkerSource = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

const control = new Int32Array(workerData.control);
const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000');

const selectPage = db.prepare(
  'SELECT p.id, p.source_path, i.filename, i.width, i.height ' +
  'FROM posts p ' +
  'JOIN post_items pi ON pi.post_id = p.id AND pi.position = 1 ' +
  'JOIN images i ON i.id = pi.image_id ' +
  'WHERE p.is_deleted = 0 AND p.is_trashed = 0 ' +
  'ORDER BY p.sort_timestamp DESC, p.id DESC LIMIT 50'
);
const selectCount = db.prepare('SELECT COUNT(*) AS count FROM posts WHERE is_deleted = 0');

const latencies = [];
let busyCount = 0;
let otherErrors = 0;

Atomics.store(control, 1, 1);
Atomics.notify(control, 1);

while (Atomics.load(control, 0) === 0) {
  const started = performance.now();
  try {
    selectPage.all();
    selectCount.get();
    latencies.push(performance.now() - started);
  } catch (error) {
    const msg = String(error && error.message || error);
    if (error && (error.errcode === 5 || error.errcode === 6) || /database is locked|busy/i.test(msg)) {
      busyCount += 1;
    } else {
      otherErrors += 1;
    }
  }
}

db.close();
parentPort.postMessage({ latencies, busyCount, otherErrors });
`;

const burstWriterWorkerSource = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

const control = new Int32Array(workerData.control);
const db = new DatabaseSync(workerData.dbPath);
db.exec('PRAGMA busy_timeout = 5000');
if (workerData.synchronous) {
  db.exec('PRAGMA synchronous = ' + workerData.synchronous);
}
const upsertSetting = db.prepare(
  'INSERT INTO app_settings(key, value) VALUES (?, ?) ' +
  'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);

const latencies = [];
let busyCount = 0;
let otherErrors = 0;
let seq = 0;

Atomics.store(control, 2, 1);
Atomics.notify(control, 2);

while (Atomics.load(control, 0) === 0) {
  Atomics.wait(control, 3, 0, workerData.intervalMs);
  if (Atomics.load(control, 0) !== 0) break;
  seq += 1;
  const started = performance.now();
  try {
    db.exec('BEGIN IMMEDIATE');
    upsertSetting.run('eval.burst.seq', String(seq));
    upsertSetting.run('eval.burst.ts', new Date().toISOString());
    db.exec('COMMIT');
    latencies.push(performance.now() - started);
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    const msg = String(error && error.message || error);
    if (error && (error.errcode === 5 || error.errcode === 6) || /database is locked|busy/i.test(msg)) {
      busyCount += 1;
    } else {
      otherErrors += 1;
    }
  }
}

db.close();
parentPort.postMessage({ latencies, busyCount, otherErrors });
`;

async function runBenchmarkMode(modeConfig) {
  const modeDir = path.join(tempRoot, `bench-${modeConfig.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
  fs.mkdirSync(modeDir, { recursive: true });
  const dbPath = path.join(modeDir, 'bench.sqlite');

  const db = new DatabaseSync(dbPath);
  db.exec(schemaSql);
  db.exec(`PRAGMA journal_mode = ${modeConfig.journalMode}`);
  db.exec(`PRAGMA synchronous = ${modeConfig.synchronous}`);
  db.exec('PRAGMA busy_timeout = 5000');

  const activeJournalMode = db.prepare('PRAGMA journal_mode').get().journal_mode;
  const activeSynchronous = db.prepare('PRAGMA synchronous').get().synchronous;

  // Seed 10 folders upfront.
  db.exec('BEGIN IMMEDIATE');
  const insertFolder = db.prepare(
    "INSERT INTO folders (slug, name, folder_path, role) VALUES (?, ?, ?, 'normal')"
  );
  const folderIds = [];
  for (let f = 1; f <= 10; f += 1) {
    const res = insertFolder.run(`folder-${f}`, `Synthetic Folder ${f}`, `synthetic/folder-${f}`);
    folderIds.push(Number(res.lastInsertRowid));
  }
  db.exec('COMMIT');

  const controlBuf = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
  const control = new Int32Array(controlBuf);

  const readerWorker = new Worker(readerWorkerSource, {
    eval: true,
    workerData: { dbPath, control: controlBuf }
  });
  const burstWriterWorker = new Worker(burstWriterWorkerSource, {
    eval: true,
    workerData: {
      dbPath,
      control: controlBuf,
      synchronous: modeConfig.synchronous,
      intervalMs: 12
    }
  });

  const readerDone = new Promise((resolve, reject) => {
    readerWorker.once('message', resolve);
    readerWorker.once('error', reject);
  });
  const burstDone = new Promise((resolve, reject) => {
    burstWriterWorker.once('message', resolve);
    burstWriterWorker.once('error', reject);
  });

  // Wait until both background workers are active.
  while (Atomics.load(control, 1) === 0) Atomics.wait(control, 1, 0, 50);
  while (Atomics.load(control, 2) === 0) Atomics.wait(control, 2, 0, 50);

  const insertImage = db.prepare(`
    INSERT INTO images (
      folder_id, asset_key, filename, extension, relative_path, absolute_path,
      file_size, width, height, display_orientation, media_type, mime_type,
      duration_ms, is_animated, checksum_or_fingerprint, mtime_ms, first_seen_at,
      sort_timestamp, taken_at, taken_at_source, exif_json, thumbnail_path,
      preview_path, playback_strategy, is_deleted, is_trashed, updated_at
    ) VALUES (
      ?, ?, ?, '.jpg', ?, ?,
      102400, 1200, 1600, 1, 'image', 'image/jpeg',
      NULL, 0, ?, ?, ?,
      ?, ?, 'mtime', '{}', ?,
      ?, 'preview', 0, 0, ?
    )
    ON CONFLICT(relative_path) DO UPDATE SET
      file_size = excluded.file_size,
      mtime_ms = excluded.mtime_ms,
      updated_at = excluded.updated_at
  `);
  const selectImageId = db.prepare('SELECT id FROM images WHERE relative_path = ?');
  const insertPost = db.prepare(`
    INSERT INTO posts (
      id, folder_id, place_id, source_path, post_type, caption,
      sort_timestamp, taken_at, taken_at_source, is_deleted, is_trashed, updated_at
    ) VALUES (?, ?, NULL, ?, 'single', NULL, ?, ?, 'mtime', 0, 0, ?)
    ON CONFLICT(source_path) DO UPDATE SET
      sort_timestamp = excluded.sort_timestamp,
      updated_at = excluded.updated_at
  `);
  const insertPostItem = db.prepare(
    'INSERT OR REPLACE INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)'
  );
  const upsertScanState = db.prepare(`
    INSERT INTO folder_scan_state (folder_path, signature, file_count, max_mtime_ms, total_size, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder_path) DO UPDATE SET
      signature = excluded.signature,
      file_count = excluded.file_count,
      max_mtime_ms = excluded.max_mtime_ms,
      total_size = excluded.total_size,
      updated_at = excluded.updated_at
  `);

  const totalItems = 1000;
  const batchSize = modeConfig.batchSize;
  let mainWriterBusyCount = 0;
  let walPeakBytes = 0;
  const batchLatencies = [];

  const startedAt = performance.now();
  const totalBatches = Math.ceil(totalItems / batchSize);

  for (let b = 0; b < totalBatches; b += 1) {
    const startIdx = b * batchSize;
    const endIdx = Math.min(totalItems, startIdx + batchSize);
    const folderIdx = b % folderIds.length;
    const folderId = folderIds[folderIdx];
    const nowIso = new Date().toISOString();

    const batchStart = performance.now();
    try {
      db.exec('BEGIN IMMEDIATE');
      for (let i = startIdx; i < endIdx; i += 1) {
        const rel = `synthetic/folder-${folderIdx + 1}/img-${String(i + 1).padStart(4, '0')}.jpg`;
        const ts = 1700000000000 + i * 1000;
        insertImage.run(
          folderId,
          `asset-${i + 1}`,
          `img-${String(i + 1).padStart(4, '0')}.jpg`,
          rel,
          `/synthetic/${rel}`,
          `fp-${i + 1}`,
          ts,
          nowIso,
          ts,
          ts,
          `thumb-${i + 1}.webp`,
          `preview-${i + 1}.webp`,
          nowIso
        );
        const row = selectImageId.get(rel);
        insertPost.run(row.id, folderId, rel, ts, ts, nowIso);
        insertPostItem.run(row.id, row.id);
      }
      upsertScanState.run(
        `synthetic/folder-${folderIdx + 1}`,
        `sig-batch-${b}`,
        endIdx - startIdx,
        1700000000000 + endIdx * 1000,
        (endIdx - startIdx) * 102400,
        nowIso
      );
      db.exec('COMMIT');
      batchLatencies.push(performance.now() - batchStart);
    } catch (error) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      if (/database is locked|busy/i.test(String(error && error.message || error))) {
        mainWriterBusyCount += 1;
      } else {
        throw error;
      }
    }

    const walBytes = fileSizeOrZero(`${dbPath}-wal`);
    if (walBytes > walPeakBytes) walPeakBytes = walBytes;
  }

  const totalWriteElapsedMs = performance.now() - startedAt;

  // Signal background workers to stop and collect metrics.
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 3);
  const [readerStats, burstStats] = await Promise.all([readerDone, burstDone]);
  await Promise.all([readerWorker.terminate(), burstWriterWorker.terminate()]);

  const finalWalBytesBeforeClose = fileSizeOrZero(`${dbPath}-wal`);
  db.close();
  const finalWalBytesAfterClose = fileSizeOrZero(`${dbPath}-wal`);

  return {
    label: modeConfig.label,
    requested: {
      journalMode: modeConfig.journalMode,
      synchronous: modeConfig.synchronous,
      batchSize
    },
    observed: {
      journalMode: activeJournalMode,
      synchronous: activeSynchronous
    },
    itemsWritten: totalItems,
    totalBatches,
    totalWriteElapsedMs: Number(totalWriteElapsedMs.toFixed(2)),
    writesPerSec: Number(((totalItems / totalWriteElapsedMs) * 1000).toFixed(1)),
    mainWriterBatchMs: summarizeLatencies(batchLatencies),
    mainWriterBusyCount,
    concurrentReader: {
      ...summarizeLatencies(readerStats.latencies),
      busyCount: readerStats.busyCount,
      otherErrors: readerStats.otherErrors
    },
    concurrentBurstWriter: {
      ...summarizeLatencies(burstStats.latencies),
      busyCount: burstStats.busyCount,
      otherErrors: burstStats.otherErrors
    },
    walPeakBytes,
    finalWalBytesBeforeClose,
    finalWalBytesAfterClose
  };
}

async function runRecoveryAndGuardAssessment() {
  const compatDir = path.join(tempRoot, 'wal-compat');
  const liveDbDir = path.join(compatDir, 'live-db');
  const backupRoot = path.join(compatDir, 'backups');
  const forbiddenRoot = path.join(compatDir, 'forbidden-gallery');
  fs.mkdirSync(liveDbDir, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(forbiddenRoot, { recursive: true });

  const liveDbPath = path.join(liveDbDir, 'gallery.sqlite');
  migrationMod.runStartupMigrations({ databasePath: liveDbPath });

  // Open a live writer in WAL mode with autocheckpoint disabled so writes remain strictly in -wal.
  const writer = new DatabaseSync(liveDbPath);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.exec('PRAGMA synchronous = NORMAL');
  writer.exec('PRAGMA wal_autocheckpoint = 0');
  writer.exec('PRAGMA busy_timeout = 5000');

  const liveJournalMode = writer.prepare('PRAGMA journal_mode').get().journal_mode;

  // Insert 50 images/posts + sentinel row WITHOUT checkpointing.
  const nowIso = new Date().toISOString();
  writer.exec('BEGIN IMMEDIATE');
  const folderId = Number(
    writer
      .prepare("INSERT INTO folders (slug, name, folder_path, role) VALUES ('wal-folder', 'WAL Folder', 'wal-folder', 'normal')")
      .run().lastInsertRowid
  );
  const insertImg = writer.prepare(`
    INSERT INTO images (
      folder_id, asset_key, filename, extension, relative_path, absolute_path,
      file_size, width, height, display_orientation, media_type, mime_type,
      duration_ms, is_animated, checksum_or_fingerprint, mtime_ms, first_seen_at,
      sort_timestamp, taken_at, taken_at_source, exif_json, thumbnail_path,
      preview_path, playback_strategy, is_deleted, is_trashed, updated_at
    ) VALUES (
      ?, ?, ?, '.jpg', ?, ?,
      2048, 800, 600, 1, 'image', 'image/jpeg',
      NULL, 0, ?, ?, ?,
      ?, ?, 'mtime', '{}', ?,
      ?, 'preview', 0, 0, ?
    )
  `);
  const insertPost = writer.prepare(`
    INSERT INTO posts (id, folder_id, source_path, post_type, sort_timestamp, taken_at, taken_at_source, is_deleted, is_trashed, updated_at)
    VALUES (?, ?, ?, 'single', ?, ?, 'mtime', 0, 0, ?)
  `);
  const insertPostItem = writer.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)');

  for (let i = 1; i <= 50; i += 1) {
    const rel = `wal-folder/wal-${String(i).padStart(3, '0')}.jpg`;
    const ts = 1710000000000 + i * 1000;
    const imgId = Number(
      insertImg.run(
        folderId,
        `wal-asset-${i}`,
        `wal-${String(i).padStart(3, '0')}.jpg`,
        rel,
        `/synthetic/${rel}`,
        `wal-fp-${i}`,
        ts,
        nowIso,
        ts,
        ts,
        `wal-thumb-${i}.webp`,
        `wal-preview-${i}.webp`,
        nowIso
      ).lastInsertRowid
    );
    insertPost.run(imgId, folderId, rel, ts, ts, nowIso);
    insertPostItem.run(imgId, imgId);
  }
  writer
    .prepare("INSERT INTO app_settings(key, value) VALUES ('wal.sentinel', 'uncheckpointed-wal-v1')")
    .run();
  writer.exec('COMMIT');

  const walBytesBeforeBackup = fileSizeOrZero(`${liveDbPath}-wal`);
  const shmBytesBeforeBackup = fileSizeOrZero(`${liveDbPath}-shm`);

  // 1. Run real generateRecoveryPoint() while uncheckpointed writes live in -wal.
  const recoveryPoint = await generateRecoveryPoint(
    {
      sourceDbPath: liveDbPath,
      backupRoot,
      forbiddenRoots: [forbiddenRoot],
      configFiles: [],
      instanceId: 'wal-eval-isolated',
      codeVersion: 'eval-synthetic'
    },
    'manual'
  );

  const pointDir = path.join(backupRoot, recoveryPoint.id);
  const pointDirFiles = fs.readdirSync(pointDir).sort();
  const backupDbPath = path.join(pointDir, 'gallery.sqlite');

  // Inspect generated recovery point DB without modifying it.
  const backupInspectDb = new DatabaseSync(backupDbPath, { readOnly: true });
  const backupJournalMode = backupInspectDb.prepare('PRAGMA journal_mode').get().journal_mode;
  const backupPostCount = backupInspectDb.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  const backupSentinel = backupInspectDb
    .prepare("SELECT value FROM app_settings WHERE key = 'wal.sentinel'")
    .get()?.value ?? null;
  backupInspectDb.close();

  // Check if opening backup readOnly left any -wal/-shm sidecars inside pointDir.
  const pointDirFilesAfterReadOnlyOpen = fs.readdirSync(pointDir).sort();

  // 2. Test clean-directory restore from recovery point.
  const cleanRestoreDir = path.join(compatDir, 'restore-clean');
  fs.mkdirSync(cleanRestoreDir, { recursive: true });
  const cleanRestoreDbPath = path.join(cleanRestoreDir, 'gallery.sqlite');
  fs.copyFileSync(backupDbPath, cleanRestoreDbPath);
  const cleanDb = new DatabaseSync(cleanRestoreDbPath);
  const cleanRestoreResult = {
    journalMode: cleanDb.prepare('PRAGMA journal_mode').get().journal_mode,
    integrity: cleanDb.prepare('PRAGMA integrity_check').all(),
    foreignKeyErrors: cleanDb.prepare('PRAGMA foreign_key_check').all().length,
    postCount: cleanDb.prepare('SELECT COUNT(*) AS count FROM posts').get().count,
    sentinel: cleanDb.prepare("SELECT value FROM app_settings WHERE key = 'wal.sentinel'").get()?.value ?? null
  };
  cleanDb.close();

  // 3. Test offline restore hazard: copy recovery point gallery.sqlite over a directory containing stale -wal/-shm
  //    from a later divergent WAL session (simulating naive file-copy restore without deleting sidecars).
  const hazardDir = path.join(compatDir, 'restore-hazard');
  fs.mkdirSync(hazardDir, { recursive: true });
  const hazardDbPath = path.join(hazardDir, 'gallery.sqlite');
  // Seed divergent target DB from backup, then append divergent uncheckpointed WAL frames.
  fs.copyFileSync(backupDbPath, hazardDbPath);
  const divergent = new DatabaseSync(hazardDbPath);
  divergent.exec('PRAGMA journal_mode = WAL');
  divergent.exec('PRAGMA wal_autocheckpoint = 0');
  divergent.exec('BEGIN IMMEDIATE');
  divergent.prepare("UPDATE app_settings SET value = 'divergent-later-wal-v2' WHERE key = 'wal.sentinel'").run();
  divergent.prepare('DELETE FROM post_items; DELETE FROM posts;').run();
  divergent.exec('COMMIT');
  // Snapshot stale -wal and -shm bytes BEFORE closing (simulating crash or active stale sidecars).
  const staleWalBytes = fs.readFileSync(`${hazardDbPath}-wal`);
  const staleShmBytes = fs.existsSync(`${hazardDbPath}-shm`) ? fs.readFileSync(`${hazardDbPath}-shm`) : null;
  divergent.close();

  // Overwrite gallery.sqlite with the earlier clean recovery point, leaving stale -wal/-shm in place!
  fs.copyFileSync(backupDbPath, hazardDbPath);
  fs.writeFileSync(`${hazardDbPath}-wal`, staleWalBytes);
  if (staleShmBytes) fs.writeFileSync(`${hazardDbPath}-shm`, staleShmBytes);

  let hazardOutcome;
  try {
    const hazardDb = new DatabaseSync(hazardDbPath);
    try {
      const sentinel = hazardDb.prepare("SELECT value FROM app_settings WHERE key = 'wal.sentinel'").get()?.value ?? null;
      const postCount = hazardDb.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
      const integrity = hazardDb.prepare('PRAGMA integrity_check').all();
      hazardOutcome = {
        opened: true,
        staleWalReplayedOrCorrupted: sentinel !== 'uncheckpointed-wal-v1' || postCount !== 50,
        observedSentinel: sentinel,
        observedPostCount: postCount,
        integrity
      };
    } finally {
      hazardDb.close();
    }
  } catch (error) {
    hazardOutcome = {
      opened: false,
      staleWalReplayedOrCorrupted: true,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  // 4. Test openGuardedDatabase, inspectCosGalleryDatabase, and runStartupMigrations stamp handoff under active WAL.
  const inspectUnderWal = openGuard.inspectCosGalleryDatabase(liveDbPath);
  const guardedReadDb = openGuard.openGuardedDatabase(liveDbPath, { mode: 'read', nodeEnv: 'test' });
  const guardedReadCount = guardedReadDb.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  guardedReadDb.close();

  const guardedWriteDb = openGuard.openGuardedDatabase(liveDbPath, { mode: 'write', nodeEnv: 'test' });
  const guardedWriteCount = guardedWriteDb.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  guardedWriteDb.close();

  // Test startup validation stamp handoff while -wal is non-empty!
  const origPrepare = DatabaseSync.prototype.prepare;
  let integrityCallsWhileWalNonEmpty = 0;
  let integrityCallsAfterCleanClose = 0;

  migrationMod.runStartupMigrations({
    databasePath: liveDbPath,
    writeValidationStamp: true
  });
  const walSizeDuringStampCheck = fileSizeOrZero(`${liveDbPath}-wal`);

  DatabaseSync.prototype.prepare = function wrappedPrepare(sql, ...rest) {
    if (sql === 'PRAGMA integrity_check') integrityCallsWhileWalNonEmpty += 1;
    return origPrepare.call(this, sql, ...rest);
  };
  try {
    migrationMod.armRecentValidationStampHandoff();
    migrationMod.runStartupMigrations({
      databasePath: liveDbPath,
      allowRecentValidationStamp: true
    });
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
  }

  // 5. Close the last writer cleanly and verify auto-checkpoint + stamp reuse after clean close.
  writer.close();
  const walExistsAfterCleanClose = fs.existsSync(`${liveDbPath}-wal`);
  const shmExistsAfterCleanClose = fs.existsSync(`${liveDbPath}-shm`);
  const walBytesAfterCleanClose = fileSizeOrZero(`${liveDbPath}-wal`);

  // Verify sentinel survived in main gallery.sqlite after clean close auto-checkpoint.
  const reopenedAfterClose = new DatabaseSync(liveDbPath, { readOnly: true });
  const sentinelAfterCleanClose = reopenedAfterClose
    .prepare("SELECT value FROM app_settings WHERE key = 'wal.sentinel'")
    .get()?.value ?? null;
  const postCountAfterCleanClose = reopenedAfterClose.prepare('SELECT COUNT(*) AS count FROM posts').get().count;
  reopenedAfterClose.close();

  // Stamp handoff AFTER clean close (no non-empty -wal sidecar).
  migrationMod.runStartupMigrations({
    databasePath: liveDbPath,
    writeValidationStamp: true
  });
  DatabaseSync.prototype.prepare = function wrappedPrepareAfterClose(sql, ...rest) {
    if (sql === 'PRAGMA integrity_check') integrityCallsAfterCleanClose += 1;
    return origPrepare.call(this, sql, ...rest);
  };
  try {
    migrationMod.armRecentValidationStampHandoff();
    migrationMod.runStartupMigrations({
      databasePath: liveDbPath,
      allowRecentValidationStamp: true
    });
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
  }

  return {
    liveJournalMode,
    walBytesBeforeBackup,
    shmBytesBeforeBackup,
    recoveryPoint: {
      id: recoveryPoint.id,
      status: recoveryPoint.status,
      validation: recoveryPoint.validation,
      timings: recoveryPoint.timings,
      pointDirFiles,
      pointDirFilesAfterReadOnlyOpen,
      hasWalOrShmSidecarInPoint: pointDirFiles.some((name) => name.endsWith('-wal') || name.endsWith('-shm')),
      backupJournalMode,
      backupPostCount,
      backupSentinel,
      capturedAllUncheckpointedWalRows: backupPostCount === 50 && backupSentinel === 'uncheckpointed-wal-v1'
    },
    cleanRestoreResult,
    offlineStaleWalRestoreHazard: hazardOutcome,
    guardsAndStartup: {
      inspectUnderWalKind: inspectUnderWal.kind,
      guardedReadCount,
      guardedWriteCount,
      walSizeDuringStampCheck,
      integrityCallsWhileWalNonEmpty,
      stampCorrectlyRejectedWhenWalNonEmpty: walSizeDuringStampCheck > 0 && integrityCallsWhileWalNonEmpty === 1,
      walExistsAfterCleanClose,
      shmExistsAfterCleanClose,
      walBytesAfterCleanClose,
      sentinelAfterCleanClose,
      postCountAfterCleanClose,
      integrityCallsAfterCleanClose,
      stampReusedAfterCleanClose: !walExistsAfterCleanClose && integrityCallsAfterCleanClose === 0
    }
  };
}

try {
  const modes = [
    { label: 'DELETE/FULL (batched-100)', journalMode: 'DELETE', synchronous: 'FULL', batchSize: 100 },
    { label: 'WAL/FULL (batched-100)', journalMode: 'WAL', synchronous: 'FULL', batchSize: 100 },
    { label: 'WAL/NORMAL (batched-100)', journalMode: 'WAL', synchronous: 'NORMAL', batchSize: 100 },
    { label: 'DELETE/FULL (per-item-1)', journalMode: 'DELETE', synchronous: 'FULL', batchSize: 1 },
    { label: 'WAL/NORMAL (per-item-1)', journalMode: 'WAL', synchronous: 'NORMAL', batchSize: 1 }
  ];

  const benchmarks = [];
  for (const mode of modes) {
    benchmarks.push(await runBenchmarkMode(mode));
  }

  const compatibility = await runRecoveryAndGuardAssessment();

  const report = {
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version
    },
    benchmarks,
    compatibility
  };

  console.log(JSON.stringify(report, null, 2));
} finally {
  const resolved = path.resolve(tempRoot);
  if (
    path.dirname(resolved) === path.resolve(os.tmpdir())
    && path.basename(resolved).startsWith('cosgallery-wal-eval-')
  ) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
