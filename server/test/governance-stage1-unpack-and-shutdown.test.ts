import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';

import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { createUpstreamRadarRouter } from '../src/routes/upstream-radar-routes.js';
import { LocalAdmissionWebService } from '../src/services/local-admission-web-service.js';
import {
  configureResourceCatalogUpdaterForTest,
  startResourceCatalogUpdater,
  stopResourceCatalogUpdater
} from '../src/services/resource-catalog-updater.js';
import {
  ServiceShuttingDownError,
  ShutdownCoordinator,
  shutdownCoordinator
} from '../src/services/shutdown-coordinator.js';
import {
  captureOwnedWorkDirProof,
  computeWaitingRootKey,
  readUpstreamUnpackProvenance,
  readUpstreamUnpackRuntimeProof,
  SafeArchiveUnpacker,
  sha256File,
  writeUpstreamUnpackProvenance,
  writeUpstreamUnpackRuntimeProof,
  type SafeArchiveUnpackerOptions
} from '../src/services/upstream/safe-archive-unpacker.js';
import { UpstreamPasswordVault } from '../src/services/upstream/upstream-password-vault.js';
import { UpstreamStagingService } from '../src/services/upstream/upstream-staging-service.js';
import {
  configureUpstreamRadarSchedulerForTest,
  startUpstreamRadarScheduler,
  stopUpstreamRadarScheduler,
  triggerUpstreamRadarSchedulerTick
} from '../src/services/upstream/upstream-scheduler.js';
import { ProcessAbortedError } from '../src/utils/run-process.js';
import { requestTestApp } from './http-test-utils.js';

const VALID_7Z_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);

