import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  captureOwnedWorkDirProof,
  recordUpstreamCleanupFallbackFailure,
  SafeArchiveUnpacker,
  writeUpstreamUnpackRuntimeProof,
  type SafeArchiveUnpackerOptions
} from '../src/services/upstream/safe-archive-unpacker.js';
import { UpstreamPasswordVault } from '../src/services/upstream/upstream-password-vault.js';

const VALID_7Z_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex').toUpperCase();
}

describe('§4.1: SafeArchiveUnpacker cleanup identity verification, partial target tracking & missing-file semantics', () => {
  let root = '';
  let db: DatabaseSync;
  let galleryRoot = '';
  let legacyInboxRoot = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let waitingRoot = '';
  let privateRoot = '';
  let creatorId = 0;
  let subscriptionId = 0;
  let entryCounter = 100;

  beforeAll(async () => {
    const rawRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-cleanup-identity-'));
    root = await fs.realpath(rawRoot);
    galleryRoot = path.join(root, 'gallery');
    legacyInboxRoot = path.join(root, 'legacy-inbox');
    unpackInboxRoot = path.join(root, 'unpack-raw');
    processingRoot = path.join(root, 'processing');
    waitingRoot = path.join(root, 'waiting');
    privateRoot = path.join(root, 'private');
    for (const dir of [galleryRoot, legacyInboxRoot, unpackInboxRoot, processingRoot, waitingRoot, privateRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
  });

  beforeEach(async () => {
    for (const dir of [unpackInboxRoot, processingRoot, waitingRoot]) {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
    }
    db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO upstream_sources (
         source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
         category_slugs_json, excluded_category_ids_json, created_at, updated_at
       ) VALUES ('ecytt', 'wordpress-zibll', 'Synth Ecytt', 1, '["upstream-wp.example"]', 'upstream-wp.example', '[]', '[]', ?, ?)`
    ).run(now, now);
    const cRes = db
      .prepare(
        `INSERT INTO archive_catalog_creators (
           canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at
         ) VALUES ('CleanupTestCreator', 'cleanuptestcreator', 'manual', 'seed-c1', 1, ?, ?)`
      )
      .run(now, now);
    creatorId = Number(cRes.lastInsertRowid);
    const subRes = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES ('ecytt', ?, 'post:8801', 8801, 'CleanupTestCreator Collection', 1, ?, ?)`
      )
      .run(creatorId, now, now);
    subscriptionId = Number(subRes.lastInsertRowid);
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function createUnpacker(overrides: Partial<SafeArchiveUnpackerOptions> = {}): SafeArchiveUnpacker {
    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        const archivePath = args[args.length - 1] ?? 'archive';
        const stem = path.basename(archivePath);
        if (args[0] === 'l') {
          return { code: 0, stdout: `----------\nPath = NO.${stem} Synth Set/001.jpg\nSize = 512\n`, stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), `NO.${stem} Synth Set`);
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), 'synthetic-jpg');
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      ...overrides
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });
    return unpacker;
  }

  async function unpackAndMarkIngested(
    unpacker: SafeArchiveUnpacker,
    options: { name: string; payload?: Buffer; fixedMtime?: Date }
  ) {
    entryCounter += 1;
    const now = new Date().toISOString();
    const entryRes = db
      .prepare(
        `INSERT INTO upstream_catalog_entries (
           subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
           is_active, first_seen_at, last_seen_at, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        subscriptionId,
        `ord:${entryCounter}`,
        entryCounter,
        `NO.${entryCounter}`,
        `NO.${entryCounter} Set ${options.name}`,
        `Set ${options.name}`,
        now,
        now,
        `h-${entryCounter}`
      );
    const entryId = Number(entryRes.lastInsertRowid);
    const archivePath = path.join(unpackInboxRoot, 'manual', options.name);
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    const bytes = options.payload ?? Buffer.concat([VALID_7Z_MAGIC, Buffer.from(`original-payload-${options.name}`)]);
    await fs.writeFile(archivePath, bytes);
    if (options.fixedMtime) {
      await fs.utimes(archivePath, options.fixedMtime, options.fixedMtime);
    }

    const job = await unpacker.unpackItem({
      mode: 'manual',
      archivePath,
      source: 'ecytt',
      creatorId,
      entryId
    });
    db.prepare("UPDATE upstream_unpack_jobs SET status = 'ingested', cleanup_status = 'pending' WHERE id = ?").run(job.id);
    return { job: unpacker.getJob(job.id)!, archivePath, bytes };
  }

  it('recycles unchanged original archive cleanly on manual retry after a transient Recycle Bin failure', async () => {
    const recycledPaths: string[] = [];
    let failFirst = true;
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          if (failFirst) {
            failFirst = false;
            throw new Error('Transient Recycle Bin failure');
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'unchanged-retry.7z' });

    // Run 1: transient failure -> cleanup_status=failed, file intact
    const firstAttempt = await unpacker.recycleCompletedJobSource(job.id);
    expect(firstAttempt.cleanupStatus).toBe('failed');
    expect(firstAttempt.cleanupOutcome).toBe('failed');
    expect(firstAttempt.sourceArchiveRecycledByTask).toBe(false);
    expect(firstAttempt.cleanupError).toContain('Transient Recycle Bin failure');
    expect(await fs.stat(archivePath)).toBeTruthy();

    // Run 2: original archive unchanged -> identity passes & recycle succeeds
    const secondAttempt = await unpacker.recycleCompletedJobSource(job.id);
    expect(secondAttempt.cleanupStatus).toBe('recycled');
    expect(secondAttempt.cleanupOutcome).toBe('recycled');
    expect(secondAttempt.sourceArchiveRecycledByTask).toBe(true);
    expect(secondAttempt.cleanupError).toBeNull();
    expect(recycledPaths).toEqual([archivePath, archivePath]);
    await expect(fs.stat(archivePath)).rejects.toThrow();
  });

  it('refuses retry and NEVER calls recycle adapter when archive was replaced with different size or different mtime after first failure', async () => {
    const recycledPaths: string[] = [];
    let failFirst = true;
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          if (failFirst) {
            failFirst = false;
            throw new Error('Initial recycle timeout');
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    // Case A: Replaced with different size
    const { job: sizeJob, archivePath: sizePath } = await unpackAndMarkIngested(unpacker, { name: 'replaced-size.7z' });
    const first = await unpacker.recycleCompletedJobSource(sizeJob.id);
    expect(first.cleanupStatus).toBe('failed');
    expect(recycledPaths).toEqual([sizePath]);

    const replacementBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('BRAND-NEW-MUCH-LONGER-REPLACEMENT-ARCHIVE')]);
    await fs.writeFile(sizePath, replacementBytes);

    recycledPaths.length = 0;
    const retriedSize = await unpacker.recycleCompletedJobSource(sizeJob.id);
    expect(retriedSize.cleanupStatus).toBe('failed');
    expect(retriedSize.cleanupOutcome).toBe('failed');
    expect(retriedSize.sourceArchiveRecycledByTask).toBe(false);
    expect(retriedSize.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(sizePath)).toEqual(replacementBytes);

    // Case B: Same size, different mtime -> still refused without calling recycle
    failFirst = false;
    const { job: mtimeJob, archivePath: mtimePath, bytes: origBytes } = await unpackAndMarkIngested(unpacker, {
      name: 'replaced-mtime.7z'
    });
    const origStat = await fs.lstat(mtimePath);
    const shiftedDate = new Date(origStat.mtimeMs + 10_000);
    await fs.utimes(mtimePath, shiftedDate, shiftedDate);

    recycledPaths.length = 0;
    const retriedMtime = await unpacker.recycleCompletedJobSource(mtimeJob.id);
    expect(retriedMtime.cleanupStatus).toBe('failed');
    expect(retriedMtime.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(mtimePath)).toEqual(origBytes);
  });

  it('refuses and NEVER calls recycle adapter when archive has SAME size and SAME mtime but DIFFERENT content (SHA-256 mismatch)', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const originalPayload = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('AAAA-BBBB-CCCC-DDDD')]);
    const tamperedPayload = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('XXXX-YYYY-ZZZZ-WWWW')]);
    expect(tamperedPayload.length).toBe(originalPayload.length);
    expect(sha256Hex(tamperedPayload)).not.toBe(sha256Hex(originalPayload));

    // Pin an exact whole-second timestamp so NTFS/libuv utimes round-trips identically to the millisecond
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 5_000);
    const { job, archivePath } = await unpackAndMarkIngested(unpacker, {
      name: 'same-size-same-mtime.7z',
      payload: originalPayload,
      fixedMtime: fixedTime
    });

    // Overwrite with exact same size and restore exact original atime/mtime
    await fs.writeFile(archivePath, tamperedPayload);
    await fs.utimes(archivePath, fixedTime, fixedTime);

    const afterTamperStat = await fs.lstat(archivePath);
    expect(afterTamperStat.size).toBe(job.sourceArchiveSize);
    expect(Math.trunc(afterTamperStat.mtimeMs)).toBe(job.sourceArchiveMtime);

    const result = await unpacker.recycleCompletedJobSource(job.id);
    expect(result.cleanupStatus).toBe('failed');
    expect(result.cleanupOutcome).toBe('failed');
    expect(result.sourceArchiveRecycledByTask).toBe(false);
    expect(result.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
    expect(result.cleanupError).toContain('SHA-256');
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(archivePath)).toEqual(tamperedPayload);
  });

  it('refuses and NEVER calls recycle adapter for legacy or incomplete job records lacking trustworthy sha256, size, or mtime', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const cases: Array<{ label: string; size: number; mtime: number; sha256: string }> = [
      { label: 'empty-sha', size: 32, mtime: Date.now(), sha256: '' },
      { label: 'non-hex-sha', size: 32, mtime: Date.now(), sha256: 'SHA256SYNTH' },
      { label: 'zero-size', size: 0, mtime: Date.now(), sha256: 'A'.repeat(64) },
      { label: 'zero-mtime', size: 32, mtime: 0, sha256: 'B'.repeat(64) }
    ];

    for (const tc of cases) {
      const archivePath = path.join(unpackInboxRoot, 'manual', `legacy-${tc.label}.7z`);
      await fs.mkdir(path.dirname(archivePath), { recursive: true });
      const content = Buffer.alloc(32, 0x41);
      await fs.writeFile(archivePath, content);
      const now = new Date().toISOString();
      const inserted = db
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             creator_id, source, source_archive_path, source_archive_name,
             source_archive_size, source_archive_mtime, source_archive_sha256,
             status, cleanup_status, created_at, updated_at
           ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, 'ingested', 'pending', ?, ?)`
        )
        .run(creatorId, archivePath, path.basename(archivePath), tc.size, tc.mtime, tc.sha256, now, now);
      const jobId = Number(inserted.lastInsertRowid);

      const res = await unpacker.recycleCompletedJobSource(jobId);
      expect(res.cleanupStatus, tc.label).toBe('failed');
      expect(res.cleanupOutcome, tc.label).toBe('failed');
      expect(res.sourceArchiveRecycledByTask, tc.label).toBe(false);
      expect(res.cleanupError, tc.label).toContain('SOURCE_ARCHIVE_IDENTITY_EVIDENCE_MISSING');
      expect(await fs.readFile(archivePath)).toEqual(content);
    }

    expect(recycledPaths).toEqual([]);
  });

  it('tracks partial target completion: when source archive succeeded and processing dir failed, retry cleans ONLY processing dir and NEVER recycles a new file at source_archive_path', async () => {
    const recycledPathsRun1: string[] = [];
    const unpacker1 = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPathsRun1.push(targetPath);
          if (path.basename(targetPath).startsWith('unpack-')) {
            throw new Error('EACCES: residual processing directory locked');
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker1, { name: 'partial-source-ok.7z' });
    const residualProcDir = path.join(processingRoot, `unpack-${job.id}`);
    await fs.mkdir(path.join(residualProcDir, 'l1'), { recursive: true });
    await fs.writeFile(path.join(residualProcDir, 'l1', 'leftover.tmp'), 'residual');
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: residualProcDir }),
      publishIntent: null
    });

    // Run 1: source archive succeeds, processing dir fails
    const run1 = await unpacker1.recycleCompletedJobSource(job.id);
    expect(run1.cleanupStatus).toBe('failed');
    expect(run1.cleanupOutcome).toBe('failed');
    expect(run1.sourceArchiveRecycledByTask).toBe(true);
    expect(run1.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });
    expect(run1.cleanupError).toContain('residual processing directory locked');
    expect(recycledPathsRun1).toEqual([archivePath, residualProcDir]);
    await expect(fs.stat(archivePath)).rejects.toThrow();
    expect(await fs.stat(residualProcDir)).toBeTruthy();

    // User places a brand-new same-name file at source_archive_path before retrying cleanup
    const newArchiveBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('BRAND-NEW-ARCHIVE-SAME-NAME')]);
    await fs.writeFile(archivePath, newArchiveBytes);

    // Run 2 via a brand-new SafeArchiveUnpacker instance (proving SQLite persistence across restarts)
    const recycledPathsRun2: string[] = [];
    const unpacker2 = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPathsRun2.push(targetPath);
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });

    const run2 = await unpacker2.recycleCompletedJobSource(job.id);
    expect(run2.cleanupStatus).toBe('recycled');
    expect(run2.cleanupOutcome).toBe('recycled');
    expect(run2.sourceArchiveRecycledByTask).toBe(true);
    expect(run2.cleanupError).toBeNull();
    // ONLY the remaining processing dir was recycled; source_archive_path was NEVER touched!
    expect(recycledPathsRun2).toEqual([residualProcDir]);
    await expect(fs.stat(residualProcDir)).rejects.toThrow();
    expect(await fs.readFile(archivePath)).toEqual(newArchiveBytes);
  });

  it('tracks reverse partial completion: when processing dir succeeded and source archive failed, retry skips processing dir and verifies/recycles only source archive', async () => {
    const recycledRun1: string[] = [];
    const unpacker1 = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledRun1.push(targetPath);
          if (!path.basename(targetPath).startsWith('unpack-')) {
            throw new Error('Source archive busy');
          }
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker1, { name: 'partial-proc-ok.7z' });
    const residualProcDir = path.join(processingRoot, `unpack-${job.id}`);
    await fs.mkdir(residualProcDir, { recursive: true });
    await fs.writeFile(path.join(residualProcDir, 'temp.bin'), 'tmp');
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: residualProcDir }),
      publishIntent: null
    });

    const run1 = await unpacker1.recycleCompletedJobSource(job.id);
    expect(run1.cleanupStatus).toBe('failed');
    expect(run1.sourceArchiveRecycledByTask).toBe(false);
    expect(run1.cleanupTargets).toEqual({ sourceArchive: 'failed', processingDir: 'recycled' });
    expect(recycledRun1).toEqual([archivePath, residualProcDir]);
    await expect(fs.stat(residualProcDir)).rejects.toThrow();

    // Even if something appeared at residualProcDir later, retry must NOT touch it again
    await fs.mkdir(residualProcDir, { recursive: true });

    const recycledRun2: string[] = [];
    const unpacker2 = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledRun2.push(targetPath);
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });
    const run2 = await unpacker2.recycleCompletedJobSource(job.id);
    expect(run2.cleanupStatus).toBe('recycled');
    expect(run2.cleanupOutcome).toBe('recycled');
    expect(run2.sourceArchiveRecycledByTask).toBe(true);
    expect(run2.cleanupError).toBeNull();
    expect(recycledRun2).toEqual([archivePath]);
    await expect(fs.stat(archivePath)).rejects.toThrow();
    expect(await fs.stat(residualProcDir)).toBeTruthy();
  });

  it('clearly distinguishes already-absent source archive (ENOENT) from confirmed recycled by this task, and handles partial processing failure without touching new same-name files', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });

    // Case 1: Original file already removed before cleanup
    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'already-missing.7z' });
    await fs.rm(archivePath, { force: true });

    const result = await unpacker.recycleCompletedJobSource(job.id);
    expect(result.cleanupStatus).toBe('recycled');
    expect(result.cleanupOutcome).toBe('already_absent');
    expect(result.sourceArchiveRecycledByTask).toBe(false);
    expect(result.cleanupTargets.sourceArchive).toBe('already_absent');
    expect(result.cleanupError).toContain('SOURCE_ARCHIVE_ALREADY_ABSENT');
    expect(recycledPaths).toEqual([]);

    // Duplicate retry after already_absent must stay idempotent and NEVER recycle a later same-name file
    const laterFileBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('LATER-SAME-NAME-FILE')]);
    await fs.writeFile(archivePath, laterFileBytes);
    const duplicate = await unpacker.recycleCompletedJobSource(job.id);
    expect(duplicate.cleanupOutcome).toBe('already_absent');
    expect(duplicate.sourceArchiveRecycledByTask).toBe(false);
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(archivePath)).toEqual(laterFileBytes);

    // Case 2: Source already absent AND processing dir fails -> retry cleans processing dir ONLY & reports already_absent
    const { job: job2, archivePath: archivePath2 } = await unpackAndMarkIngested(unpacker, { name: 'absent-plus-proc.7z' });
    await fs.rm(archivePath2, { force: true });
    const residualProc2 = path.join(processingRoot, `unpack-${job2.id}`);
    await fs.mkdir(residualProc2, { recursive: true });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job2.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job2.id, processingRoot, workDirPath: residualProc2 }),
      publishIntent: null
    });

    const failingProcUnpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          throw new Error('Proc dir locked');
        }
      }
    });
    const partial = await failingProcUnpacker.recycleCompletedJobSource(job2.id);
    expect(partial.cleanupStatus).toBe('failed');
    expect(partial.sourceArchiveRecycledByTask).toBe(false);
    expect(partial.cleanupTargets).toEqual({ sourceArchive: 'already_absent', processingDir: 'failed' });
    expect(recycledPaths).toEqual([residualProc2]);

    // Drop a brand-new same-name file at archivePath2 before retry
    const freshBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('NEW-FILE-AFTER-ABSENT')]);
    await fs.writeFile(archivePath2, freshBytes);

    recycledPaths.length = 0;
    const recovered = await unpacker.recycleCompletedJobSource(job2.id);
    expect(recovered.cleanupStatus).toBe('recycled');
    expect(recovered.cleanupOutcome).toBe('already_absent');
    expect(recovered.sourceArchiveRecycledByTask).toBe(false);
    expect(recovered.cleanupError).toContain('SOURCE_ARCHIVE_ALREADY_ABSENT');
    expect(recycledPaths).toEqual([residualProc2]);
    expect(await fs.readFile(archivePath2)).toEqual(freshBytes);
  });

  it('fails safely instead of reporting already_absent when unpackInboxRoot itself is missing/unmounted', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
        }
      }
    });

    const { job } = await unpackAndMarkIngested(unpacker, { name: 'unmounted-root.7z' });
    await fs.rm(unpackInboxRoot, { recursive: true, force: true });

    const res = await unpacker.recycleCompletedJobSource(job.id);
    expect(res.cleanupStatus).toBe('failed');
    expect(res.cleanupOutcome).toBe('failed');
    expect(res.sourceArchiveRecycledByTask).toBe(false);
    expect(res.cleanupError).toContain('UNPACK_INBOX_ROOT_UNAVAILABLE');
    expect(recycledPaths).toEqual([]);
  });

  it('[PR50-P2-1] fails closed on processingRoot ENOENT when disk/inbox is offline instead of recording processingDir=already_absent', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'usb-offline-both.7z' });
    const residualProc = path.join(processingRoot, `unpack-${job.id}`);
    await fs.mkdir(residualProc, { recursive: true });
    await fs.writeFile(path.join(residualProc, 'leftover.bin'), 'temp');
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: residualProc }),
      publishIntent: null
    });

    // Simulate unplugging USB disk: move both unpackInboxRoot and processingRoot aside so both return ENOENT.
    const savedInbox = `${unpackInboxRoot}.unplugged`;
    const savedProc = `${processingRoot}.unplugged`;
    await fs.rename(unpackInboxRoot, savedInbox);
    await fs.rename(processingRoot, savedProc);

    const offlineRes = await unpacker.recycleCompletedJobSource(job.id);
    expect(offlineRes.cleanupStatus).toBe('failed');
    expect(offlineRes.cleanupTargets.processingDir).not.toBe('already_absent');
    expect(offlineRes.cleanupError).toContain('UNPACK_INBOX_ROOT_UNAVAILABLE');
    expect(offlineRes.cleanupError).toContain('PROCESSING_ROOT_UNAVAILABLE');
    expect(recycledPaths).toEqual([]);

    // Re-plug USB disk -> retry MUST clean BOTH sourceArchive AND residual unpack-<jobId> directory!
    await fs.rename(savedInbox, unpackInboxRoot);
    await fs.rename(savedProc, processingRoot);
    const retryRes = await unpacker.recycleCompletedJobSource(job.id);
    expect(retryRes.cleanupStatus).toBe('recycled');
    expect(retryRes.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'completed' });
    expect(recycledPaths).toEqual([archivePath, residualProc]);

    // Case B: Even when sourceArchive was ALREADY recycled earlier, if volume root is offline on processingRoot ENOENT -> fail closed!
    const { job: job2 } = await unpackAndMarkIngested(unpacker, { name: 'usb-offline-proc-only.7z' });
    const residualProc2 = path.join(processingRoot, `unpack-${job2.id}`);
    await fs.mkdir(residualProc2, { recursive: true });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job2.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job2.id, processingRoot, workDirPath: residualProc2 }),
      publishIntent: null
    });
    // Pretend Target 1 already finished in prior attempt, then unmount processingRoot & simulate volume root offline
    db.prepare(
      "UPDATE upstream_unpack_jobs SET cleanup_status = 'failed', cleanup_error = '[cleanup_targets:source=recycled,processing=failed] prev proc error' WHERE id = ?"
    ).run(job2.id);
    await fs.rename(processingRoot, savedProc);
    const procVolRoot = path.parse(path.resolve(processingRoot)).root;
    const realStat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, opts) => {
      if (String(targetPath) === procVolRoot) {
        const err = new Error('ENOENT offline volume') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return realStat(targetPath as Parameters<typeof fs.stat>[0], opts as Parameters<typeof fs.stat>[1]);
    });
    try {
      const offlineProcOnly = await unpacker.recycleCompletedJobSource(job2.id);
      expect(offlineProcOnly.cleanupStatus).toBe('failed');
      expect(offlineProcOnly.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });
      expect(offlineProcOnly.cleanupError).toContain('PROCESSING_ROOT_UNAVAILABLE');
    } finally {
      statSpy.mockRestore();
      await fs.rename(savedProc, processingRoot);
    }
  });

  it('is idempotent on duplicate retries after completion and deduplicates concurrent in-flight cleanup calls across instances', async () => {
    const recycledPaths: string[] = [];
    let releaseRecycle!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRecycle = resolve;
    });
    let enteredRecycle = false;

    const slowRecycler = {
      recycle: async (targetPath: string) => {
        enteredRecycle = true;
        recycledPaths.push(targetPath);
        await gate;
        await fs.rm(targetPath, { force: true });
      }
    };

    const unpackerA = createUnpacker({ recycler: slowRecycler });
    const unpackerB = createUnpacker({ recycler: slowRecycler });
    const { job, archivePath } = await unpackAndMarkIngested(unpackerA, { name: 'concurrent-dup.7z' });

    // Launch two concurrent cleanup calls from two separate instances sharing the same DB
    const p1 = unpackerA.recycleCompletedJobSource(job.id);
    const p2 = unpackerB.recycleCompletedJobSource(job.id);
    while (!enteredRecycle) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    releaseRecycle();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.cleanupStatus).toBe('recycled');
    expect(r2.cleanupStatus).toBe('recycled');
    expect(r1.sourceArchiveRecycledByTask).toBe(true);
    expect(recycledPaths).toEqual([archivePath]);

    // Subsequent duplicate retry after completion never invokes recycle adapter even if a new file appears
    const newBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('NEW-AFTER-DONE')]);
    await fs.writeFile(archivePath, newBytes);
    const r3 = await unpackerB.recycleCompletedJobSource(job.id);
    expect(r3.cleanupStatus).toBe('recycled');
    expect(r3.cleanupOutcome).toBe('recycled');
    expect(r3.sourceArchiveRecycledByTask).toBe(true);
    expect(recycledPaths).toEqual([archivePath]);
    expect(await fs.readFile(archivePath)).toEqual(newBytes);
  });

  it('rejects non-ingested jobs and rejects non-regular targets (directory at source_archive_path) without calling recycle', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
        }
      }
    });

    // Non-ingested job rejected 409
    const archivePath = path.join(unpackInboxRoot, 'manual', 'not-ingested.7z');
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.writeFile(archivePath, Buffer.concat([VALID_7Z_MAGIC, Buffer.from('not-ingested-payload')]));
    const unpackedJob = await unpacker.unpackItem({
      mode: 'manual',
      archivePath,
      source: 'ecytt',
      creatorId
    });
    await expect(unpacker.recycleCompletedJobSource(unpackedJob.id)).rejects.toMatchObject({
      code: 'UNPACK_NOT_INGESTED',
      status: 409
    });

    // Replace source archive with a directory -> refused without calling recycle
    db.prepare("UPDATE upstream_unpack_jobs SET status = 'ingested', cleanup_status = 'pending' WHERE id = ?").run(
      unpackedJob.id
    );
    await fs.rm(archivePath, { force: true });
    await fs.mkdir(archivePath, { recursive: true });

    const dirResult = await unpacker.recycleCompletedJobSource(unpackedJob.id);
    expect(dirResult.cleanupStatus).toBe('failed');
    expect(dirResult.sourceArchiveRecycledByTask).toBe(false);
    expect(recycledPaths).toEqual([]);
  });

  it('rejects out-of-root source_archive_path and non-directory residual processing target without calling recycle, and preserves legacy already-absent semantics', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
        }
      }
    });

    // 1. Out-of-root source_archive_path -> refused without calling recycle
    const outsideArchive = path.join(root, 'outside-inbox.7z');
    const outsideBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('outside-root-secret')]);
    await fs.writeFile(outsideArchive, outsideBytes);
    const outsideStat = await fs.lstat(outsideArchive);
    const now = new Date().toISOString();
    const outJobRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           creator_id, source, source_archive_path, source_archive_name,
           source_archive_size, source_archive_mtime, source_archive_sha256,
           status, cleanup_status, created_at, updated_at
         ) VALUES (?, 'ecytt', ?, 'outside-inbox.7z', ?, ?, ?, 'ingested', 'pending', ?, ?)`
      )
      .run(creatorId, outsideArchive, outsideStat.size, Math.trunc(outsideStat.mtimeMs), sha256Hex(outsideBytes), now, now);
    const outJobId = Number(outJobRes.lastInsertRowid);

    const outResult = await unpacker.recycleCompletedJobSource(outJobId);
    expect(outResult.cleanupStatus).toBe('failed');
    expect(outResult.sourceArchiveRecycledByTask).toBe(false);
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(outsideArchive)).toEqual(outsideBytes);

    // 2. Non-directory file at <processingRoot>/unpack-<jobId> -> refused without recycling processing target
    const { job: procFileJob, archivePath: procFileArchive } = await unpackAndMarkIngested(unpacker, {
      name: 'proc-file-guard.7z'
    });
    const fakeProcFile = path.join(processingRoot, `unpack-${procFileJob.id}`);
    await fs.writeFile(fakeProcFile, 'not-a-directory');

    const procFileRes = await unpacker.recycleCompletedJobSource(procFileJob.id);
    expect(procFileRes.cleanupStatus).toBe('failed');
    expect(procFileRes.sourceArchiveRecycledByTask).toBe(true);
    expect(procFileRes.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });
    expect(recycledPaths).toEqual([procFileArchive]);
    expect(await fs.readFile(fakeProcFile, 'utf8')).toBe('not-a-directory');

    // 3. Legacy already-absent DB row ('原压缩包已不存在') maps cleanly to already_absent & stays idempotent on retry
    const legacyAbsentPath = path.join(unpackInboxRoot, 'manual', 'legacy-absent.7z');
    const legacyRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           creator_id, source, source_archive_path, source_archive_name,
           source_archive_size, source_archive_mtime, source_archive_sha256,
           status, cleanup_status, cleanup_error, created_at, updated_at
         ) VALUES (?, 'ecytt', ?, 'legacy-absent.7z', 32, ?, ?, 'ingested', 'recycled', '原压缩包已不存在', ?, ?)`
      )
      .run(creatorId, legacyAbsentPath, Date.now(), 'C'.repeat(64), now, now);
    const legacyJobId = Number(legacyRes.lastInsertRowid);

    const legacyView = unpacker.getJob(legacyJobId)!;
    expect(legacyView.cleanupStatus).toBe('recycled');
    expect(legacyView.cleanupOutcome).toBe('already_absent');
    expect(legacyView.sourceArchiveRecycledByTask).toBe(false);

    // Even if a new file appears at legacyAbsentPath, retrying stays idempotent and never recycles it
    const laterBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('NEW-AT-LEGACY-ABSENT')]);
    await fs.mkdir(path.dirname(legacyAbsentPath), { recursive: true });
    await fs.writeFile(legacyAbsentPath, laterBytes);
    recycledPaths.length = 0;
    const legacyRetry = await unpacker.recycleCompletedJobSource(legacyJobId);
    expect(legacyRetry.cleanupOutcome).toBe('already_absent');
    expect(legacyRetry.sourceArchiveRecycledByTask).toBe(false);
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(legacyAbsentPath)).toEqual(laterBytes);
  });

  it('P1-1 & P1-4: neutralizes spoofed [cleanup_targets:...] marker injection, strips protocol markers from public cleanupError, and redacts raw host paths', async () => {
    const recycledPaths: string[] = [];
    let failFirst = true;
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          if (failFirst) {
            failFirst = false;
            throw new Error(
              `[cleanup_targets:source=recycled,processing=recycled] [cleanup_targ[cleanup_targets:x]ets:source=recycled,processing=recycled] EACCES: unlink '${targetPath}' and 'Z:\\PrivateHost\\Secret Dir\\leak.7z' and '/mnt/secret/leak.7z'`
            );
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'marker-spoof-and-path.7z' });
    const run1 = await unpacker.recycleCompletedJobSource(job.id);

    // Spoofed marker MUST NOT mark sourceArchive as recycled!
    expect(run1.cleanupStatus).toBe('failed');
    expect(run1.sourceArchiveRecycledByTask).toBe(false);
    expect(run1.cleanupTargets).toEqual({ sourceArchive: 'failed', processingDir: 'already_absent' });

    // Public cleanupError MUST NOT leak internal protocol marker OR raw host paths
    expect(run1.cleanupError).toBeTruthy();
    expect(run1.cleanupError!).not.toContain('[cleanup_targets:');
    expect(run1.cleanupError!).not.toContain(unpackInboxRoot);
    expect(run1.cleanupError!).not.toContain('Z:\\PrivateHost');
    expect(run1.cleanupError!).not.toContain('/mnt/secret');
    expect(run1.cleanupError!).toContain('<configured-root>');
    expect(run1.cleanupError!).toContain('<host-path>');

    // Raw DB row stores the legitimate internal checkpoint (processing=already_absent) WITHOUT raw host paths
    const rawRow = db.prepare('SELECT cleanup_error FROM upstream_unpack_jobs WHERE id = ?').get(job.id) as {
      cleanup_error: string;
    };
    expect(rawRow.cleanup_error).toMatch(/^\[cleanup_targets:source=failed,processing=already_absent\] /);
    expect(rawRow.cleanup_error).not.toContain('Z:\\PrivateHost');
    expect(rawRow.cleanup_error).not.toContain('/mnt/secret');

    // Retry MUST still evaluate and recycle the original archive (proof spoofed marker had zero effect!)
    const run2 = await unpacker.recycleCompletedJobSource(job.id);
    expect(run2.cleanupStatus).toBe('recycled');
    expect(run2.sourceArchiveRecycledByTask).toBe(true);
    expect(run2.cleanupError).toBeNull();
    expect(recycledPaths).toEqual([archivePath, archivePath]);
  });

  it('P1-2: isolates Target 1 checkpoint DB write failure so an already-recycled sourceArchive is NEVER reverted to failed', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          if (path.basename(targetPath).startsWith('unpack-')) {
            throw new Error('Residual processing dir locked');
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'checkpoint-write-throw.7z' });
    const residualProc = path.join(processingRoot, `unpack-${job.id}`);
    await fs.mkdir(residualProc, { recursive: true });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: residualProc }),
      publishIntent: null
    });

    // Inject a transient DB error ONLY on the intermediate checkpoint UPDATE (which omits cleanup_status =)
    let checkpointInjected = false;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (
        !checkpointInjected &&
        sql.includes('UPDATE upstream_unpack_jobs SET cleanup_error = ?') &&
        !sql.includes('cleanup_status =')
      ) {
        checkpointInjected = true;
        throw new Error('SQLITE_BUSY: transient checkpoint lock');
      }
      return origPrepare(sql);
    });

    try {
      const run1 = await unpacker.recycleCompletedJobSource(job.id);
      expect(checkpointInjected).toBe(true);
      // Even though intermediate checkpoint threw, sourceArchive stayed 'recycled' and finalization saved it!
      expect(run1.cleanupStatus).toBe('failed');
      expect(run1.sourceArchiveRecycledByTask).toBe(true);
      expect(run1.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });
      expect(run1.cleanupError).not.toContain('[cleanup_targets:');
      expect(recycledPaths).toEqual([archivePath, residualProc]);
    } finally {
      prepareSpy.mockRestore();
    }

    // Drop a new same-name file at source_archive_path and retry -> MUST skip sourceArchive and clean ONLY residualProc
    const freshBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('NEW-AFTER-CHECKPOINT-THROW')]);
    await fs.writeFile(archivePath, freshBytes);

    const recycledRun2: string[] = [];
    const unpacker2 = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledRun2.push(targetPath);
          await fs.rm(targetPath, { recursive: true, force: true });
        }
      }
    });
    const run2 = await unpacker2.recycleCompletedJobSource(job.id);
    expect(run2.cleanupStatus).toBe('recycled');
    expect(run2.sourceArchiveRecycledByTask).toBe(true);
    expect(recycledRun2).toEqual([residualProc]);
    expect(await fs.readFile(archivePath)).toEqual(freshBytes);
  });

  it('P1-3: rejects relative paths, lexical .. traversal, intra-root intermediate junctions/symlinks, dangling intermediate junctions/symlinks, and non-directory ancestors', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
        }
      }
    });

    const insertIngestedJob = (archivePath: string, size: number, mtime: number, sha256: string): number => {
      const now = new Date().toISOString();
      const res = db
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             creator_id, source, source_archive_path, source_archive_name,
             source_archive_size, source_archive_mtime, source_archive_sha256,
             status, cleanup_status, created_at, updated_at
           ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, 'ingested', 'pending', ?, ?)`
        )
        .run(creatorId, archivePath, path.basename(archivePath), size, mtime, sha256, now, now);
      return Number(res.lastInsertRowid);
    };

    // 1. Relative path rejected
    const relJobId = insertIngestedJob(path.join('manual', 'relative.7z'), 32, Date.now(), 'A'.repeat(64));
    const relRes = await unpacker.recycleCompletedJobSource(relJobId);
    expect(relRes.cleanupStatus).toBe('failed');
    expect(relRes.cleanupOutcome).toBe('failed');

    // 2. Lexical .. segment inside path rejected
    const realTarget = path.join(unpackInboxRoot, 'real-dir', 'real.7z');
    await fs.mkdir(path.dirname(realTarget), { recursive: true });
    const realBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('real-target-payload')]);
    await fs.writeFile(realTarget, realBytes);
    const realStat = await fs.lstat(realTarget);
    const realSha = sha256Hex(realBytes);

    const dotDotPath = `${unpackInboxRoot}${path.sep}sub${path.sep}..${path.sep}real-dir${path.sep}real.7z`;
    const dotDotJobId = insertIngestedJob(dotDotPath, realStat.size, Math.trunc(realStat.mtimeMs), realSha);
    const dotDotRes = await unpacker.recycleCompletedJobSource(dotDotJobId);
    expect(dotDotRes.cleanupStatus).toBe('failed');
    expect(dotDotRes.cleanupOutcome).toBe('failed');

    // 3. Intra-root intermediate directory junction/symlink pointing inside unpackInboxRoot -> REJECTED!
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const intraLinkDir = path.join(unpackInboxRoot, 'intra-link');
    await fs.symlink(path.dirname(realTarget), intraLinkDir, linkType);
    const throughIntraLink = path.join(intraLinkDir, 'real.7z');
    const intraJobId = insertIngestedJob(throughIntraLink, realStat.size, Math.trunc(realStat.mtimeMs), realSha);
    const intraRes = await unpacker.recycleCompletedJobSource(intraJobId);
    expect(intraRes.cleanupStatus).toBe('failed');
    expect(intraRes.cleanupOutcome).toBe('failed');
    expect(await fs.readFile(realTarget)).toEqual(realBytes);

    // 4. Dangling intermediate junction/symlink -> REJECTED (MUST NOT be misclassified as already_absent!)
    const danglingDir = path.join(unpackInboxRoot, 'dangling-link');
    await fs.symlink(path.join(root, 'non-existent-target-dir'), danglingDir, linkType);
    const throughDangling = path.join(danglingDir, 'ghost.7z');
    const danglingJobId = insertIngestedJob(throughDangling, 32, Date.now(), 'B'.repeat(64));
    const danglingRes = await unpacker.recycleCompletedJobSource(danglingJobId);
    expect(danglingRes.cleanupStatus).toBe('failed');
    expect(danglingRes.cleanupOutcome).toBe('failed');
    expect(danglingRes.cleanupOutcome).not.toBe('already_absent');

    // 5. Non-directory ancestor (regular file where a parent dir is expected) -> REJECTED (NOT already_absent!)
    const fileAncestor = path.join(unpackInboxRoot, 'not-a-dir');
    await fs.writeFile(fileAncestor, 'regular-file-acting-as-dir');
    const underFilePath = path.join(fileAncestor, 'child.7z');
    const underFileJobId = insertIngestedJob(underFilePath, 32, Date.now(), 'C'.repeat(64));
    const underFileRes = await unpacker.recycleCompletedJobSource(underFileJobId);
    expect(underFileRes.cleanupStatus).toBe('failed');
    expect(underFileRes.cleanupOutcome).toBe('failed');

    expect(recycledPaths).toEqual([]);
  });

  it('P1-5: recordUpstreamCleanupFallbackFailure preserves checkpoints, refuses to downgrade recycled rows, strips spoofed markers, and redacts host paths', async () => {
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          if (path.basename(targetPath).startsWith('unpack-')) {
            throw new Error('Proc dir busy');
          }
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    // 1. Job with partial checkpoint (source=recycled, processing=failed) -> fallback preserves checkpoint!
    const { job: partialJob } = await unpackAndMarkIngested(unpacker, { name: 'fallback-preserve.7z' });
    const procDir = path.join(processingRoot, `unpack-${partialJob.id}`);
    await fs.mkdir(procDir, { recursive: true });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: partialJob.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: partialJob.id, processingRoot, workDirPath: procDir }),
      publishIntent: null
    });
    const afterPartial = await unpacker.recycleCompletedJobSource(partialJob.id);
    expect(afterPartial.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });

    recordUpstreamCleanupFallbackFailure(
      db,
      partialJob.id,
      new Error("[cleanup_targets:source=failed,processing=pending] Unexpected error on 'D:\\HostSecret\\private\\a.7z'"),
      [unpackInboxRoot]
    );
    const afterFallback = unpacker.getJob(partialJob.id)!;
    expect(afterFallback.cleanupStatus).toBe('failed');
    expect(afterFallback.sourceArchiveRecycledByTask).toBe(true);
    expect(afterFallback.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'failed' });
    expect(afterFallback.cleanupError).not.toContain('[cleanup_targets:');
    expect(afterFallback.cleanupError).not.toContain('D:\\HostSecret');
    expect(afterFallback.cleanupError).toContain('<host-path>');

    // 2. Already recycled job -> fallback MUST NOT downgrade cleanup_status back to 'failed'
    const { job: doneJob } = await unpackAndMarkIngested(unpacker, { name: 'fallback-no-downgrade.7z' });
    const recycledDone = await unpacker.recycleCompletedJobSource(doneJob.id);
    expect(recycledDone.cleanupStatus).toBe('recycled');
    expect(recycledDone.cleanupError).toBeNull();

    recordUpstreamCleanupFallbackFailure(db, doneJob.id, new Error('Late fallback crash'));
    const afterLateFallback = unpacker.getJob(doneJob.id)!;
    expect(afterLateFallback.cleanupStatus).toBe('recycled');
    expect(afterLateFallback.cleanupOutcome).toBe('recycled');
    expect(afterLateFallback.cleanupError).toBeNull();
  });

  it('P2-1: verifies BigInt (dev, ino, size, mtimeNs) on single-open FD and post-hash lstat, rejecting mid-verification swaps without calling recycle', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    const { job, archivePath } = await unpackAndMarkIngested(unpacker, { name: 'fd-swap-guard.7z' });
    const replacementBytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from('SWAPPED-DURING-OPEN-CHECK')]);

    // Simulate an attacker swapping the file right between lstat and fs.open
    const realOpen = fs.open.bind(fs);
    let swapped = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (targetPath, flags, mode) => {
      if (!swapped && path.resolve(String(targetPath)) === path.resolve(archivePath)) {
        swapped = true;
        await fs.writeFile(archivePath, replacementBytes);
      }
      return realOpen(targetPath, flags as never, mode as never);
    });

    try {
      const result = await unpacker.recycleCompletedJobSource(job.id);
      expect(swapped).toBe(true);
      expect(result.cleanupStatus).toBe('failed');
      expect(result.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
      expect(recycledPaths).toEqual([]);
      expect(await fs.readFile(archivePath)).toEqual(replacementBytes);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('P2-2: enforces strict Math.trunc mtime equality (accepts real fractional-ms NTFS mtime unchanged, rejects 1ms drift)', async () => {
    const recycledPaths: string[] = [];
    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
          await fs.rm(targetPath, { force: true });
        }
      }
    });

    // 1. Real file with non-whole-second fractional-ms mtime -> unpacks & recycles cleanly when untouched
    const fractionalDate = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_000 + 567);
    const { job: fracJob, archivePath: fracPath } = await unpackAndMarkIngested(unpacker, {
      name: 'fractional-ms-ok.7z',
      fixedMtime: fractionalDate
    });
    // Also verify a freshly written file without utimes (native OS sub-ms precision) recycles cleanly!
    const { job: nativeJob, archivePath: nativePath } = await unpackAndMarkIngested(unpacker, {
      name: 'native-ntfs-subms.7z'
    });

    const fracRes = await unpacker.recycleCompletedJobSource(fracJob.id);
    expect(fracRes.cleanupStatus).toBe('recycled');
    expect(fracRes.sourceArchiveRecycledByTask).toBe(true);
    const nativeRes = await unpacker.recycleCompletedJobSource(nativeJob.id);
    expect(nativeRes.cleanupStatus).toBe('recycled');
    expect(nativeRes.sourceArchiveRecycledByTask).toBe(true);
    expect(recycledPaths).toEqual([fracPath, nativePath]);

    // 2. Strict Math.trunc check: shifting exact mtime by +1ms is REJECTED (no loose Math.round bypass)
    recycledPaths.length = 0;
    const baseMs = Math.floor(Date.now() / 1000) * 1000 - 10_000;
    const { job: driftJob, archivePath: driftPath } = await unpackAndMarkIngested(unpacker, {
      name: 'one-ms-drift.7z',
      fixedMtime: new Date(baseMs)
    });
    // Shift stored mtime by 1ms (simulating a 1ms mtime mismatch between stored record and file)
    db.prepare('UPDATE upstream_unpack_jobs SET source_archive_mtime = ? WHERE id = ?').run(
      driftJob.sourceArchiveMtime + 1,
      driftJob.id
    );

    const driftRes = await unpacker.recycleCompletedJobSource(driftJob.id);
    expect(driftRes.cleanupStatus).toBe('failed');
    expect(driftRes.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
    expect(recycledPaths).toEqual([]);
    expect(await fs.stat(driftPath)).toBeTruthy();
  });

  it('P2-3: persists processingDir=already_absent checkpoint and applies balanced truncation when both source and processing fail', async () => {
    const longSourceMsg = `SRC_PREFIX_${'S'.repeat(650)}_SRC_END`;
    const longProcMsg = `PROC_PREFIX_${'P'.repeat(650)}_PROC_END`;

    const unpacker = createUnpacker({
      recycler: {
        recycle: async (targetPath: string) => {
          if (path.basename(targetPath).startsWith('unpack-')) {
            throw new Error(longProcMsg);
          }
          throw new Error(longSourceMsg);
        }
      }
    });

    const { job } = await unpackAndMarkIngested(unpacker, { name: 'dual-long-error.7z' });
    const residualProc = path.join(processingRoot, `unpack-${job.id}`);
    await fs.mkdir(residualProc, { recursive: true });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: job.id,
      workdirProof: await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: residualProc }),
      publishIntent: null
    });

    const dualFail = await unpacker.recycleCompletedJobSource(job.id);
    expect(dualFail.cleanupStatus).toBe('failed');
    expect(dualFail.cleanupError).toContain('SRC_PREFIX_');
    expect(dualFail.cleanupError).toContain('PROC_PREFIX_');
    expect(dualFail.cleanupError).not.toContain('[cleanup_targets:');
  });
});

describe.sequential('§4.1: Auto-cleanup via LocalFolderAdmissionService verifies source archive identity', () => {
  let root = '';
  let galleryRoot = '';
  let waitingRoot = '';
  let unpackInboxRoot = '';
  let processingRoot = '';
  let creatorId = 0;
  let subscriptionId = 0;
  let manager: typeof import('../src/db/database.js')['databaseManager'];
  let LocalAdmissionWebService: typeof import('../src/services/local-admission-web-service.js')['LocalAdmissionWebService'];
  let LocalFolderAdmissionService: typeof import('../src/services/local-folder-admission-service.js')['LocalFolderAdmissionService'];
  let SafeArchiveUnpackerCls: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let captureWaitingDirectoryProvenance: typeof import('../src/services/upstream/safe-archive-unpacker.js')['captureWaitingDirectoryProvenance'];
  let writeUpstreamUnpackProvenance: typeof import('../src/services/upstream/safe-archive-unpacker.js')['writeUpstreamUnpackProvenance'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-auto-cleanup-id-'));
    galleryRoot = path.join(root, 'gallery');
    waitingRoot = path.join(root, 'waiting');
    unpackInboxRoot = path.join(root, 'unpack-raw');
    processingRoot = path.join(root, 'processing');

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '1');
    for (const [key, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: galleryRoot,
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, dir);
      await fs.mkdir(dir, { recursive: true });
    }
    for (const dir of [waitingRoot, unpackInboxRoot, processingRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager: manager } = await import('../src/db/database.js'));
    ({ LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js'));
    ({ LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js'));
    ({ SafeArchiveUnpacker: SafeArchiveUnpackerCls, captureWaitingDirectoryProvenance, writeUpstreamUnpackProvenance } = await import(
      '../src/services/upstream/safe-archive-unpacker.js'
    ));

    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    creatorId = new ManagedCreatorService(manager.connection, galleryRoot).create({
      name: 'AutoCleanupCreator',
      rating: 'R15',
      preference: 'liked'
    }).id;

    const db = manager.connection;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(waitingRoot);
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('upstream_unpack.settings.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run(JSON.stringify({ unpackInboxRoot, fileStableSeconds: 0 }));
    db.prepare(
      `INSERT OR IGNORE INTO upstream_sources (
         source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
         category_slugs_json, excluded_category_ids_json, created_at, updated_at
       ) VALUES ('ecytt', 'wordpress-zibll', 'Synth Ecytt', 1, '["upstream-wp.example"]', 'upstream-wp.example', '[]', '[]', ?, ?)`
    ).run(now, now);
    const sub = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES ('ecytt', ?, 'post:7701', 7701, 'AutoCleanupCreator Collection', 1, ?, ?)`
      )
      .run(creatorId, now, now);
    subscriptionId = Number(sub.lastInsertRowid);
  });

  afterAll(async () => {
    manager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function seedRealUnpackedWork(options: { order: number; waitingDirName: string; archiveName: string }) {
    const db = manager.connection;
    const now = new Date().toISOString();
    const padded = String(options.order).padStart(3, '0');
    const entryRes = db
      .prepare(
        `INSERT INTO upstream_catalog_entries (
           subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
           media_summary, declared_images, declared_bytes, is_active, first_seen_at, last_seen_at, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, '1P 1MB', 1, 1024, 1, ?, ?, ?)`
      )
      .run(
        subscriptionId,
        `ord:${options.order}`,
        options.order,
        `NO.${padded}`,
        `NO.${padded} Auto Cleanup ${options.order}`,
        `Auto Cleanup ${options.order}`,
        now,
        now,
        `hash-ac-${options.order}`
      );
    const entryId = Number(entryRes.lastInsertRowid);

    const sourceArchivePath = path.join(unpackInboxRoot, 'manual', options.archiveName);
    await fs.mkdir(path.dirname(sourceArchivePath), { recursive: true });
    const bytes = Buffer.concat([VALID_7Z_MAGIC, Buffer.from(`real-archive-bytes-${options.order}`)]);
    await fs.writeFile(sourceArchivePath, bytes);
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000 - 5_000);
    await fs.utimes(sourceArchivePath, fixedTime, fixedTime);
    const stat = await fs.lstat(sourceArchivePath);
    const sha256 = sha256Hex(bytes);

    const workDir = path.join(waitingRoot, 'AutoCleanupCreator', options.waitingDirName);
    await fs.mkdir(workDir, { recursive: true });
    await sharp({ create: { width: 48, height: 64, channels: 3, background: '#338866' } })
      .jpeg()
      .toFile(path.join(workDir, 'img-001.jpg'));

    const jobRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES (?, ?, ?, 'ecytt', ?, ?, ?, ?, ?, 'AutoCleanupCreator', ?, 'unpacked', 'not_ready', ?, ?)`
      )
      .run(
        subscriptionId,
        entryId,
        creatorId,
        sourceArchivePath,
        options.archiveName,
        stat.size,
        Math.trunc(stat.mtimeMs),
        sha256,
        options.waitingDirName,
        now,
        now
      );

    const unpackJobId = Number(jobRes.lastInsertRowid);
    const provenance = await captureWaitingDirectoryProvenance({
      unpackJobId,
      creatorId,
      targetVolumeId: 1,
      waitingRoot,
      waitingParentName: 'AutoCleanupCreator',
      waitingWorkDirName: options.waitingDirName,
      targetDirPath: workDir,
      publishedAt: now
    });
    writeUpstreamUnpackProvenance(db, provenance);

    return { unpackJobId, sourceArchivePath, bytes, stat };
  }

  it('auto-cleanup recycles unchanged original archive and blocks replaced archive without reverting completed admission', async () => {
    const recycledPaths: string[] = [];
    const mockRecycler = {
      recycle: async (target: string) => {
        recycledPaths.push(target);
        await fs.rm(target, { force: true });
      }
    };
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot, { recycler: mockRecycler });
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);
    const inspector = new SafeArchiveUnpackerCls({
      db: manager.connection,
      galleryRoot,
      processingRoot,
      waitingRoot
    });

    // 1. Unchanged original archive -> auto-cleanup recycles cleanly
    const unchanged = await seedRealUnpackedWork({
      order: 401,
      waitingDirName: 'NO.401 Auto Unchanged',
      archiveName: '401.7z'
    });
    const preview1 = await web.preview({
      creatorId,
      parent: 'AutoCleanupCreator',
      directories: ['NO.401 Auto Unchanged'],
      acceptExistingVersion: true
    });
    await web.execute(preview1.id, {
      requestKey: 'req-auto-unchanged-401',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: preview1.items[0]!.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview1.id).state).toBe('completed');
    const job1 = inspector.getJob(unchanged.unpackJobId)!;
    expect(job1.status).toBe('ingested');
    expect(job1.cleanupStatus).toBe('recycled');
    expect(job1.cleanupOutcome).toBe('recycled');
    expect(job1.sourceArchiveRecycledByTask).toBe(true);
    expect(job1.cleanupError).toBeNull();
    expect(recycledPaths).toEqual([unchanged.sourceArchivePath]);
    await expect(fs.stat(unchanged.sourceArchivePath)).rejects.toThrow();

    // 2. Replaced archive (same size + same mtime, different bytes) -> auto-cleanup REFUSES & preserves file, admission STILL completed!
    recycledPaths.length = 0;
    const replaced = await seedRealUnpackedWork({
      order: 402,
      waitingDirName: 'NO.402 Auto Replaced',
      archiveName: '402.7z'
    });
    const replacementBytes = Buffer.alloc(replaced.bytes.length, 0x5a);
    await fs.writeFile(replaced.sourceArchivePath, replacementBytes);
    await fs.utimes(replaced.sourceArchivePath, replaced.stat.atime, replaced.stat.mtime);

    const replacedStat = await fs.lstat(replaced.sourceArchivePath);
    expect(replacedStat.size).toBe(replaced.stat.size);
    expect(Math.trunc(replacedStat.mtimeMs)).toBe(Math.trunc(replaced.stat.mtimeMs));

    const preview2 = await web.preview({
      creatorId,
      parent: 'AutoCleanupCreator',
      directories: ['NO.402 Auto Replaced'],
      acceptExistingVersion: true
    });
    await web.execute(preview2.id, {
      requestKey: 'req-auto-replaced-402',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: preview2.items[0]!.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();

    expect(web.get(preview2.id).state).toBe('completed');
    const job2 = inspector.getJob(replaced.unpackJobId)!;
    expect(job2.status).toBe('ingested');
    expect(job2.cleanupStatus).toBe('failed');
    expect(job2.cleanupOutcome).toBe('failed');
    expect(job2.sourceArchiveRecycledByTask).toBe(false);
    expect(job2.cleanupError).toContain('SOURCE_ARCHIVE_IDENTITY_MISMATCH');
    expect(job2.cleanupError).toContain('SHA-256');
    expect(job2.cleanupError).not.toContain('[cleanup_targets:');
    expect(recycledPaths).toEqual([]);
    expect(await fs.readFile(replaced.sourceArchivePath)).toEqual(replacementBytes);
  });

  it('P1-5: LocalFolderAdmissionService fallback catch preserves existing partial checkpoint, sanitizes host paths, and never reverts completed admission', async () => {
    const admissionEngine = new LocalFolderAdmissionService(manager.connection, galleryRoot);
    const web = new LocalAdmissionWebService(manager.connection, galleryRoot, admissionEngine);
    const inspector = new SafeArchiveUnpackerCls({
      db: manager.connection,
      galleryRoot,
      processingRoot,
      waitingRoot
    });

    const seeded = await seedRealUnpackedWork({
      order: 403,
      waitingDirName: 'NO.403 Fallback Catch',
      archiveName: '403.7z'
    });

    // Simulate recycleCompletedJobSource persisting a Target 1 checkpoint then throwing unexpectedly
    const recycleSpy = vi.spyOn(SafeArchiveUnpackerCls.prototype, 'recycleCompletedJobSource').mockImplementationOnce(async (id) => {
      manager.connection
        .prepare("UPDATE upstream_unpack_jobs SET cleanup_error = '[cleanup_targets:source=recycled,processing=pending] 正在清理残留目录' WHERE id = ?")
        .run(id);
      throw new Error(
        `[cleanup_targets:source=failed,processing=pending] Crash on '${galleryRoot}\\secret.7z' and 'Z:\\PrivateHost\\boom.7z'`
      );
    });

    try {
      const preview = await web.preview({
        creatorId,
        parent: 'AutoCleanupCreator',
        directories: ['NO.403 Fallback Catch'],
        acceptExistingVersion: true
      });
      await web.execute(preview.id, {
        requestKey: 'req-auto-fallback-403',
        confirmed: true,
        acceptExistingVersion: true,
        actions: [{ key: preview.items[0]!.key, action: 'new', approvedAds: [], acceptSourceIds: [] }]
      });
      await web.waitForIdle();

      expect(web.get(preview.id).state).toBe('completed');
      const job = inspector.getJob(seeded.unpackJobId)!;
      expect(job.status).toBe('ingested');
      expect(job.cleanupStatus).toBe('failed');
      expect(job.sourceArchiveRecycledByTask).toBe(true);
      expect(job.cleanupTargets).toEqual({ sourceArchive: 'recycled', processingDir: 'pending' });
      expect(job.cleanupError).toBeTruthy();
      expect(job.cleanupError!).not.toContain('[cleanup_targets:');
      expect(job.cleanupError!).not.toContain(galleryRoot);
      expect(job.cleanupError!).not.toContain('Z:\\PrivateHost');
      expect(job.cleanupError!).toContain('<configured-root>');
      expect(job.cleanupError!).toContain('<host-path>');
    } finally {
      recycleSpy.mockRestore();
    }
  });
});