describe('Governance Stage 1 Track 1: G01/G03/G04/G05, Manual Retry-Cleanup Gate & §6.4 Scheduler Hardening', () => {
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
  let entrySeq = 500;

  beforeAll(async () => {
    const rawRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage1-track1-'));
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
    creatorId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_creators (
             canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at
           ) VALUES ('Stage1Creator', 'stage1creator', 'manual', 'seed-s1', 1, ?, ?)`
        )
        .run(now, now).lastInsertRowid
    );
    subscriptionId = Number(
      db
        .prepare(
          `INSERT INTO upstream_subscriptions (
             source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
           ) VALUES ('ecytt', ?, 'post:9101', 9101, 'Stage1Creator Collection', 1, ?, ?)`
        )
        .run(creatorId, now, now).lastInsertRowid
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stopUpstreamRadarScheduler();
    configureUpstreamRadarSchedulerForTest();
    await stopResourceCatalogUpdater();
    configureResourceCatalogUpdaterForTest();
    db.close();
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function insertEntry(name: string): number {
    entrySeq += 1;
    const now = new Date().toISOString();
    return Number(
      db
        .prepare(
          `INSERT INTO upstream_catalog_entries (
             subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
             is_active, first_seen_at, last_seen_at, content_hash
           ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .run(
          subscriptionId,
          `ord:${entrySeq}`,
          entrySeq,
          `NO.${entrySeq}`,
          `NO.${entrySeq} ${name}`,
          name,
          now,
          now,
          `hash-${entrySeq}`
        ).lastInsertRowid
    );
  }

  function insertUnpackingJobRow(archiveName: string): number {
    const now = new Date().toISOString();
    return Number(
      db
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             creator_id, source, source_archive_path, source_archive_name, source_archive_size,
             source_archive_mtime, source_archive_sha256,
             status, cleanup_status, created_at, updated_at
           ) VALUES (?, 'ecytt', ?, ?, 64, 1700000000000, 'synthetic-sha', 'unpacking', 'not_ready', ?, ?)`
        )
        .run(creatorId, path.join(unpackInboxRoot, archiveName), archiveName, now, now).lastInsertRowid
    );
  }

  async function writeArchive(name: string): Promise<string> {
    const filePath = path.join(unpackInboxRoot, 'manual', name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.concat([VALID_7Z_MAGIC, Buffer.from(`payload-${name}`)]));
    return filePath;
  }

  function buildUnpackerOptions(overrides: Partial<SafeArchiveUnpackerOptions> = {}): Omit<SafeArchiveUnpackerOptions, 'db'> {
    return {
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      processingRoot,
      waitingRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      diskGuard: {
        assertSufficientSpace: async (input) => ({
          ok: true,
          role: input.role,
          targetPath: input.targetPath,
          availableBytes: 1024 ** 4,
          requiredBytes: input.requiredBytes,
          reserveBytes: 0,
          totalNeededBytes: input.requiredBytes
        })
      },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        const archivePath = args[args.length - 1] ?? 'archive';
        const stem = path.basename(archivePath, path.extname(archivePath));
        if (args[0] === 'l') {
          return { code: 0, signal: null, stdout: `----------\nPath = NO.${stem} Set/001.jpg\nSize = 256\n`, stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), `NO.${stem} Set`);
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), `jpg-${stem}`);
          return { code: 0, signal: null, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
      ...overrides
    };
  }

  function createUnpacker(overrides: Partial<SafeArchiveUnpackerOptions> = {}): SafeArchiveUnpacker {
    const unpacker = new SafeArchiveUnpacker({ db, ...buildUnpackerOptions(overrides) });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });
    return unpacker;
  }

  function createTestRadarApp(
    unpackerOptions: Omit<SafeArchiveUnpackerOptions, 'db'>,
    customCoordinator?: ShutdownCoordinator
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { auth?: unknown }).auth = {
        role: 'admin',
        capabilities: {
          canAccessSettings: true,
          canManageLibrary: true,
          canManageShares: true
        }
      };
      next();
    });
    const fakeWritableStorage = {
      isPersistentDatabaseWritable: () => true,
      getState: () => ({
        usingInMemoryDatabase: false,
        readOnlyReason: null,
        databasePath: path.join(root, 'synthetic.sqlite')
      })
    };
    app.use(
      '/api/admin/upstream-radar',
      createUpstreamRadarRouter(undefined, {
        db,
        unpackerOptions,
        storage: fakeWritableStorage as never,
        ...(customCoordinator ? { shutdownCoordinator: customCoordinator } : {})
      })
    );
    return app;
  }

  describe('G01: reliable workdir ownership proof across exclusive creation and cleanup exits', () => {
    it('refuses pre-existing unpack-<jobId> directory with UNPACK_WORKDIR_EXISTS and preserves its contents untouched', async () => {
      const archivePath = await writeArchive('preexisting.7z');
      const entryId = insertEntry('Preexisting');
      const preExistingDir = path.join(processingRoot, 'unpack-1');
      const sentinelFile = path.join(preExistingDir, 'precious-user-file.txt');
      await fs.mkdir(preExistingDir, { recursive: true });
      await fs.writeFile(sentinelFile, 'DO-NOT-DELETE');

      const unpacker = createUnpacker();
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId })
      ).rejects.toMatchObject({ status: 409, code: 'UNPACK_WORKDIR_EXISTS' });

      expect(await fs.readFile(sentinelFile, 'utf8')).toBe('DO-NOT-DELETE');
    });

    it('preserves unrelated same-name directory when inode mismatches recorded proof (job ID reuse)', async () => {
      const jobId = insertUnpackingJobRow('reuse.7z');
      const workDir = path.join(processingRoot, `unpack-${jobId}`);
      await fs.mkdir(workDir);
      const oldProof = await captureOwnedWorkDirProof({
        unpackJobId: jobId,
        processingRoot,
        workDirPath: workDir,
        createdAt: new Date().toISOString()
      });
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: jobId,
        workdirProof: oldProof,
        publishIntent: null
      });

      // Replace unpack-<jobId> with a different directory inode (and force mismatch if FS reused inode).
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.mkdir(workDir);
      const sentinel = path.join(workDir, 'foreign-marker.txt');
      await fs.writeFile(sentinel, 'keep-me');
      const currentProof = await captureOwnedWorkDirProof({
        unpackJobId: jobId,
        processingRoot,
        workDirPath: workDir,
        createdAt: new Date().toISOString()
      });
      if (currentProof.dirIno === oldProof.dirIno) {
        writeUpstreamUnpackRuntimeProof(db, {
          version: 1,
          unpackJobId: jobId,
          workdirProof: { ...oldProof, dirIno: `${oldProof.dirIno}-stale` },
          publishIntent: null
        });
      }

      const unpacker = createUnpacker();
      const recovered = await unpacker.recoverInterruptedJobs();
      expect(recovered.recoveredJobIds).toContain(jobId);
      expect(recovered.cleanedDirCount).toBe(0);
      expect(await fs.readFile(sentinel, 'utf8')).toBe('keep-me');
    });

    it('preserves non-directory file or directory under changed processingRoot during startup recovery', async () => {
      const jobFileId = insertUnpackingJobRow('nondir.7z');
      const nonDirPath = path.join(processingRoot, `unpack-${jobFileId}`);
      await fs.writeFile(nonDirPath, 'regular-file-not-a-workdir');

      const jobMovedRootId = insertUnpackingJobRow('movedroot.7z');
      const oldProcRoot = path.join(root, 'processing-old');
      await fs.mkdir(oldProcRoot, { recursive: true });
      const oldWorkDir = path.join(oldProcRoot, `unpack-${jobMovedRootId}`);
      await fs.mkdir(oldWorkDir, { recursive: true });
      const oldRootProof = await captureOwnedWorkDirProof({
        unpackJobId: jobMovedRootId,
        processingRoot: oldProcRoot,
        workDirPath: oldWorkDir,
        createdAt: new Date().toISOString()
      });
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: jobMovedRootId,
        workdirProof: oldRootProof,
        publishIntent: null
      });
      // Old processing root is gone after config migration; only an unrelated same-name directory exists in new processingRoot.
      await fs.rm(oldProcRoot, { recursive: true, force: true });

      const collisionInNewRoot = path.join(processingRoot, `unpack-${jobMovedRootId}`);
      await fs.mkdir(collisionInNewRoot, { recursive: true });
      await fs.writeFile(path.join(collisionInNewRoot, 'unrelated.txt'), 'preserve-new-root');

      const unpacker = createUnpacker();
      const recovered = await unpacker.recoverInterruptedJobs();
      expect(recovered.cleanedDirCount).toBe(0);
      expect(await fs.readFile(nonDirPath, 'utf8')).toBe('regular-file-not-a-workdir');
      expect(await fs.readFile(path.join(collisionInNewRoot, 'unrelated.txt'), 'utf8')).toBe('preserve-new-root');
    });

    it('cleans genuinely owned unpack-<jobId> directory during startup recovery when proof matches', async () => {
      const jobId = insertUnpackingJobRow('owned.7z');
      const workDir = path.join(processingRoot, `unpack-${jobId}`);
      await fs.mkdir(workDir);
      await fs.writeFile(path.join(workDir, 'temp.bin'), 'temp');
      const proof = await captureOwnedWorkDirProof({
        unpackJobId: jobId,
        processingRoot,
        workDirPath: workDir,
        createdAt: new Date().toISOString()
      });
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: jobId,
        workdirProof: proof,
        publishIntent: null
      });

      const unpacker = createUnpacker();
      const recovered = await unpacker.recoverInterruptedJobs();
      expect(recovered.cleanedDirCount).toBe(1);
      await expect(fs.stat(workDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('Closure 2 (GPT §6.2 P1): Manual retry-cleanup admission completion gate', () => {
    function seedAdmissionPlanAndItem(
      planId: string,
      itemKey: string,
      state: string,
      waitingParentName: string,
      waitingWorkDirName: string,
      unpackJobId: number
    ): void {
      const now = new Date().toISOString();
      const inputRoot = path.join(waitingRoot, waitingParentName);
      const payload = {
        planId,
        creatorId,
        inputRoot,
        items: [
          {
            key: itemKey,
            sourceName: waitingWorkDirName,
            sourcePath: path.join(inputRoot, waitingWorkDirName),
            upstreamOrigin: { unpackJobId }
          }
        ]
      };
      db.prepare(
        `INSERT INTO archive_local_admission_plans (
           plan_id, content_hash, payload_json, created_at, updated_at
         ) VALUES (?, 'h1', ?, ?, ?)`
      ).run(planId, JSON.stringify(payload), now, now);
      db.prepare(
        `INSERT INTO archive_local_admission_items (
           plan_id, item_key, state, manifest_json, updated_at
         ) VALUES (?, ?, ?, '{}', ?)`
      ).run(planId, itemKey, state, now);
    }

    it('rejects manual retry-cleanup with 409 when linked admission item is indexed (not completed), then allows idempotent recycle once completed', async () => {
      const archivePath = await writeArchive('gate-01.7z');
      const entryId = insertEntry('Gate01');
      const recycleSpy = vi.fn(async (targetPath: string) => ({ targetPath, recycled: true }));
      const opts = buildUnpackerOptions({ recycler: { recycle: recycleSpy } });
      const unpacker = new SafeArchiveUnpacker({ db, ...opts });
      unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

      const unpacked = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });
      seedAdmissionPlanAndItem(
        'plan-gate-1',
        'item-1',
        'indexed',
        unpacked.waitingParentName!,
        unpacked.waitingWorkDirName!,
        unpacked.id
      );
      const prov = readUpstreamUnpackProvenance(db, unpacked.id)!;
      writeUpstreamUnpackProvenance(db, { ...prov, fulfilledByPlanKey: 'plan-gate-1:item-1' });
      db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'ingested', cleanup_status = 'pending'
         WHERE id = ?`
      ).run(unpacked.id);

      await expect(unpacker.recycleCompletedJobSource(unpacked.id)).rejects.toMatchObject({
        status: 409,
        code: 'ADMISSION_ITEM_NOT_COMPLETED'
      });
      expect(recycleSpy).toHaveBeenCalledTimes(0);
      await expect(fs.stat(archivePath)).resolves.toBeDefined();

      // HTTP route also surfaces 409 cleanly.
      const app = createTestRadarApp(opts);
      const httpRes = await requestTestApp(app, 'POST', `/api/admin/upstream-radar/unpack/jobs/${unpacked.id}/retry-cleanup`);
      expect(httpRes.status).toBe(409);
      expect(httpRes.body.code).toBe('ADMISSION_ITEM_NOT_COMPLETED');
      expect(recycleSpy).toHaveBeenCalledTimes(0);

      // Transition admission item to completed -> retry succeeds and is idempotent.
      db.prepare("UPDATE archive_local_admission_items SET state = 'completed' WHERE plan_id = 'plan-gate-1' AND item_key = 'item-1'").run();
      const first = await unpacker.recycleCompletedJobSource(unpacked.id);
      expect(first.cleanupStatus).toBe('recycled');
      expect(recycleSpy).toHaveBeenCalledTimes(1);

      const second = await unpacker.recycleCompletedJobSource(unpacked.id);
      expect(second.cleanupStatus).toBe('recycled');
      expect(recycleSpy).toHaveBeenCalledTimes(1);
    });

    it('also blocks legacy ingested jobs missing fulfilled_by_plan_key when an uncompleted admission item matches the waiting dir', async () => {
      const archivePath = await writeArchive('gate-legacy.7z');
      const entryId = insertEntry('GateLegacy');
      const recycleSpy = vi.fn(async (targetPath: string) => ({ targetPath, recycled: true }));
      const unpacker = createUnpacker({ recycler: { recycle: recycleSpy } });

      const unpacked = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });
      seedAdmissionPlanAndItem(
        'plan-legacy-1',
        'item-legacy',
        'files_verified',
        unpacked.waitingParentName!,
        unpacked.waitingWorkDirName!,
        unpacked.id
      );
      const legacyProv = readUpstreamUnpackProvenance(db, unpacked.id)!;
      const { fulfilledByPlanKey: _omitPlanKey, ...legacyProvWithoutKey } = legacyProv;
      writeUpstreamUnpackProvenance(db, legacyProvWithoutKey);
      db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'ingested', cleanup_status = 'pending'
         WHERE id = ?`
      ).run(unpacked.id);

      await expect(unpacker.recycleCompletedJobSource(unpacked.id)).rejects.toMatchObject({
        status: 409,
        code: 'ADMISSION_ITEM_NOT_COMPLETED'
      });
      expect(recycleSpy).toHaveBeenCalledTimes(0);

      db.prepare("UPDATE archive_local_admission_items SET state = 'completed' WHERE plan_id = 'plan-legacy-1'").run();
      const recycled = await unpacker.recycleCompletedJobSource(unpacked.id);
      expect(recycled.cleanupStatus).toBe('recycled');
      expect(recycleSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('G03: publish-to-waiting 2-breakpoint crash recovery & zero-contamination invariant', () => {
    it('keeps waiting_parent_name and waiting_work_dir_name NULL throughout unpacking and rolls back pre-rename crash cleanly', async () => {
      const archivePath = await writeArchive('bp1-pre-rename.7z');
      const entryId = insertEntry('Bp1');
      let observedDuringUnpack: { waiting_parent_name: string | null; waiting_work_dir_name: string | null } | undefined;

      const unpacker = createUnpacker({
        sevenZipRunner: async (_req, args) => {
          if (args[0] === 'l') {
            return { code: 0, signal: null, stdout: '----------\nPath = NO.Bp1 Set/001.jpg\nSize = 128\n', stderr: '' };
          }
          observedDuringUnpack = db
            .prepare('SELECT waiting_parent_name, waiting_work_dir_name FROM upstream_unpack_jobs WHERE id = 1')
            .get() as { waiting_parent_name: string | null; waiting_work_dir_name: string | null };
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), 'NO.Bp1 Set');
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), 'bp1-img');
          return { code: 0, signal: null, stdout: 'Everything is Ok', stderr: '' };
        }
      });

      const realRename = fs.rename.bind(fs);
      let injected = false;
      vi.spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
        if (!injected && String(dst).includes('NO.Bp1 Set')) {
          injected = true;
          const rowBeforeRename = db
            .prepare('SELECT status, waiting_parent_name, waiting_work_dir_name FROM upstream_unpack_jobs WHERE id = 1')
            .get() as { status: string; waiting_parent_name: string | null; waiting_work_dir_name: string | null };
          expect(rowBeforeRename).toEqual({
            status: 'unpacking',
            waiting_parent_name: null,
            waiting_work_dir_name: null
          });
          expect(readUpstreamUnpackRuntimeProof(db, 1)?.publishIntent).toBeTruthy();
          throw Object.assign(new Error('Simulated crash before waiting rename'), { code: 'EIO' });
        }
        return realRename(src, dst);
      });

      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId })
      ).rejects.toThrow(/Simulated crash before waiting rename/);
      expect(observedDuringUnpack).toEqual({ waiting_parent_name: null, waiting_work_dir_name: null });

      const failedRow = db
        .prepare('SELECT status, waiting_parent_name, waiting_work_dir_name FROM upstream_unpack_jobs WHERE id = 1')
        .get() as { status: string; waiting_parent_name: string | null; waiting_work_dir_name: string | null };
      expect(failedRow).toEqual({
        status: 'failed',
        waiting_parent_name: null,
        waiting_work_dir_name: null
      });
    });

    it('recovers post-rename/pre-DB-commit crash to unpacked when target matches provenance, and marks NEEDS_REVIEW when tampered', async () => {
      const archivePath = await writeArchive('bp2-post-rename.7z');
      const entryId = insertEntry('Bp2');
      const unpacker = createUnpacker();
      const normalJob = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });

      const provenance = readUpstreamUnpackProvenance(db, normalJob.id);
      expect(provenance).toBeTruthy();
      const targetDir = path.join(waitingRoot, normalJob.waitingParentName!, normalJob.waitingWorkDirName!);
      const targetStat = await fs.lstat(targetDir, { bigint: true });

      const publishIntent = {
        version: 1 as const,
        unpackJobId: normalJob.id,
        creatorId,
        targetVolumeId: provenance!.targetVolumeId,
        waitingRoot,
        waitingRootKey: provenance!.waitingRootKey,
        waitingParentName: normalJob.waitingParentName!,
        waitingWorkDirName: normalJob.waitingWorkDirName!,
        sourceDirDev: provenance!.dirDev,
        sourceDirIno: provenance!.dirIno,
        sourceDirMtimeNs: String(targetStat.mtimeNs),
        fileCount: provenance!.fileCount,
        totalBytes: provenance!.totalBytes,
        manifestDigest: provenance!.manifestDigest,
        preparedAt: new Date().toISOString()
      };

      // Simulate Breakpoint 2a: rename succeeded into waitingRoot, then crashed before DB commit.
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(`upstream_unpack.provenance.v1:${normalJob.id}`);
      db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'unpacking', waiting_parent_name = NULL, waiting_work_dir_name = NULL, updated_at = ?
         WHERE id = ?`
      ).run(new Date().toISOString(), normalJob.id);
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: normalJob.id,
        workdirProof: null,
        publishIntent
      });

      const resumed = await unpacker.recoverInterruptedJobs();
      expect(resumed.resumedPublishedJobIds).toEqual([normalJob.id]);
      const resumedRow = db
        .prepare('SELECT status, waiting_parent_name, waiting_work_dir_name FROM upstream_unpack_jobs WHERE id = ?')
        .get(normalJob.id) as { status: string; waiting_parent_name: string | null; waiting_work_dir_name: string | null };
      expect(resumedRow).toEqual({
        status: 'unpacked',
        waiting_parent_name: normalJob.waitingParentName,
        waiting_work_dir_name: normalJob.waitingWorkDirName
      });

      // Simulate Breakpoint 2b: target directory was tampered after rename -> NEEDS_REVIEW, target preserved.
      await fs.writeFile(path.join(targetDir, 'unexpected-tamper.jpg'), 'tampered');
      db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'unpacking', waiting_parent_name = NULL, waiting_work_dir_name = NULL
         WHERE id = ?`
      ).run(normalJob.id);
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: normalJob.id,
        workdirProof: null,
        publishIntent
      });

      const needsReview = await unpacker.recoverInterruptedJobs();
      expect(needsReview.needsReviewJobIds).toEqual([normalJob.id]);
      const reviewRow = db
        .prepare('SELECT status, error_code, waiting_parent_name FROM upstream_unpack_jobs WHERE id = ?')
        .get(normalJob.id) as { status: string; error_code: string | null; waiting_parent_name: string | null };
      expect(reviewRow).toEqual({
        status: 'failed',
        error_code: 'UNPACK_PUBLISH_NEEDS_REVIEW',
        waiting_parent_name: null
      });
      expect(await fs.readFile(path.join(targetDir, 'unexpected-tamper.jpg'), 'utf8')).toBe('tampered');
    });
  });

  describe('G04: distinguish definite absence from transient I/O errors in stale detection & dismissal', () => {
    it('never marks a healthy unpacked job stale on transient parent readdir EACCES/EIO, and blocks unsafe dismiss', async () => {
      const archivePath = await writeArchive('g04-healthy.7z');
      const entryId = insertEntry('G04Healthy');
      const unpacker = createUnpacker();
      const job = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });

      // 1. dismissStaleUnpackedJob refuses when waiting target still exists on disk.
      expect(() => unpacker.dismissStaleUnpackedJob(job.id)).toThrow(/WAITING_TARGET_STILL_PRESENT/);

      // 2. dismissStaleUnpackedJob refuses when waiting target stat fails with EACCES (transient error).
      const targetDir = path.join(waitingRoot, job.waitingParentName!, job.waitingWorkDirName!);
      const realLstatSync = fsSync.lstatSync.bind(fsSync);
      const lstatSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: Parameters<typeof fsSync.lstatSync>[0], opts?: Parameters<typeof fsSync.lstatSync>[1]) => {
        if (path.normalize(String(p)).toLowerCase() === path.normalize(targetDir).toLowerCase()) {
          const err = new Error('Simulated EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return realLstatSync(p, opts);
      }) as typeof fsSync.lstatSync);
      expect(() => unpacker.dismissStaleUnpackedJob(job.id)).toThrow(/WAITING_TARGET_UNREADABLE/);
      lstatSpy.mockRestore();

      // 3. LocalAdmissionWebService.workspace() does NOT put unreadable parent's jobs into staleJobIds!
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('local-admission.waiting-root.v1', ?)").run(
        waitingRoot
      );
      const parentDir = path.join(waitingRoot, job.waitingParentName!);
      const realReaddir = fs.readdir.bind(fs);
      const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (p: Parameters<typeof fs.readdir>[0], opts?: never) => {
        if (path.normalize(String(p)).toLowerCase() === path.normalize(parentDir).toLowerCase()) {
          const err = new Error('Simulated EIO on parent') as NodeJS.ErrnoException;
          err.code = 'EIO';
          throw err;
        }
        return realReaddir(p, opts);
      }) as typeof fs.readdir);

      const webService = new LocalAdmissionWebService(db, galleryRoot);
      const ws = await webService.workspace();
      readdirSpy.mockRestore();
      expect(ws.unpackedReadySummary?.staleJobCount ?? 0).toBe(0);
      expect(ws.unpackedReadySummary?.staleJobIds ?? []).toEqual([]);
      expect(ws.unpackedReadySummary?.unverifiedJobCount).toBe(1);

      // 4. Genuine ENOENT allows dismissal to cancelled (STALE_UNPACK_DISMISSED) cleanly.
      await fs.rm(targetDir, { recursive: true, force: true });
      const dismissed = unpacker.dismissStaleUnpackedJob(job.id);
      expect(dismissed.status).toBe('cancelled');
      expect(dismissed.errorCode).toBe('STALE_UNPACK_DISMISSED');
    });
  });

  describe('G05: shutdown & client disconnect abort batch unpack and drain active work', () => {
    it('stops execute-batch before starting item 2 when shutdown starts, and waitForIdle drains active work', async () => {
      const a1 = await writeArchive('batch-1.7z');
      const a2 = await writeArchive('batch-2.7z');
      const e1 = insertEntry('Batch1');
      const e2 = insertEntry('Batch2');

      let startedCount = 0;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let resumeFirst!: () => void;
      const gateFirst = new Promise<void>((resolve) => {
        resumeFirst = resolve;
      });

      const opts = buildUnpackerOptions({
        sevenZipRunner: async (_req, args) => {
          const archivePath = args[args.length - 1] ?? 'archive';
          const stem = path.basename(archivePath, path.extname(archivePath));
          if (args[0] === 'l') {
            return { code: 0, signal: null, stdout: `----------\nPath = NO.${stem} Set/001.jpg\nSize = 128\n`, stderr: '' };
          }
          startedCount += 1;
          if (startedCount === 1) {
            releaseFirst();
            await gateFirst;
          }
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), `NO.${stem} Set`);
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), 'img');
          return { code: 0, signal: null, stdout: 'Everything is Ok', stderr: '' };
        }
      });
      // Persist settings once before HTTP call.
      new SafeArchiveUnpacker({ db, ...opts }).saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

      const testCoordinator = new ShutdownCoordinator({ drainTimeoutMs: 2000 });
      const app = createTestRadarApp(opts, testCoordinator);

      const batchPromise = requestTestApp(app, 'POST', '/api/admin/upstream-radar/unpack/execute-batch', {}, {
        items: [
          { mode: 'manual', archivePath: a1, source: 'ecytt', creatorId, entryId: e1 },
          { mode: 'manual', archivePath: a2, source: 'ecytt', creatorId, entryId: e2 }
        ]
      });

      await firstStarted;
      let idleResolved = false;
      const idleWait = SafeArchiveUnpacker.waitForIdle().then(() => {
        idleResolved = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(idleResolved).toBe(false);

      // Trigger shutdown draining on testCoordinator while item 1 finishes -> item 2 MUST NOT start!
      const shutdownPromise = testCoordinator.shutdown('SIGTERM');
      resumeFirst();

      const res = await batchPromise;
      await idleWait;
      await shutdownPromise;
      expect(idleResolved).toBe(true);
      expect(res.status).toBe(200);
      expect(startedCount).toBe(1);
      expect(res.body.stoppedEarly).toBe(true);
      expect(res.body.stopReason).toBe('shutdown');
      expect(res.body.results).toHaveLength(1);

      // Starting a new unpack while global shutdownCoordinator is draining throws ServiceShuttingDownError immediately.
      const globalDrainSpy = vi.spyOn(shutdownCoordinator, 'isDraining').mockReturnValue(true);
      try {
        const unpacker = createUnpacker();
        await expect(
          unpacker.unpackItem({ mode: 'manual', archivePath: a2, source: 'ecytt', creatorId, entryId: e2 })
        ).rejects.toBeInstanceOf(ServiceShuttingDownError);
      } finally {
        globalDrainSpy.mockRestore();
      }
    });
  });

  describe('§6.4: background timer and scheduler uncaught error hardening', () => {
    it('catches delayed restart failures in resource-catalog-updater with backoff and recovers cleanly', async () => {
      vi.useFakeTimers();
      try {
        let attempts = 0;
        let lastExitHandler: ((code: number) => void) | null = null;
        configureResourceCatalogUpdaterForTest({
          isWritable: () => true,
          getDatabasePath: () => path.join(root, 'fake.sqlite'),
          assertOpenAllowed: () => undefined,
          isDraining: () => false,
          baseRestartDelayMs: 50,
          maxRestartDelayMs: 200,
          createWorker: () => {
            attempts += 1;
            if (attempts === 2) {
              throw new Error('Simulated worker spawn failure on restart');
            }
            const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
            const fakeWorker = {
              on(event: string, fn: (...args: unknown[]) => void) {
                (handlers[event] ??= []).push(fn);
                if (event === 'exit') {
                  lastExitHandler = fn as (code: number) => void;
                }
                return fakeWorker;
              },
              once(event: string, fn: (...args: unknown[]) => void) {
                (handlers[event] ??= []).push(fn);
                return fakeWorker;
              },
              postMessage: () => {
                // Immediately fire exit so stopResourceCatalogUpdater resolves cleanly under fake timers.
                for (const fn of handlers.exit ?? []) fn(0);
              },
              terminate: vi.fn(async () => 0)
            };
            return fakeWorker as never;
          }
        });

        startResourceCatalogUpdater();
        expect(attempts).toBe(1);
        expect(lastExitHandler).toBeTruthy();

        // Simulate unexpected exit -> schedules restart #2 (which throws) -> caught & schedules backoff restart #3!
        lastExitHandler!(1);
        await vi.advanceTimersByTimeAsync(60);
        expect(attempts).toBe(2);

        // Next backoff attempt (50 * 2^1 = 100ms) succeeds without uncaught exception!
        await vi.advanceTimersByTimeAsync(110);
        expect(attempts).toBe(3);

        await stopResourceCatalogUpdater();
      } finally {
        vi.useRealTimers();
      }
    });

    it('catches upstream-scheduler tick initialization throws without unhandledRejection or overlapping runs', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        let calls = 0;
        configureUpstreamRadarSchedulerForTest({
          isWritable: () => true,
          isDraining: () => false,
          createService: () => {
            calls += 1;
            if (calls === 1) {
              throw new Error('Simulated sync init error');
            }
            return {
              listSources: () => {
                if (calls === 2) {
                  throw new Error('Simulated listSources throw');
                }
                return [];
              },
              syncSource: vi.fn(async () => ({
                source: 'ecytt',
                checkedCount: 0,
                updatedCount: 0,
                circuitOpenCount: 0,
                errorCount: 0,
                errors: []
              })) as never
            };
          }
        });

        await expect(triggerUpstreamRadarSchedulerTick()).resolves.toBeUndefined();
        await expect(triggerUpstreamRadarSchedulerTick()).resolves.toBeUndefined();
        await expect(triggerUpstreamRadarSchedulerTick()).resolves.toBeUndefined();
        expect(calls).toBe(3);
        expect(unhandled).toEqual([]);

        startUpstreamRadarScheduler();
        stopUpstreamRadarScheduler();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('P2-4: applies exponential backoff on rapid spawn-then-crash loops and awaits terminate() when postMessage throws', async () => {
      vi.useFakeTimers();
      try {
        let spawnCount = 0;
        const exitHandlers: Array<(code: number) => void> = [];
        let resolveTerminate!: (code: number) => void;
        let terminateSettled = false;

        configureResourceCatalogUpdaterForTest({
          isWritable: () => true,
          getDatabasePath: () => path.join(root, 'fake-backoff.sqlite'),
          assertOpenAllowed: () => undefined,
          isDraining: () => false,
          baseRestartDelayMs: 50,
          maxRestartDelayMs: 400,
          healthyRuntimeResetMs: 30_000,
          createWorker: () => {
            spawnCount += 1;
            const currentSpawn = spawnCount;
            const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
            const fakeWorker = {
              on(event: string, fn: (...args: unknown[]) => void) {
                (handlers[event] ??= []).push(fn);
                if (event === 'exit') {
                  exitHandlers.push(fn as (code: number) => void);
                }
                return fakeWorker;
              },
              once(event: string, fn: (...args: unknown[]) => void) {
                (handlers[event] ??= []).push(fn);
                return fakeWorker;
              },
              postMessage: () => {
                if (currentSpawn === 3) {
                  throw new Error('Worker port already closed');
                }
                for (const fn of handlers.exit ?? []) fn(0);
              },
              terminate: vi.fn(
                () =>
                  new Promise<number>((resolve) => {
                    resolveTerminate = (code: number) => {
                      terminateSettled = true;
                      resolve(code);
                    };
                  })
              )
            };
            return fakeWorker as never;
          }
        });

        startResourceCatalogUpdater();
        expect(spawnCount).toBe(1);

        // Crash #1 immediately -> 1st retry after 50ms (50 * 2^0)
        exitHandlers[0]!(1);
        await vi.advanceTimersByTimeAsync(45);
        expect(spawnCount).toBe(1);
        await vi.advanceTimersByTimeAsync(10);
        expect(spawnCount).toBe(2);

        // Crash #2 immediately -> 2nd retry MUST back off to 100ms (50 * 2^1), NOT 50ms!
        exitHandlers[1]!(1);
        await vi.advanceTimersByTimeAsync(60);
        expect(spawnCount).toBe(2);
        await vi.advanceTimersByTimeAsync(50);
        expect(spawnCount).toBe(3);

        // On spawn #3, postMessage('stop') throws -> stopResourceCatalogUpdater MUST await terminate()!
        let stopResolved = false;
        const stopPromise = stopResourceCatalogUpdater().then(() => {
          stopResolved = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(stopResolved).toBe(false);
        expect(terminateSettled).toBe(false);

        resolveTerminate(0);
        await stopPromise;
        expect(stopResolved).toBe(true);
        expect(terminateSettled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Round 2 hardening: P1-4, P1-5, P2-1, P2-2, P2-3 & P3', () => {
    function seedStagingTaskForUnpack(entryId: number, archiveName: string): { batchId: string; taskId: number } {
      const now = new Date().toISOString();
      const batchId = `batch-r2-${entryId}`;
      db.prepare(
        `INSERT INTO upstream_staging_batches (
           id, cloud_root_path, topology_mode, local_unpack_inbox_root, status, created_at, updated_at
         ) VALUES (?, '/cos待入库总汇', 'batch_flat_source', ?, 'downloaded', ?, ?)`
      ).run(batchId, unpackInboxRoot, now, now);
      const taskId = Number(
        db
          .prepare(
            `INSERT INTO upstream_staging_tasks (
               batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
               expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9101', ?, ?, 'ecytt__Stage1Creator', 'downloaded', ?, ?)`
          )
          .run(batchId, subscriptionId, entryId, creatorId, entrySeq, archiveName, now, now).lastInsertRowid
      );
      return { batchId, taskId };
    }

    it('P1-4: Breakpoint 2b (needs_review) marks staging task failed (NOT downloaded) in both catch and recoverInterruptedJobs', async () => {
      const entryId = insertEntry('StagingNeedsReviewCatch');
      const { batchId, taskId } = seedStagingTaskForUnpack(entryId, 'p14-catch.7z');
      const batchDir = path.join(unpackInboxRoot, batchId, 'ecytt__Stage1Creator');
      await fs.mkdir(batchDir, { recursive: true });
      const archivePath = path.join(batchDir, 'p14-catch.7z');
      await fs.writeFile(archivePath, Buffer.concat([VALID_7Z_MAGIC, Buffer.from('p14-catch-data')]));

      const targetWorkDir = path.join(waitingRoot, 'Stage1Creator', 'NO.p14-catch Set');
      const realRename = fs.rename.bind(fs);
      let intercepted = false;
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (!intercepted && path.normalize(String(newPath)).toLowerCase() === path.normalize(targetWorkDir).toLowerCase()) {
          intercepted = true;
          // Create a conflicting DIFFERENT directory at targetWorkDir and fail rename so Breakpoint 2b triggers!
          await fs.mkdir(targetWorkDir, { recursive: true });
          await fs.writeFile(path.join(targetWorkDir, 'unrelated.jpg'), 'foreign-content');
          throw new Error('Simulated rename conflict after publishIntent');
        }
        return realRename(oldPath, newPath);
      });

      const unpacker = createUnpacker();
      await expect(
        unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskId, archivePath })
      ).rejects.toMatchObject({ status: 409, code: 'UNPACK_PUBLISH_NEEDS_REVIEW' });
      renameSpy.mockRestore();

      const taskAfterCatch = db
        .prepare('SELECT status, last_error FROM upstream_staging_tasks WHERE id = ?')
        .get(taskId) as { status: string; last_error: string | null };
      expect(taskAfterCatch.status).toBe('failed');
      expect(taskAfterCatch.last_error).toContain('目录身份或文件清单');
      const jobAfterCatch = db
        .prepare('SELECT id, status, error_code FROM upstream_unpack_jobs WHERE staging_task_id = ?')
        .get(taskId) as { id: number; status: string; error_code: string };
      expect(jobAfterCatch.status).toBe('failed');
      expect(jobAfterCatch.error_code).toBe('UNPACK_PUBLISH_NEEDS_REVIEW');
      // publishIntent is preserved for forensic/manual review!
      expect(readUpstreamUnpackRuntimeProof(db, jobAfterCatch.id)?.publishIntent).not.toBeNull();
      // Foreign target directory untouched!
      expect(await fs.readFile(path.join(targetWorkDir, 'unrelated.jpg'), 'utf8')).toBe('foreign-content');

      // Part B: Startup recoverInterruptedJobs with mode='staging' Breakpoint 2b MUST ALSO mark staging task 'failed' (NOT 'downloaded')!
      const entryId2 = insertEntry('StagingNeedsReviewStartup');
      const { taskId: taskId2 } = seedStagingTaskForUnpack(entryId2, 'p14-startup.7z');
      const now = new Date().toISOString();
      db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacking', updated_at = ? WHERE id = ?").run(now, taskId2);
      const jobId2 = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               staging_task_id, subscription_id, entry_id, creator_id, source,
               source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
               status, cleanup_status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', ?, 'p14-startup.7z', 64, 1700000000000, 'sha-p14-2', 'unpacking', 'not_ready', ?, ?)`
          )
          .run(taskId2, subscriptionId, entryId2, creatorId, path.join(unpackInboxRoot, 'p14-startup.7z'), now, now)
          .lastInsertRowid
      );
      const conflictDir2 = path.join(waitingRoot, 'Stage1Creator', 'NO.p14-startup Set');
      await fs.mkdir(conflictDir2, { recursive: true });
      await fs.writeFile(path.join(conflictDir2, 'other.jpg'), 'other');
      const canonicalWait = await fs.realpath(waitingRoot);
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: jobId2,
        workdirProof: null,
        publishIntent: {
          version: 1,
          unpackJobId: jobId2,
          creatorId,
          targetVolumeId: 1,
          waitingRoot: canonicalWait,
          waitingRootKey: computeWaitingRootKey(canonicalWait),
          waitingParentName: 'Stage1Creator',
          waitingWorkDirName: 'NO.p14-startup Set',
          sourceDirDev: '999999',
          sourceDirIno: '888888',
          sourceDirMtimeNs: '1',
          fileCount: 1,
          totalBytes: 128,
          manifestDigest: 'a'.repeat(64),
          preparedAt: now
        }
      });

      const recovery = await unpacker.recoverInterruptedJobs();
      expect(recovery.needsReviewJobIds).toContain(jobId2);
      const taskAfterRecover = db
        .prepare('SELECT status, last_error FROM upstream_staging_tasks WHERE id = ?')
        .get(taskId2) as { status: string; last_error: string | null };
      expect(taskAfterRecover.status).toBe('failed');
      expect(taskAfterRecover.last_error).not.toContain('可重新扫描并解包');
      expect(readUpstreamUnpackRuntimeProof(db, jobId2)?.publishIntent).not.toBeNull();
    });

    it('P1-5: offline waiting volume (waitingRoot or waitingParentDir ENOENT) during recoverInterruptedJobs never returns not_moved or destroys publishIntent', async () => {
      const entryId = insertEntry('OfflineWaitingVol');
      const { taskId } = seedStagingTaskForUnpack(entryId, 'p15-offline.7z');
      const now = new Date().toISOString();
      db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacking', updated_at = ? WHERE id = ?").run(now, taskId);
      const jobId = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               staging_task_id, subscription_id, entry_id, creator_id, source,
               source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
               status, cleanup_status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', ?, 'p15-offline.7z', 64, 1700000000000, 'sha-p15', 'unpacking', 'not_ready', ?, ?)`
          )
          .run(taskId, subscriptionId, entryId, creatorId, path.join(unpackInboxRoot, 'p15-offline.7z'), now, now)
          .lastInsertRowid
      );

      const offlineWaitingRoot = path.join(root, 'detached-usb-waiting-root-enoent');
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: jobId,
        workdirProof: null,
        publishIntent: {
          version: 1,
          unpackJobId: jobId,
          creatorId,
          targetVolumeId: 1,
          waitingRoot: offlineWaitingRoot,
          waitingRootKey: computeWaitingRootKey(offlineWaitingRoot),
          waitingParentName: 'Stage1Creator',
          waitingWorkDirName: 'NO.p15 Offline Set',
          sourceDirDev: '1',
          sourceDirIno: '2',
          sourceDirMtimeNs: '3',
          fileCount: 2,
          totalBytes: 512,
          manifestDigest: 'b'.repeat(64),
          preparedAt: now
        }
      });

      const unpacker = createUnpacker();
      const recovery = await unpacker.recoverInterruptedJobs();
      expect(recovery.needsReviewJobIds).toContain(jobId);

      const job = unpacker.getJob(jobId)!;
      expect(job.status).toBe('failed');
      expect(job.errorCode).toBe('UNPACK_PUBLISH_NEEDS_REVIEW');
      // publishIntent MUST remain preserved intact!
      const persistedProof = readUpstreamUnpackRuntimeProof(db, jobId);
      expect(persistedProof?.publishIntent?.waitingWorkDirName).toBe('NO.p15 Offline Set');
      // Linked staging task MUST be 'failed' (not reverted to 'downloaded')!
      const task = db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(taskId) as { status: string };
      expect(task.status).toBe('failed');
    });

    it('P2-1 & P2-2: dismissStaleUnpackedJob permits dismissing provenance-less/replaced-inode dirs and fails closed on symlink/non-dir waitingRoot or parent', async () => {
      const archivePath = await writeArchive('p21-stale.7z');
      const entryId = insertEntry('P21Stale');
      const unpacker = createUnpacker();
      const job = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });
      const targetDir = path.join(waitingRoot, job.waitingParentName!, job.waitingWorkDirName!);

      // Healthy provenance-matched directory is STILL blocked by WAITING_TARGET_STILL_PRESENT.
      expect(() => unpacker.dismissStaleUnpackedJob(job.id)).toThrow(/WAITING_TARGET_STILL_PRESENT/);

      // P2-2: Non-directory parent fails closed with WAITING_TARGET_UNREADABLE (never silently dismisses).
      const parentDir = path.join(waitingRoot, job.waitingParentName!);
      const realLstat = fsSync.lstatSync.bind(fsSync);
      const nonDirParentSpy = vi.spyOn(fsSync, 'lstatSync').mockImplementation(((p: Parameters<typeof fsSync.lstatSync>[0], opts?: Parameters<typeof fsSync.lstatSync>[1]) => {
        if (path.normalize(String(p)).toLowerCase() === path.normalize(parentDir).toLowerCase()) {
          return {
            isSymbolicLink: () => true,
            isDirectory: () => false
          } as unknown as fsSync.BigIntStats;
        }
        return realLstat(p, opts);
      }) as typeof fsSync.lstatSync);
      expect(() => unpacker.dismissStaleUnpackedJob(job.id)).toThrow(/WAITING_TARGET_UNREADABLE/);
      nonDirParentSpy.mockRestore();

      // P2-1: Replace targetDir with a freshly created different-inode directory (same name) ->
      // LocalAdmissionWebService marks it stale AND HTTP POST /dismiss-stale MUST succeed (200)!
      // Create the replacement directory BEFORE deleting the old targetDir (holding the old inode
      // aside until swap completes) so Linux ext4/tmpfs cannot immediately reuse the freed inode.
      const oldStat = await fs.lstat(targetDir, { bigint: true });
      const oldAsideDir = `${targetDir}.old-inode-hold`;
      const replacementDir = `${targetDir}.replacement`;
      await fs.mkdir(replacementDir, { recursive: true });
      await fs.writeFile(path.join(replacementDir, 'replaced.jpg'), 'different-content');
      await fs.rename(targetDir, oldAsideDir);
      await fs.rename(replacementDir, targetDir);
      const newStat = await fs.lstat(targetDir, { bigint: true });
      expect(newStat.ino).not.toBe(oldStat.ino);
      await fs.rm(oldAsideDir, { recursive: true, force: true });
      const app = createTestRadarApp(buildUnpackerOptions());
      const res = await requestTestApp(app, 'POST', `/api/admin/upstream-radar/unpack/jobs/${job.id}/dismiss-stale`, {}, {
        reason: '同目录名已被其他文件替换'
      });
      expect(res.status).toBe(200);
      expect(res.body.job.status).toBe('cancelled');
      expect(res.body.job.errorCode).toBe('STALE_UNPACK_DISMISSED');
    });

    it('P2-3: aborts pre-transaction unpack and mid-stream sha256File cleanly with AbortSignal & maps ProcessAbortedError to 503 UNPACK_INTERRUPTED', async () => {
      const archivePath = await writeArchive('p23-abort.7z');
      const entryId = insertEntry('P23Abort');
      const unpacker = createUnpacker();

      // 1. Direct pre-tx abort with ServiceShuttingDownError reason throws ServiceShuttingDownError (even when global coordinator not draining)
      const shutdownAbort = new AbortController();
      shutdownAbort.abort(new ServiceShuttingDownError('custom shutdown reason'));
      await expect(
        unpacker.unpackItem(
          { mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId },
          { signal: shutdownAbort.signal }
        )
      ).rejects.toBeInstanceOf(ServiceShuttingDownError);

      // 2. sha256File hashes real files accurately and aborts mid-stream by destroying the underlying stream immediately
      const expectedDigest = createHash('sha256')
        .update(await fs.readFile(archivePath))
        .digest('hex')
        .toUpperCase();
      expect(await sha256File(archivePath)).toBe(expectedDigest);

      const { ProcessAbortedError } = await import('../src/utils/run-process.js');
      const streamAbort = new AbortController();
      let destroyCalls = 0;
      const midStreamPromise = sha256File(archivePath, streamAbort.signal, {
        createStream: (() => {
          const fakeStream = new Readable({
            read() {
              // Wait until aborted mid-stream after emitting first chunk.
            }
          });
          const origDestroy = fakeStream.destroy.bind(fakeStream);
          fakeStream.destroy = ((err?: Error) => {
            destroyCalls += 1;
            return origDestroy(err);
          }) as typeof fakeStream.destroy;
          setImmediate(() => {
            fakeStream.push(Buffer.from('chunk-1'));
            streamAbort.abort(new Error('client_disconnected'));
          });
          return fakeStream;
        }) as unknown as typeof fsSync.createReadStream
      });
      await expect(midStreamPromise).rejects.toBeInstanceOf(ProcessAbortedError);
      expect(destroyCalls).toBe(1);

      const shutdownStreamAbort = new AbortController();
      const shutdownStreamPromise = sha256File(archivePath, shutdownStreamAbort.signal, {
        createStream: (() => {
          const fakeStream = new Readable({ read() {} });
          setImmediate(() => {
            shutdownStreamAbort.abort(new ServiceShuttingDownError('draining during hash'));
          });
          return fakeStream;
        }) as unknown as typeof fsSync.createReadStream
      });
      await expect(shutdownStreamPromise).rejects.toBeInstanceOf(ServiceShuttingDownError);

      // 3. Client abort during pre-tx waitWithAbort throws ProcessAbortedError, and route error middleware maps it to 503 UNPACK_INTERRUPTED (NOT 500)!
      const throwingOpts = buildUnpackerOptions({
        sleepFn: async () => {
          throw new ProcessAbortedError('Simulated pre-tx client abort');
        }
      });
      new SafeArchiveUnpacker({ db, ...throwingOpts }).saveSettings({ unpackInboxRoot, fileStableSeconds: 60 });
      const app = createTestRadarApp(throwingOpts);

      const singleRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/unpack/execute', {}, {
        mode: 'manual',
        archivePath,
        source: 'ecytt',
        creatorId,
        entryId
      });
      expect(singleRes.status).toBe(503);
      expect(singleRes.body.code).toBe('UNPACK_INTERRUPTED');

      const batchRes = await requestTestApp(app, 'POST', '/api/admin/upstream-radar/unpack/execute-batch', {}, {
        items: [{ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId }]
      });
      expect(batchRes.status).toBe(200);
      expect(batchRes.body.results[0].code).toBe('UNPACK_INTERRUPTED');
    });

    it('prioritizes older active batches for the workspace before applying the history limit', () => {
      const insert = db.prepare(`INSERT INTO upstream_staging_batches (
        id, cloud_root_path, topology_mode, local_unpack_inbox_root, status, created_at, updated_at
      ) VALUES (?, '/test', 'batch_flat_source', ?, ?, ?, ?)`);
      for (const [id, status, created] of [['old', 'open', '2026-01-01'], ['recent', 'completed', '2026-01-02']] as const) {
        insert.run(id, unpackInboxRoot, status, created, created);
      }
      const staging = new UpstreamStagingService(db);
      expect(staging.listBatches({ limit: 1 }).map(b => b.id)).toEqual(['recent']);
      expect(staging.listBatches({ limit: 1, activeFirst: true }).map(b => b.id)).toEqual(['old']);
      expect(staging.listBatches({ limit: 1, activeFirst: true, status: 'completed' }).map(b => b.id)).toEqual(['recent']);
    });

    it('G03 residual: listBatches() and retryTasks() protect staged_at IS NOT NULL and UNPACK_PUBLISH_NEEDS_REVIEW failed tasks from reset', () => {
      const now = new Date().toISOString();
      const batchId = 'batch-g03-retry-guard';
      db.prepare(
        `INSERT INTO upstream_staging_batches (
           id, cloud_root_path, topology_mode, local_unpack_inbox_root, status, created_at, updated_at
         ) VALUES (?, '/cos待入库总汇', 'batch_flat_source', ?, 'open', ?, ?)`
      ).run(batchId, unpackInboxRoot, now, now);

      const eCloudFail = insertEntry('CloudFailRetryable');
      const eStagedFail = insertEntry('PostStagingFailed');
      const eNeedsReview = insertEntry('UnpackPublishNeedsReview');

      const insertTask = (entryId: number, filename: string, stagedAt: string | null, lastError: string) =>
        Number(
          db
            .prepare(
              `INSERT INTO upstream_staging_tasks (
                 batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
                 expected_remote_filename, cloud_target_relative_dir, status, staged_at, last_error, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9101', ?, ?, 'ecytt__Stage1Creator', 'failed', ?, ?, ?, ?)`
            )
            .run(batchId, subscriptionId, entryId, creatorId, entrySeq, filename, stagedAt, lastError, now, now)
            .lastInsertRowid
        );

      const cloudFailTaskId = insertTask(eCloudFail, 'cloud-fail.7z', null, 'CLOUD_TIMEOUT');
      const stagedFailTaskId = insertTask(eStagedFail, 'staged-fail.7z', now, 'STAGED_THEN_FAILED_REASON');
      // Even if staged_at is NULL, an unresolved UNPACK_PUBLISH_NEEDS_REVIEW latest unpack job MUST protect the task.
      const needsReviewTaskId = insertTask(eNeedsReview, 'needs-review.7z', null, 'WAITING_TARGET_CONFLICT_REASON');
      db.prepare(
        `INSERT INTO upstream_unpack_jobs (
           staging_task_id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           status, cleanup_status, error_code, error_detail, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'ecytt', ?, 'needs-review.7z', 64, 1700000000000, 'sha-nr', 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'WAITING_TARGET_CONFLICT_REASON', ?, ?)`
      ).run(needsReviewTaskId, subscriptionId, eNeedsReview, creatorId, path.join(unpackInboxRoot, 'needs-review.7z'), now, now);

      const staging = new UpstreamStagingService(db);
      const batchView = staging.getBatch(batchId)!;
      expect(batchView.counts.failed).toBe(3);
      expect(batchView.counts.retryableFailed).toBe(1);
      expect(batchView.counts.postTransferFailed).toBe(1);
      expect(batchView.counts.publishReviewFailed).toBe(1);
      expect(batchView.attentionTasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: stagedFailTaskId, failureStage: 'after_transfer' }),
        expect.objectContaining({ taskId: needsReviewTaskId, failureStage: 'publish_review' })
      ]));

      const retried = staging.retryTasks({ batchId });
      expect(retried.retriedCount).toBe(1);
      expect(retried.retriedFailedCount).toBe(1);
      expect(retried.retriedTaskIds).toEqual([cloudFailTaskId]);
      expect(retried.skippedPostStagingCount).toBe(2);
      expect(retried.skippedPostStagingTaskIds).toEqual([stagedFailTaskId, needsReviewTaskId]);
      expect(retried.skippedTaskIds).toEqual([stagedFailTaskId, needsReviewTaskId]);

      const rows = db
        .prepare('SELECT id, status, last_error FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
        .all(batchId) as Array<{ id: number; status: string; last_error: string | null }>;
      expect(rows).toEqual([
        { id: cloudFailTaskId, status: 'pending', last_error: null },
        { id: stagedFailTaskId, status: 'failed', last_error: 'STAGED_THEN_FAILED_REASON' },
        { id: needsReviewTaskId, status: 'failed', last_error: 'WAITING_TARGET_CONFLICT_REASON' }
      ]);
    });

    it('P3: acknowledgeCleanupFailure clears runtime_proof key in app_settings', async () => {
      const now = new Date().toISOString();
      const jobId = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               creator_id, source, source_archive_path, source_archive_name, source_archive_size,
               source_archive_mtime, source_archive_sha256, status, cleanup_status, cleanup_error, created_at, updated_at
             ) VALUES (?, 'ecytt', ?, 'ack.7z', 16, 1700000000000, 'sha-ack', 'ingested', 'failed', 'err', ?, ?)`
          )
          .run(creatorId, path.join(unpackInboxRoot, 'ack.7z'), now, now).lastInsertRowid
      );
      const workDir = path.join(processingRoot, `unpack-${jobId}`);
      await fs.mkdir(workDir, { recursive: true });
      const proof = await captureOwnedWorkDirProof({ unpackJobId: jobId, processingRoot, workDirPath: workDir });
      writeUpstreamUnpackRuntimeProof(db, { version: 1, unpackJobId: jobId, workdirProof: proof, publishIntent: null });
      expect(readUpstreamUnpackRuntimeProof(db, jobId)).not.toBeNull();

      const unpacker = createUnpacker();
      const acked = unpacker.acknowledgeCleanupFailure(jobId);
      expect(acked.cleanupStatus).toBe('recycled');
      expect(readUpstreamUnpackRuntimeProof(db, jobId)).toBeNull();
    });
  });

  describe('Post-PR71 P1-01 + M-01: cleanup retry/ack mutual exclusion, Target 1/2 re-checks, and non-swallowed abort errors', () => {
    async function seedIngestedFailedCleanupJob(name: string, withWorkdir = true) {
      const archivePath = await writeArchive(name);
      const entryId = insertEntry(name);
      const unpacker = createUnpacker();
      const job = await unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId });
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'ingested', cleanup_status = 'failed', cleanup_error = 'prior transient error', updated_at = ?
         WHERE id = ?`
      ).run(now, job.id);
      let workDir: string | null = null;
      if (withWorkdir) {
        workDir = path.join(processingRoot, `unpack-${job.id}`);
        await fs.mkdir(workDir, { recursive: true });
        await fs.writeFile(path.join(workDir, 'residual.tmp'), 'residual');
        const proof = await captureOwnedWorkDirProof({ unpackJobId: job.id, processingRoot, workDirPath: workDir });
        writeUpstreamUnpackRuntimeProof(db, {
          version: 1,
          unpackJobId: job.id,
          workdirProof: proof,
          publishIntent: null
        });
      }
      return { job, archivePath, workDir };
    }

    it('rejects concurrent acknowledgeCleanupFailure with 409 CLEANUP_IN_FLIGHT, prevents recycle after prior ack or mid-hash flip (Target 1 & 2), and deduplicates concurrent retries', async () => {
      // 1. Acknowledge FIRST -> subsequent retry returns recycled with 0 recycler calls
      const first = await seedIngestedFailedCleanupJob('p101-ack-first.7z', true);
      const recycleSpy1 = vi.fn(async () => undefined);
      const unpacker1 = createUnpacker({ recycler: { recycle: recycleSpy1 } });
      expect(unpacker1.acknowledgeCleanupFailure(first.job.id).cleanupStatus).toBe('recycled');
      const retryAfterAck = await unpacker1.recycleCompletedJobSource(first.job.id);
      expect(retryAfterAck.cleanupStatus).toBe('recycled');
      expect(recycleSpy1).toHaveBeenCalledTimes(0);

      // 2. Retry in-flight during hash: concurrent acknowledgeCleanupFailure MUST reject 409 CLEANUP_IN_FLIGHT;
      //    duplicate retry deduplicates onto same in-flight promise (single recycle per target).
      const second = await seedIngestedFailedCleanupJob('p101-concurrent-ack.7z', true);
      let enteredOpen!: () => void;
      const openReached = new Promise<void>((resolve) => {
        enteredOpen = resolve;
      });
      let releaseOpen!: () => void;
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const realOpen = fs.open.bind(fs);
      let blockedOnce = false;
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
        if (!blockedOnce && path.normalize(String(p)).toLowerCase() === path.normalize(second.archivePath).toLowerCase()) {
          blockedOnce = true;
          enteredOpen();
          await openGate;
        }
        return realOpen(p, flags, mode);
      });
      const recycleSpy2 = vi.fn(async () => undefined);
      const unpacker2a = createUnpacker({ recycler: { recycle: recycleSpy2 } });
      const unpacker2b = createUnpacker({ recycler: { recycle: recycleSpy2 } });
      try {
        const retryA = unpacker2a.recycleCompletedJobSource(second.job.id);
        await openReached;
        // Another unpacker instance on the same DB sees inFlightCleanups -> 409 CLEANUP_IN_FLIGHT!
        let ackErr: unknown = null;
        try {
          unpacker2b.acknowledgeCleanupFailure(second.job.id);
        } catch (err) {
          ackErr = err;
        }
        expect(ackErr).toMatchObject({ status: 409, code: 'CLEANUP_IN_FLIGHT' });
        // Duplicate retry deduplicates onto the exact same in-flight run (only 1 recycle per target, NOT 2x!)
        const retryB = unpacker2b.recycleCompletedJobSource(second.job.id);
        releaseOpen();
        const [resA, resB] = await Promise.all([retryA, retryB]);
        expect(resA.cleanupStatus).toBe('recycled');
        expect(resB).toEqual(resA);
        // Target 1 (archive) + Target 2 (residual workdir) each recycled exactly once
        expect(recycleSpy2).toHaveBeenCalledTimes(2);
      } finally {
        openSpy.mockRestore();
      }

      // 3. Defense-in-depth: if DB cleanup_status flips to 'recycled' (and runtime_proof deleted) mid-hash,
      //    NEITHER Target 1 NOR Target 2 may call recycler.recycle!
      const third = await seedIngestedFailedCleanupJob('p101-mid-hash-flip.7z', true);
      let enteredThird!: () => void;
      const thirdReached = new Promise<void>((resolve) => {
        enteredThird = resolve;
      });
      let releaseThird!: () => void;
      const thirdGate = new Promise<void>((resolve) => {
        releaseThird = resolve;
      });
      let thirdBlocked = false;
      const openSpy3 = vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
        if (!thirdBlocked && path.normalize(String(p)).toLowerCase() === path.normalize(third.archivePath).toLowerCase()) {
          thirdBlocked = true;
          enteredThird();
          await thirdGate;
        }
        return realOpen(p, flags, mode);
      });
      const recycleSpy3 = vi.fn(async () => undefined);
      const unpacker3 = createUnpacker({ recycler: { recycle: recycleSpy3 } });
      try {
        const retry3 = unpacker3.recycleCompletedJobSource(third.job.id);
        await thirdReached;
        db.prepare("UPDATE upstream_unpack_jobs SET cleanup_status = 'recycled', cleanup_error = 'MANUAL_CLEANUP_ACKNOWLEDGED: kept' WHERE id = ?").run(
          third.job.id
        );
        db.prepare('DELETE FROM app_settings WHERE key = ?').run(`upstream_unpack.runtime_proof.v1:${third.job.id}`);
        releaseThird();
        const result3 = await retry3;
        expect(result3.cleanupStatus).toBe('recycled');
        expect(recycleSpy3).toHaveBeenCalledTimes(0);
      } finally {
        openSpy3.mockRestore();
      }
    });

    it('M-01: aborts sha256FileFromHandle and rethrows ServiceShuttingDownError/ProcessAbortedError without writing cleanup_status=failed (Target 1 and Target 2)', async () => {
      // Case A: Abort mid-hash in Target 1 -> rejects with ProcessAbortedError, 0 recycle calls, cleanup_status stays 'pending'
      const caseA = await seedIngestedFailedCleanupJob('m01-abort-hash.7z', true);
      db.prepare("UPDATE upstream_unpack_jobs SET cleanup_status = 'pending', cleanup_error = NULL WHERE id = ?").run(caseA.job.id);
      const controllerA = new AbortController();
      const realOpen = fs.open.bind(fs);
      const openSpyA = vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        if (path.normalize(String(p)).toLowerCase() === path.normalize(caseA.archivePath).toLowerCase()) {
          const origRead = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation((async (...args: Parameters<typeof origRead>) => {
            controllerA.abort(new Error('Client aborted during hash'));
            return origRead(...args);
          }) as typeof origRead);
        }
        return handle;
      });
      const recycleSpyA = vi.fn(async () => undefined);
      const unpackerA = createUnpacker({ recycler: { recycle: recycleSpyA } });
      try {
        await expect(
          unpackerA.recycleCompletedJobSource(caseA.job.id, { signal: controllerA.signal })
        ).rejects.toBeInstanceOf(ProcessAbortedError);
        expect(recycleSpyA).toHaveBeenCalledTimes(0);
        const rowA = db
          .prepare('SELECT cleanup_status, cleanup_error FROM upstream_unpack_jobs WHERE id = ?')
          .get(caseA.job.id) as { cleanup_status: string; cleanup_error: string | null };
        expect(rowA).toEqual({ cleanup_status: 'pending', cleanup_error: null });
      } finally {
        openSpyA.mockRestore();
      }

      // Case B: Shutdown starts right after Target 1 succeeds -> Target 1 checkpoint persisted,
      // Target 2 throws ServiceShuttingDownError (NOT swallowed), Target 2 NOT recycled, cleanup_status NOT set to 'failed'!
      const caseB = await seedIngestedFailedCleanupJob('m01-shutdown-before-t2.7z', true);
      db.prepare("UPDATE upstream_unpack_jobs SET cleanup_status = 'pending', cleanup_error = NULL WHERE id = ?").run(caseB.job.id);
      const controllerB = new AbortController();
      const recycleSpyB = vi.fn(async () => {
        controllerB.abort(new ServiceShuttingDownError('Graceful shutdown during cleanup'));
      });
      const unpackerB = createUnpacker({ recycler: { recycle: recycleSpyB } });
      await expect(
        unpackerB.recycleCompletedJobSource(caseB.job.id, { signal: controllerB.signal })
      ).rejects.toBeInstanceOf(ServiceShuttingDownError);
      // Only Target 1 ran; Target 2 was blocked by throwIfAborted and rethrown!
      expect(recycleSpyB).toHaveBeenCalledTimes(1);
      const rowB = db
        .prepare('SELECT cleanup_status, cleanup_error FROM upstream_unpack_jobs WHERE id = ?')
        .get(caseB.job.id) as { cleanup_status: string; cleanup_error: string | null };
      expect(rowB.cleanup_status).toBe('pending');
      expect(rowB.cleanup_error).toContain('[cleanup_targets:source=recycled,processing=pending]');
    });
  });

  describe('Post-PR71 E02 + M-05(cancel): UNPACK_PUBLISH_NEEDS_REVIEW convergence & anti-bypass guards', () => {
    it('blocks scanInbox manual demotion, manual unpack bypass, and cancelTasks/cancelBatch evidence wipe; converges cleanly once waiting volume returns online', async () => {
      const now = new Date().toISOString();
      const batchId = 'batch-e02-20261217';
      const batchDir = path.join(unpackInboxRoot, batchId, 'ecytt__Stage1Creator');
      await fs.mkdir(batchDir, { recursive: true });
      const archivePath = path.join(batchDir, '001.7z');
      await fs.writeFile(archivePath, Buffer.concat([VALID_7Z_MAGIC, Buffer.from('e02-archive-payload')]));
      const entryId = insertEntry('E02Review');

      db.prepare(
        `INSERT INTO upstream_staging_batches (id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at)
         VALUES (?, '/cos', 'batch_flat_source', ?, 50, 'downloaded', ?, ?)`
      ).run(batchId, unpackInboxRoot, now, now);
      const taskId = Number(
        db
          .prepare(
            `INSERT INTO upstream_staging_tasks (
               batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
               expected_remote_filename, cloud_target_relative_dir, status, claimed_by, claimed_at, intent_token, intent_at, staged_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9101', 1, '001.7z', 'ecytt__Stage1Creator', 'downloaded', 'worker-e02', ?, 'intent-e02', ?, ?, ?, ?)`
          )
          .run(batchId, subscriptionId, entryId, creatorId, now, now, now, now, now).lastInsertRowid
      );

      // Run a real staging unpack first to obtain exact real provenance & target dir, then simulate offline waiting volume crash.
      const unpacker = createUnpacker();
      const job = await unpacker.unpackItem({ mode: 'staging', stagingTaskId: taskId, archivePath });
      const prov = readUpstreamUnpackProvenance(db, job.id)!;
      const targetDir = path.join(waitingRoot, job.waitingParentName!, job.waitingWorkDirName!);
      const targetStat = await fs.lstat(targetDir, { bigint: true });
      const publishIntent = {
        version: 1 as const,
        unpackJobId: job.id,
        creatorId,
        targetVolumeId: prov.targetVolumeId,
        waitingRoot,
        waitingRootKey: prov.waitingRootKey,
        waitingParentName: job.waitingParentName!,
        waitingWorkDirName: job.waitingWorkDirName!,
        sourceDirDev: prov.dirDev,
        sourceDirIno: prov.dirIno,
        sourceDirMtimeNs: String(targetStat.mtimeNs),
        fileCount: prov.fileCount,
        totalBytes: prov.totalBytes,
        manifestDigest: prov.manifestDigest,
        preparedAt: now
      };

      // Simulate waiting volume offline during Boot #1 recovery (move waitingRoot aside temporarily)
      const offlineWaitingRoot = `${waitingRoot}-offline-sim`;
      await fs.rename(waitingRoot, offlineWaitingRoot);
      try {
        db.prepare('DELETE FROM app_settings WHERE key = ?').run(`upstream_unpack.provenance.v1:${job.id}`);
        db.prepare(
          "UPDATE upstream_unpack_jobs SET status = 'unpacking', waiting_parent_name = NULL, waiting_work_dir_name = NULL WHERE id = ?"
        ).run(job.id);
        db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacking' WHERE id = ?").run(taskId);
        writeUpstreamUnpackRuntimeProof(db, {
          version: 1,
          unpackJobId: job.id,
          workdirProof: null,
          publishIntent
        });

        const boot1 = await unpacker.recoverInterruptedJobs();
        expect(boot1.needsReviewJobIds).toEqual([job.id]);
        expect(readUpstreamUnpackRuntimeProof(db, job.id)?.publishIntent).toBeTruthy();

        // Repeated recovery while still offline is an idempotent no-op
        const boot1Repeat = await unpacker.recoverInterruptedJobs();
        expect(boot1Repeat.recoveredJobCount).toBe(0);
        expect(readUpstreamUnpackRuntimeProof(db, job.id)?.publishIntent).toBeTruthy();

        // E02 anti-bypass 1: scanInbox MUST NOT demote archive into manualItems or stagingItems!
        const scanned = await unpacker.scanInbox();
        expect(scanned.stagingItems).toEqual([]);
        expect(scanned.manualItems).toEqual([]);
        expect(scanned.ignoredItems).toContainEqual(
          expect.objectContaining({ reason: 'publish_needs_review' })
        );

        // E02 anti-bypass 2: executeUnpackItem(manual) MUST reject with 409 UNPACK_PUBLISH_NEEDS_REVIEW!
        // Restore waitingRoot momentarily only isn't needed — executeUnpackItem fails before waitRoot? wait: check order!
        // Actually validateUnpackPaths runs before tx, so test manual bypass once waitingRoot is back online with conflict below,
        // and test M-05 cancelTasks + cancelBatch right now!
        const staging = new UpstreamStagingService(db);
        expect(() => staging.cancelTasks({ taskIds: [taskId] })).toThrow(/UNPACK_PUBLISH_NEEDS_REVIEW/);
        const batchCancel = staging.cancelBatch(batchId, { expectedVersion: staging.getBatch(batchId)!.cancelVersion });
        expect(batchCancel.cancelledTaskCount).toBe(0);
        expect(batchCancel.skippedNeedsReviewTaskIds).toEqual([taskId]);
        expect(batchCancel.batch.status).not.toBe('cancelled');
        const preservedTask = db
          .prepare('SELECT status, claimed_by, intent_token, staged_at FROM upstream_staging_tasks WHERE id = ?')
          .get(taskId) as { status: string; claimed_by: string | null; intent_token: string | null; staged_at: string | null };
        expect(preservedTask).toEqual({
          status: 'failed',
          claimed_by: 'worker-e02',
          intent_token: 'intent-e02',
          staged_at: now
        });
      } finally {
        await fs.rename(offlineWaitingRoot, waitingRoot);
      }

      // Now waiting volume is online: first verify manual unpack bypass is STILL blocked while job is UNPACK_PUBLISH_NEEDS_REVIEW!
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId })
      ).rejects.toMatchObject({ status: 409, code: 'UNPACK_PUBLISH_NEEDS_REVIEW' });

      // Boot #2 with volume online & intact target -> automatically converges to unpacked + restores provenance & staging task!
      const boot2 = await unpacker.recoverInterruptedJobs();
      expect(boot2.recoveredJobIds).toEqual([job.id]);
      expect(boot2.resumedPublishedJobIds).toEqual([job.id]);
      expect(readUpstreamUnpackProvenance(db, job.id)).toBeTruthy();
      expect(readUpstreamUnpackRuntimeProof(db, job.id)?.publishIntent ?? null).toBeNull();
      expect(db.prepare('SELECT status, error_code FROM upstream_unpack_jobs WHERE id = ?').get(job.id)).toEqual({
        status: 'unpacked',
        error_code: null
      });
      expect(db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(taskId)).toEqual({
        status: 'unpacked'
      });

      // Boot #3 scenario: waiting volume returns online and target is DEFINITELY absent (not_moved) ->
      // safely converges to UNPACK_INTERRUPTED & reverts staging task to 'downloaded' (retryable).
      await fs.rm(targetDir, { recursive: true, force: true });
      db.prepare(
        "UPDATE upstream_unpack_jobs SET status = 'failed', error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW', waiting_parent_name = NULL, waiting_work_dir_name = NULL WHERE id = ?"
      ).run(job.id);
      db.prepare("UPDATE upstream_staging_tasks SET status = 'failed' WHERE id = ?").run(taskId);
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: job.id,
        workdirProof: null,
        publishIntent
      });
      const boot3 = await unpacker.recoverInterruptedJobs();
      expect(boot3.recoveredJobIds).toEqual([job.id]);
      expect(boot3.revertedTaskCount).toBe(1);
      expect(readUpstreamUnpackRuntimeProof(db, job.id)?.publishIntent ?? null).toBeNull();
      expect(db.prepare('SELECT status, error_code FROM upstream_unpack_jobs WHERE id = ?').get(job.id)).toEqual({
        status: 'failed',
        error_code: 'UNPACK_INTERRUPTED'
      });
      expect(db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(taskId)).toEqual({
        status: 'downloaded'
      });
    });

    it('P2-2: recoverInterruptedJobs skips staging task write-back when batch is cancelled or entry_id is already active in a newer batch (no SQLITE_CONSTRAINT_UNIQUE rollback or resurrection)', async () => {
      const now = new Date().toISOString();
      const unpacker = createUnpacker();

      // Case A: Cancelled batch with UNPACK_PUBLISH_NEEDS_REVIEW job whose target is not_moved ->
      // converges unpack job to UNPACK_INTERRUPTED + clears publishIntent, but NEVER resurrects task inside cancelled batch!
      const entryCancelled = insertEntry('E02CancelledBatch');
      const cancelledBatchId = 'batch-e02-cancelled';
      db.prepare(
        `INSERT INTO upstream_staging_batches (id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at)
         VALUES (?, '/cos', 'batch_flat_source', ?, 50, 'cancelled', ?, ?)`
      ).run(cancelledBatchId, unpackInboxRoot, now, now);
      const cancelledTaskId = Number(
        db
          .prepare(
            `INSERT INTO upstream_staging_tasks (
               batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
               expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9201', 1, '001.7z', 'ecytt__Stage1Creator', 'failed', ?, ?)`
          )
          .run(cancelledBatchId, subscriptionId, entryCancelled, creatorId, now, now).lastInsertRowid
      );
      const cancelledJobId = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               staging_task_id, subscription_id, entry_id, creator_id, source,
               source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
               status, cleanup_status, error_code, error_detail, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', ?, '001.7z', 64, 1700000000000, 'sha-e02-cancel', 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'offline', ?, ?)`
          )
          .run(cancelledTaskId, subscriptionId, entryCancelled, creatorId, path.join(unpackInboxRoot, 'cancel-001.7z'), now, now)
          .lastInsertRowid
      );
      const canonicalWait = await fs.realpath(waitingRoot);
      const waitParent = path.join(waitingRoot, 'Stage1Creator');
      await fs.mkdir(waitParent, { recursive: true });
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: cancelledJobId,
        workdirProof: null,
        publishIntent: {
          version: 1,
          unpackJobId: cancelledJobId,
          creatorId,
          targetVolumeId: 1,
          waitingRoot: canonicalWait,
          waitingRootKey: computeWaitingRootKey(canonicalWait),
          waitingParentName: 'Stage1Creator',
          waitingWorkDirName: 'NO.9201 Absent',
          sourceDirDev: '1',
          sourceDirIno: '2',
          sourceDirMtimeNs: '3',
          fileCount: 1,
          totalBytes: 64,
          manifestDigest: 'c'.repeat(64),
          preparedAt: now
        }
      });

      // Case B: Active entry_id conflict with idx_upstream_staging_active_entry ->
      // entryRequeued has old failed task in batch-old AND a new active 'pending' task in batch-new.
      const entryRequeued = insertEntry('E02RequeuedEntry');
      const oldBatchId = 'batch-e02-old';
      const newBatchId = 'batch-e02-new';
      db.prepare(
        `INSERT INTO upstream_staging_batches (id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at)
         VALUES (?, '/cos', 'batch_flat_source', ?, 50, 'downloaded', ?, ?),
                (?, '/cos', 'batch_flat_source', ?, 50, 'open', ?, ?)`
      ).run(oldBatchId, unpackInboxRoot, now, now, newBatchId, unpackInboxRoot, now, now);
      const oldTaskId = Number(
        db
          .prepare(
            `INSERT INTO upstream_staging_tasks (
               batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
               expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9202', 2, '002.7z', 'ecytt__Stage1Creator', 'failed', ?, ?)`
          )
          .run(oldBatchId, subscriptionId, entryRequeued, creatorId, now, now).lastInsertRowid
      );
      const newTaskId = Number(
        db
          .prepare(
            `INSERT INTO upstream_staging_tasks (
               batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order,
               expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', 'post:9202', 2, '002.7z', 'ecytt__Stage1Creator', 'pending', ?, ?)`
          )
          .run(newBatchId, subscriptionId, entryRequeued, creatorId, now, now).lastInsertRowid
      );
      const conflictJobId = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               staging_task_id, subscription_id, entry_id, creator_id, source,
               source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
               status, cleanup_status, error_code, error_detail, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'ecytt', ?, '002.7z', 64, 1700000000000, 'sha-e02-conflict', 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'offline', ?, ?)`
          )
          .run(oldTaskId, subscriptionId, entryRequeued, creatorId, path.join(unpackInboxRoot, 'conflict-002.7z'), now, now)
          .lastInsertRowid
      );
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: conflictJobId,
        workdirProof: null,
        publishIntent: {
          version: 1,
          unpackJobId: conflictJobId,
          creatorId,
          targetVolumeId: 1,
          waitingRoot: canonicalWait,
          waitingRootKey: computeWaitingRootKey(canonicalWait),
          waitingParentName: 'Stage1Creator',
          waitingWorkDirName: 'NO.9202 Absent',
          sourceDirDev: '1',
          sourceDirIno: '2',
          sourceDirMtimeNs: '3',
          fileCount: 1,
          totalBytes: 64,
          manifestDigest: 'd'.repeat(64),
          preparedAt: now
        }
      });

      // Recovery MUST commit cleanly with ZERO SQLITE_CONSTRAINT_UNIQUE errors!
      const summary = await unpacker.recoverInterruptedJobs();
      expect(summary.recoveredJobIds).toEqual(expect.arrayContaining([cancelledJobId, conflictJobId]));
      expect(summary.revertedTaskCount).toBe(0);

      // Both unpack jobs converged and cleared publishIntent
      expect(db.prepare('SELECT status, error_code FROM upstream_unpack_jobs WHERE id = ?').get(cancelledJobId)).toEqual({
        status: 'failed',
        error_code: 'UNPACK_INTERRUPTED'
      });
      expect(db.prepare('SELECT status, error_code FROM upstream_unpack_jobs WHERE id = ?').get(conflictJobId)).toEqual({
        status: 'failed',
        error_code: 'UNPACK_INTERRUPTED'
      });
      expect(readUpstreamUnpackRuntimeProof(db, cancelledJobId)?.publishIntent ?? null).toBeNull();
      expect(readUpstreamUnpackRuntimeProof(db, conflictJobId)?.publishIntent ?? null).toBeNull();

      // Cancelled batch task stayed 'failed' (NOT resurrected to 'downloaded') and new active task stayed 'pending'
      expect(db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(cancelledTaskId)).toEqual({ status: 'failed' });
      expect(db.prepare('SELECT status FROM upstream_staging_batches WHERE id = ?').get(cancelledBatchId)).toEqual({ status: 'cancelled' });
      expect(db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(oldTaskId)).toEqual({ status: 'failed' });
      expect(db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(newTaskId)).toEqual({ status: 'pending' });
    });

    it('P2-3: scanInbox and unpackItem only isolate/block when the latest unpack job is UNPACK_PUBLISH_NEEDS_REVIEW (or an older row still holds unconverged publishIntent)', async () => {
      const now = new Date().toISOString();
      const unpacker = createUnpacker();
      const entryId = insertEntry('E02Superseded');
      const archivePath = await writeArchive('p23-superseded.7z');

      // Seed a superseded historical UNPACK_PUBLISH_NEEDS_REVIEW row (NO publishIntent) followed by a newer 'unpacked' row
      const historicalJobId = Number(
        db
          .prepare(
            `INSERT INTO upstream_unpack_jobs (
               staging_task_id, subscription_id, entry_id, creator_id, source,
               source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
               status, cleanup_status, error_code, error_detail, created_at, updated_at
             ) VALUES (NULL, ?, ?, ?, 'ecytt', ?, 'p23-superseded.7z', 64, 1700000000000, 'sha-hist-1', 'failed', 'not_ready', 'UNPACK_PUBLISH_NEEDS_REVIEW', 'old-history', ?, ?)`
          )
          .run(subscriptionId, entryId, creatorId, archivePath, now, now).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO upstream_unpack_jobs (
           staging_task_id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at
         ) VALUES (NULL, ?, ?, ?, 'ecytt', ?, 'p23-superseded.7z', 64, 1700000000000, 'sha-hist-2', 'Stage1Creator', 'SupersededWork', 'ingested', 'recycled', ?, ?)`
      ).run(subscriptionId, entryId, creatorId, archivePath, now, now);

      // 1. Historical row without publishIntent MUST NOT poison scanInbox as publish_needs_review
      const scannedSuperseded = await unpacker.scanInbox();
      expect(
        scannedSuperseded.ignoredItems.some(
          (item) => item.relativePath.endsWith('p23-superseded.7z') && item.reason === 'publish_needs_review'
        )
      ).toBe(false);
      expect(scannedSuperseded.manualItems.some((item) => item.archiveName === 'p23-superseded.7z')).toBe(true);

      // 2. And unpacking a fresh archive targeting the same entry_id MUST NOT be 409-blocked by the superseded historical row!
      const freshArchive = await writeArchive('p23-fresh-retry.7z');
      const retryJob = await unpacker.unpackItem({ mode: 'manual', archivePath: freshArchive, source: 'ecytt', creatorId, entryId });
      expect(retryJob.status).toBe('unpacked');

      // 3. Conversely, if an older UNPACK_PUBLISH_NEEDS_REVIEW row STILL carries an unconverged publishIntent,
      // BOTH scanInbox and unpackItem MUST still guard it!
      const canonicalWait = await fs.realpath(waitingRoot);
      writeUpstreamUnpackRuntimeProof(db, {
        version: 1,
        unpackJobId: historicalJobId,
        workdirProof: null,
        publishIntent: {
          version: 1,
          unpackJobId: historicalJobId,
          creatorId,
          targetVolumeId: 1,
          waitingRoot: canonicalWait,
          waitingRootKey: computeWaitingRootKey(canonicalWait),
          waitingParentName: 'Stage1Creator',
          waitingWorkDirName: 'StillUnconverged',
          sourceDirDev: '1',
          sourceDirIno: '2',
          sourceDirMtimeNs: '3',
          fileCount: 1,
          totalBytes: 64,
          manifestDigest: 'e'.repeat(64),
          preparedAt: now
        }
      });
      const scannedWithLiveIntent = await unpacker.scanInbox();
      expect(scannedWithLiveIntent.ignoredItems).toContainEqual(
        expect.objectContaining({ relativePath: 'manual/p23-superseded.7z', reason: 'publish_needs_review' })
      );
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath, source: 'ecytt', creatorId, entryId })
      ).rejects.toMatchObject({ status: 409, code: 'UNPACK_PUBLISH_NEEDS_REVIEW' });
    });
  });
});
