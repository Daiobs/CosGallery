import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  assertArchiveListingSafe,
  assertSafeArchiveEntry,
  DEFAULT_ARCHIVE_SAFETY_LIMITS,
  detectArchiveMagicFromBuffer
} from '../src/utils/archive-safety.js';
import { TrustedSevenZip } from '../src/utils/trusted-seven-zip.js';
import { validateStorageTopology } from '../src/services/storage-topology-validator.js';
import { UpstreamPasswordVault } from '../src/services/upstream/upstream-password-vault.js';
import { UpstreamRadarService } from '../src/services/upstream/upstream-radar-service.js';
import {
  captureOwnedWorkDirProof,
  isTemporaryDownloadFilename,
  SafeArchiveUnpacker,
  UPSTREAM_UNPACK_SAFETY_LIMITS,
  writeUpstreamUnpackRuntimeProof
} from '../src/services/upstream/safe-archive-unpacker.js';
import { UpstreamStagingService } from '../src/services/upstream/upstream-staging-service.js';
import { discoverAllTestBinaries } from './helpers/binary-discovery.js';

const discovered = discoverAllTestBinaries();

function isNativeTrustedSevenZipPath(candidate: string): boolean {
  try {
    const stat = fsSync.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const fd = fsSync.openSync(candidate, 'r');
    try {
      const header = Buffer.alloc(4);
      const bytesRead = fsSync.readSync(fd, header, 0, 4, 0);
      if (bytesRead < 4) return false;
      if (process.platform === 'win32') {
        return path.extname(candidate).toLowerCase() === '.exe' && header[0] === 0x4d && header[1] === 0x5a;
      }
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      const magic = header.toString('hex');
      if (process.platform === 'darwin') {
        return ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic);
      }
      return magic === '7f454c46';
    } finally {
      fsSync.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function resolveNativeSevenZipPath(): string | null {
  const candidates: string[] = [];
  if (discovered.sevenZip.path) {
    candidates.push(discovered.sevenZip.path);
    try {
      const real = fsSync.realpathSync(discovered.sevenZip.path);
      if (real !== discovered.sevenZip.path) candidates.push(real);
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'win32') {
    candidates.push('/usr/lib/7zip/7zz', '/usr/lib/p7zip/7z', '/usr/lib/p7zip/7za', '/usr/bin/7zz');
  }
  for (const candidate of candidates) {
    if (isNativeTrustedSevenZipPath(candidate)) {
      return candidate;
    }
  }
  return null;
}

const sevenZipPath = resolveNativeSevenZipPath();
const hasSevenZip = sevenZipPath !== null;
const SYNTH_WRONG_SECRET = 'synth-wrong-pass-00';
const SYNTH_RIGHT_SECRET = 'synth-right-mhe-pass-291';

let cachedSevenZip: TrustedSevenZip | null = null;
function getSevenZip(): TrustedSevenZip {
  if (!sevenZipPath) throw new Error('7z binary not available');
  if (!cachedSevenZip) cachedSevenZip = new TrustedSevenZip(sevenZipPath);
  return cachedSevenZip;
}

async function createDoubleLayerEncrypted7z(options: {
  workRoot: string;
  outputPath: string;
  innerDirName: string;
  password: string;
  nestedThirdLayer?: boolean;
}): Promise<void> {
  const tool = getSevenZip();
  const payloadStage = path.join(options.workRoot, `stage-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const innerFolder = path.join(payloadStage, options.innerDirName);
  await fs.mkdir(innerFolder, { recursive: true });

  await sharp({ create: { width: 40, height: 60, channels: 3, background: '#336699' } })
    .jpeg()
    .toFile(path.join(innerFolder, 'photo-001.jpg'));
  await sharp({ create: { width: 40, height: 60, channels: 3, background: '#993366' } })
    .jpeg()
    .toFile(path.join(innerFolder, 'photo-002.jpg'));
  // Synthetic small ad image (492.jpg) + .txt / .url must be preserved untouched for local-admission-web
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#cccccc' } })
    .jpeg()
    .toFile(path.join(innerFolder, '492.jpg'));
  await fs.writeFile(path.join(innerFolder, 'site-guide.txt'), 'synthetic promo text');
  await fs.writeFile(path.join(innerFolder, 'latest.url'), '[InternetShortcut]\nURL=https://invalid.example');

  if (options.nestedThirdLayer) {
    const innerDummy = path.join(payloadStage, 'dummy.txt');
    await fs.writeFile(innerDummy, 'layer3');
    const layer3Path = path.join(innerFolder, 'deep.7z');
    const r3 = await tool.run(sevenZipPath!, ['a', '-t7z', '-m0=Copy', '-y', layer3Path, innerDummy], 30_000);
    expect(r3.code).toBe(0);
  }

  const innerArchiveWithExt = path.join(payloadStage, 'inner.7z');
  const rInner = await tool.run(
    sevenZipPath!,
    ['a', '-t7z', '-m0=Copy', '-mhe=on', `-p${options.password}`, '-y', innerArchiveWithExt, innerFolder],
    30_000
  );
  expect(rInner.code, rInner.stderr).toBe(0);

  // Rename inner archive to extensionless basename matching real 291 pattern
  const innerNoExtDir = path.join(payloadStage, 'inner-no-ext');
  await fs.mkdir(innerNoExtDir, { recursive: true });
  const innerNoExtPath = path.join(innerNoExtDir, path.basename(options.outputPath));
  await fs.rename(innerArchiveWithExt, innerNoExtPath);

  const outerArchiveWithExt = path.join(payloadStage, 'outer.7z');
  const rOuter = await tool.run(
    sevenZipPath!,
    ['a', '-t7z', '-m0=Copy', '-mhe=on', `-p${options.password}`, '-y', outerArchiveWithExt, innerNoExtPath],
    30_000
  );
  expect(rOuter.code, rOuter.stderr).toBe(0);

  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
  await fs.rename(outerArchiveWithExt, options.outputPath);
  await fs.rm(payloadStage, { recursive: true, force: true });
}

describe('M1: SafeArchiveUnpacker, UpstreamPasswordVault, archive-safety & four-zone topology', () => {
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
  let entry291Id = 0;
  let entry292Id = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-m1-unpack-'));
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
         ) VALUES ('SynthCreator__Sub', 'synthcreator__sub', 'manual', 'seed-u1', 1, ?, ?)`
      )
      .run(now, now);
    creatorId = Number(cRes.lastInsertRowid);
    const subRes = db
      .prepare(
        `INSERT INTO upstream_subscriptions (
           source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
         ) VALUES ('ecytt', ?, 'post:9001', 9001, 'SynthCreator__Sub Collection', 1, ?, ?)`
      )
      .run(creatorId, now, now);
    subscriptionId = Number(subRes.lastInsertRowid);

    const e1 = db
      .prepare(
        `INSERT INTO upstream_catalog_entries (
           subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
           is_active, first_seen_at, last_seen_at, content_hash
         ) VALUES (?, 'ecytt', 'ord:291', 291, 'NO.291', 'NO.291 Synth Lesson', 'Synth Lesson', 1, ?, ?, 'h291')`
      )
      .run(subscriptionId, now, now);
    entry291Id = Number(e1.lastInsertRowid);

    const e2 = db
      .prepare(
        `INSERT INTO upstream_catalog_entries (
           subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
           is_active, first_seen_at, last_seen_at, content_hash
         ) VALUES (?, 'ecytt', 'ord:292', 292, 'NO.292', 'NO.292 Fallback Title', 'Fallback Title', 1, ?, ?, 'h292')`
      )
      .run(subscriptionId, now, now);
    entry292Id = Number(e2.lastInsertRowid);
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('registers unpackInboxRoot in four-zone storage topology and forbids overlap/nesting with peer roles', () => {
    const ok = validateStorageTopology({
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      unpackInboxRoot,
      processingRoot,
      waitingRoot
    });
    expect(ok.ok).toBe(true);

    const equalWaiting = validateStorageTopology({
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      unpackInboxRoot: waitingRoot,
      processingRoot,
      waitingRoot
    });
    expect(equalWaiting.ok).toBe(false);
    expect(equalWaiting.issues.some((i) => i.code === 'STORAGE_TOPOLOGY_EQUAL_ROOTS' && i.roles.includes('unpackInboxRoot'))).toBe(true);

    const nestedInGallery = validateStorageTopology({
      galleryRoot,
      inboxRoot: legacyInboxRoot,
      unpackInboxRoot: path.join(galleryRoot, 'raw'),
      processingRoot,
      waitingRoot
    });
    expect(nestedInGallery.ok).toBe(false);
    expect(nestedInGallery.issues.some((i) => i.code === 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT')).toBe(true);
  });

  it('detects magic bytes, skips Baidu temporary download suffixes, and enforces archive safety guards', () => {
    expect(detectArchiveMagicFromBuffer(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))).toBe('7z');
    expect(detectArchiveMagicFromBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe('zip');
    expect(detectArchiveMagicFromBuffer(new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]))).toBe('rar');
    expect(detectArchiveMagicFromBuffer(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();

    expect(isTemporaryDownloadFilename('291.baiduyun.p.downloading')).toBe(true);
    expect(isTemporaryDownloadFilename('291.baiduyun.p.downloading.cfg')).toBe(true);
    expect(isTemporaryDownloadFilename('291.crdownload')).toBe(true);
    expect(isTemporaryDownloadFilename('291')).toBe(false);

    expect(() => assertSafeArchiveEntry('../escape.jpg')).toThrow(/unsafe path/i);
    expect(() => assertSafeArchiveEntry('CON.jpg')).toThrow(/unsafe path/i);

    const symlinkListing = `----------\nPath = evil/link.jpg\nAttributes = ....L\nSize = 10\n`;
    expect(() => assertArchiveListingSafe(symlinkListing, 100)).toThrow(/symlink|reparse/i);

    const bombListing = `----------\nPath = bomb.bin\nSize = 400000000\n`;
    expect(() => assertArchiveListingSafe(bombListing, 1024)).toThrow(/compression ratio/i);
  });

  it('allows 12.66 GiB 1.0x uncompressed archives under UPSTREAM_UNPACK_SAFETY_LIMITS while preserving legacy defaults and blocking >200x compression bombs', async () => {
    // Legacy archive-safety.ts defaults remain strictly 8 GiB / 32 GiB for local-ingest zero regression.
    expect(DEFAULT_ARCHIVE_SAFETY_LIMITS.maxSingleEntryBytes).toBe(8 * 1024 * 1024 * 1024);
    expect(DEFAULT_ARCHIVE_SAFETY_LIMITS.maxTotalUncompressedBytes).toBe(32 * 1024 * 1024 * 1024);

    // Upstream unpacker limits allow large double-layer video sets up to 32 GiB single / 64 GiB total while keeping ratio/entry guards strict.
    expect(UPSTREAM_UNPACK_SAFETY_LIMITS).toEqual({
      maxSingleEntryBytes: 32 * 1024 * 1024 * 1024,
      maxTotalUncompressedBytes: 64 * 1024 * 1024 * 1024,
      maxEntries: 50_000,
      maxCompressionRatio: 200,
      compressionRatioThresholdBytes: 256 * 1024 * 1024
    });

    const largeVideoSetBytes = Math.round(12.66 * 1024 * 1024 * 1024); // ~13,593,571,491 bytes
    const tenMiBBytes = 10 * 1024 * 1024;
    const largeListing = `----------\nPath = 291\nSize = ${largeVideoSetBytes}\n`;

    // Legacy defaults still reject >8 GiB single entry
    expect(() => assertArchiveListingSafe(largeListing, largeVideoSetBytes)).toThrow(/maximum single-entry/i);

    // UPSTREAM_UNPACK_SAFETY_LIMITS allows 12.66 GiB 1.0x uncompressed single entry
    const safeSummary = assertArchiveListingSafe(largeListing, largeVideoSetBytes, UPSTREAM_UNPACK_SAFETY_LIMITS);
    expect(safeSummary.entryCount).toBe(1);
    expect(safeSummary.totalUncompressedBytes).toBe(largeVideoSetBytes);
    expect(safeSummary.maxEntryBytes).toBe(largeVideoSetBytes);
    expect(safeSummary.compressionRatio).toBeCloseTo(1.0, 5);

    // Real compression bomb: 10 MiB archive inflating to 12.66 GiB (~1296x > 200x) is STILL blocked with ARCHIVE_BOMB_DETECTED
    let bombError: unknown;
    try {
      assertArchiveListingSafe(largeListing, tenMiBBytes, UPSTREAM_UNPACK_SAFETY_LIMITS);
    } catch (err) {
      bombError = err;
    }
    expect(bombError).toMatchObject({
      code: 'ARCHIVE_BOMB_DETECTED'
    });
    expect(bombError instanceof Error ? bombError.message : '').toMatch(/compression ratio/i);

    // Over-limit single entry (>32 GiB) is still rejected
    const over32GiB = 33 * 1024 * 1024 * 1024;
    expect(() =>
      assertArchiveListingSafe(`----------\nPath = huge.bin\nSize = ${over32GiB}\n`, over32GiB, UPSTREAM_UNPACK_SAFETY_LIMITS)
    ).toThrow(/maximum single-entry/i);

    // Verify SafeArchiveUnpacker.probeAndExtractLayer passes UPSTREAM_UNPACK_SAFETY_LIMITS by default
    const largeArchivePath = path.join(unpackInboxRoot, 'manual', '291-large');
    await fs.mkdir(path.dirname(largeArchivePath), { recursive: true });
    await fs.writeFile(largeArchivePath, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]));

    const resolvedLargeArchive = path.resolve(largeArchivePath);
    const realLstat = fs.lstat.bind(fs);
    let simulatedArchiveSize = largeVideoSetBytes;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (targetPath, options) => {
      const stat = await realLstat(targetPath, options as never);
      if (path.resolve(String(targetPath)) === resolvedLargeArchive) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: simulatedArchiveSize });
      }
      return stat;
    });

    try {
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
          if (args[0] === 'l') {
            return { code: 0, stdout: `----------\nPath = NO.291 Video Set/clip.mp4\nSize = ${largeVideoSetBytes}\n`, stderr: '' };
          }
          if (args[0] === 'x') {
            const outArg = args.find((a) => a.startsWith('-o')) ?? '';
            const outDir = outArg.slice(2);
            const workDir = path.join(outDir, 'NO.291 Video Set');
            await fs.mkdir(workDir, { recursive: true });
            await fs.writeFile(path.join(workDir, 'clip.mp4'), 'synthetic-video');
            return { code: 0, stdout: 'Everything is Ok', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
      });
      unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

      // 1.0x 12.66 GiB unpack succeeds through probeAndExtractLayer
      const okJob = await unpacker.unpackItem({
        mode: 'manual',
        archivePath: largeArchivePath,
        source: 'ecytt',
        creatorId,
        entryId: entry291Id
      });
      expect(okJob.status).toBe('unpacked');
      expect(okJob.waitingWorkDirName).toBe('NO.291 Video Set');

      // 10 MiB -> 12.66 GiB bomb is blocked with ARCHIVE_BOMB_DETECTED through probeAndExtractLayer
      simulatedArchiveSize = tenMiBBytes;
      await expect(
        unpacker.unpackItem({
          mode: 'manual',
          archivePath: largeArchivePath,
          source: 'ecytt',
          creatorId,
          entryId: entry292Id
        })
      ).rejects.toMatchObject({ code: 'ARCHIVE_BOMB_DETECTED' });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('stores multi-source passwords encrypted via AES-256-GCM (write-only view, never exposes plaintext)', () => {
    const vault = new UpstreamPasswordVault(db, privateRoot);
    const added = vault.addEntry({ source: 'ecytt', label: 'Synthetic Primary', password: SYNTH_RIGHT_SECRET });
    expect(added).not.toHaveProperty('password');
    expect(added.source).toBe('ecytt');

    const listed = vault.listEntries('ecytt');
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(SYNTH_RIGHT_SECRET);

    const rawSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'upstream_unpack.passwords.v1'").get() as {
      value: string;
    };
    expect(rawSetting.value).not.toContain(SYNTH_RIGHT_SECRET);
    expect(vault.getCandidatePasswords('ecytt')).toEqual([SYNTH_RIGHT_SECRET]);

    expect(vault.removeEntry(added.id)).toEqual({ deleted: true });
    expect(vault.listEntries('ecytt')).toHaveLength(0);
  });

  const runSevenZipTest = hasSevenZip ? it : it.skip;

  runSevenZipTest(
    'unpacks real double-layer -mhe=on extensionless 7z in A-Slim mode & manual mode, preserves ad images, redacts secrets, and rejects depth > 2',
    async () => {
      const vault = new UpstreamPasswordVault(db, privateRoot);
      vault.addEntry({ source: 'ecytt', label: 'Wrong First', password: SYNTH_WRONG_SECRET });
      vault.addEntry({ source: 'ecytt', label: 'Right Second', password: SYNTH_RIGHT_SECRET });

      const unpacker = new SafeArchiveUnpacker({
        db,
        galleryRoot,
        inboxRoot: legacyInboxRoot,
        processingRoot,
        waitingRoot,
        sevenZipPath: sevenZipPath!,
        sevenZipRunner: (req, args, timeout, opts) => getSevenZip().run(req, args, timeout, opts),
        passwordVault: vault,
        sleepFn: async () => undefined,
        skipMultiVolumeTopologyCheck: true
      });
      unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

      // 1. A-Slim staging mode with creator name containing __ + Baidu temporary download sibling
      const staging = new UpstreamStagingService(db, galleryRoot);
      const created = staging.createOrAppendBatch({ entryIds: [entry291Id] });
      const stagingTask = db.prepare('SELECT id FROM upstream_staging_tasks WHERE entry_id = ?').get(entry291Id) as {
        id: number;
      };
      // Simulate extension staging completion before local unpack
      db.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(stagingTask.id);
      db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created.batch.id);

      const aSlimDir = path.join(unpackInboxRoot, created.batch.id, 'ecytt__SynthCreator__Sub');
      const archive291 = path.join(aSlimDir, '291');
      const innerTitleDir = 'SynthAlias NO.291 2026年08月票特典 课后指导 [2P 1MB]';
      await createDoubleLayerEncrypted7z({
        workRoot: root,
        outputPath: archive291,
        innerDirName: innerTitleDir,
        password: SYNTH_RIGHT_SECRET
      });
      // Drop Baidu temporary download files alongside 291 -> must be ignored!
      await fs.writeFile(path.join(aSlimDir, '292.baiduyun.p.downloading'), 'partial');
      await fs.writeFile(path.join(aSlimDir, '292.baiduyun.p.downloading.cfg'), 'cfg');

      const scan = await unpacker.scanInbox();
      expect(scan.stagingItems).toHaveLength(1);
      expect(scan.stagingItems[0]!.stagingTaskId).toBe(stagingTask.id);
      expect(scan.stagingItems[0]!.creatorName).toBe('SynthCreator__Sub');
      expect(scan.stagingItems[0]!.magicFormat).toBe('7z');
      expect(scan.ignoredItems.filter((i) => i.reason === 'temporary_download')).toHaveLength(2);

      const job = await unpacker.unpackItem({
        mode: 'staging',
        stagingTaskId: stagingTask.id,
        archivePath: archive291
      });
      expect(job.status).toBe('unpacked');
      expect(job.cleanupStatus).toBe('not_ready');
      // Prefix ecytt__ stripped automatically; meaningful title folder preserved intact!
      expect(job.waitingParentName).toBe('SynthCreator__Sub');
      expect(job.waitingWorkDirName).toBe(innerTitleDir);

      const unpackedDir = path.join(waitingRoot, 'SynthCreator__Sub', innerTitleDir);
      const unpackedFiles = (await fs.readdir(unpackedDir)).sort();
      // 492.jpg, .txt, .url all preserved untouched; ZERO sidecar files written!
      expect(unpackedFiles).toEqual(['492.jpg', 'latest.url', 'photo-001.jpg', 'photo-002.jpg', 'site-guide.txt']);
      // Original archive remains untouched until post-admission cleanup!
      expect(await fs.stat(archive291)).toBeTruthy();

      // Already unpacked staging task is rejected by state guard (P1-2), and target overwrite protection rejects manual re-unpack
      await expect(
        unpacker.unpackItem({ mode: 'staging', stagingTaskId: stagingTask.id, archivePath: archive291 })
      ).rejects.toMatchObject({ status: 409, code: 'STAGING_TASK_NOT_UNPACKABLE' });
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath: archive291, source: 'ecytt', creatorId })
      ).rejects.toThrow(/已存在/);

      // 2. Manual drop mode with pure-numeric inner dir ("292") -> fallback naming "NO.292 Fallback Title"
      const manualArchive = path.join(unpackInboxRoot, 'manual', '292');
      await createDoubleLayerEncrypted7z({
        workRoot: root,
        outputPath: manualArchive,
        innerDirName: '292',
        password: SYNTH_RIGHT_SECRET
      });

      const scan2 = await unpacker.scanInbox();
      expect(scan2.manualItems.some((m) => m.archiveName === '292')).toBe(true);

      const manualJob = await unpacker.unpackItem({
        mode: 'manual',
        archivePath: manualArchive,
        source: 'ecytt',
        creatorId,
        entryId: entry292Id
      });
      expect(manualJob.status).toBe('unpacked');
      expect(manualJob.waitingWorkDirName).toBe('NO.292 Fallback Title');
      expect(manualJob.entryId).toBe(entry292Id);

      // 3. Depth > 2 archive rejected with NESTED_DEPTH_EXCEEDED
      const depth3Archive = path.join(unpackInboxRoot, 'manual', '293');
      await createDoubleLayerEncrypted7z({
        workRoot: root,
        outputPath: depth3Archive,
        innerDirName: 'NestedDeep',
        password: SYNTH_RIGHT_SECRET,
        nestedThirdLayer: true
      });
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath: depth3Archive, source: 'ecytt', creatorId })
      ).rejects.toThrow(/maxDepth=2/);

      // 4. Wrong password failure MUST redact secrets from errorDetail
      const wrongPassArchive = path.join(unpackInboxRoot, 'manual', '294');
      await createDoubleLayerEncrypted7z({
        workRoot: root,
        outputPath: wrongPassArchive,
        innerDirName: 'WrongSecretDir',
        password: 'unregistered-secret-value-xyz'
      });
      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath: wrongPassArchive, source: 'ecytt', creatorId })
      ).rejects.toThrow(/密码/);
      const failedJob = unpacker.listJobs({ status: 'failed' })[0]!;
      expect(failedJob.errorCode).toBe('PASSWORD_INVALID');
      expect(failedJob.errorDetail ?? '').not.toContain(SYNTH_RIGHT_SECRET);
      expect(failedJob.errorDetail ?? '').not.toContain(SYNTH_WRONG_SECRET);
    },
    60_000
  );

  it('P1-2: recoverInterruptedJobs clears stuck unpacking jobs/tasks, cleans residual processing dirs, is idempotent, and unlocks unpackItem & cancelBatch', async () => {
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({ entryIds: [entry291Id] });
    const stagingTask = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(created.batch.id) as { id: number };

    const archive291 = path.join(unpackInboxRoot, created.batch.id, 'ecytt__SynthCreator__Sub', '291');
    await fs.mkdir(path.dirname(archive291), { recursive: true });
    // Valid 7z magic header so unpackItem reaches the DB lock check cleanly
    await fs.writeFile(archive291, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]));

    const now = new Date().toISOString();
    db.prepare("UPDATE upstream_staging_tasks SET status = 'unpacking', updated_at = ? WHERE id = ?").run(now, stagingTask.id);
    const jobRes = db
      .prepare(
        `INSERT INTO upstream_unpack_jobs (
           staging_task_id, subscription_id, entry_id, creator_id, source,
           source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
           status, cleanup_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'ecytt', ?, '291', 16, 1000, 'abc', 'unpacking', 'not_ready', ?, ?)`
      )
      .run(stagingTask.id, subscriptionId, entry291Id, creatorId, archive291, now, now);
    const stuckJobId = Number(jobRes.lastInsertRowid);

    const residualDir = path.join(processingRoot, `unpack-${stuckJobId}`);
    await fs.mkdir(path.join(residualDir, 'l1'), { recursive: true });
    await fs.writeFile(path.join(residualDir, 'l1', 'partial.tmp'), 'leftover');
    const workdirProof = await captureOwnedWorkDirProof({
      unpackJobId: stuckJobId,
      processingRoot,
      workDirPath: residualDir,
      createdAt: now
    });
    writeUpstreamUnpackRuntimeProof(db, {
      version: 1,
      unpackJobId: stuckJobId,
      workdirProof,
      publishIntent: null
    });

    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      processingRoot,
      waitingRoot,
      inboxRoot: legacyInboxRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      sleepFn: async () => {},
      skipMultiVolumeTopologyCheck: true
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

    // Before recovery: BOTH unpackItem and cancelBatch are locked by 'unpacking'!
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: stagingTask.id, archivePath: archive291 })
    ).rejects.toMatchObject({ code: 'UNPACK_ALREADY_RUNNING' });
    expect(() => staging.cancelBatch(created.batch.id)).toThrow(/正在解包/);

    // Execute startup crash recovery
    const summary = await unpacker.recoverInterruptedJobs();
    expect(summary).toEqual({
      recoveredJobCount: 1,
      revertedTaskCount: 1,
      cleanedDirCount: 1,
      recoveredJobIds: [stuckJobId]
    });

    // Residual work dir deleted; job marked failed(UNPACK_INTERRUPTED); staging task reverted to 'downloaded'
    await expect(fs.stat(residualDir)).rejects.toThrow();
    const jobAfter = unpacker.getJob(stuckJobId)!;
    expect(jobAfter.status).toBe('failed');
    expect(jobAfter.errorCode).toBe('UNPACK_INTERRUPTED');
    const taskAfter = db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(stagingTask.id) as {
      status: string;
    };
    expect(taskAfter.status).toBe('downloaded');
    expect(staging.getBatch(created.batch.id)?.status).toBe('downloaded');

    // scanInbox sees it as retryable (alreadyProcessed = false)
    const scanAfter = await unpacker.scanInbox();
    expect(scanAfter.stagingItems).toHaveLength(1);
    expect(scanAfter.stagingItems[0]!.alreadyProcessed).toBe(false);

    // Idempotent second run changes nothing
    const secondRun = await unpacker.recoverInterruptedJobs();
    expect(secondRun).toEqual({
      recoveredJobCount: 0,
      revertedTaskCount: 0,
      cleanedDirCount: 0,
      recoveredJobIds: []
    });

    // After recovery: cancelBatch is unblocked!
    const cancelled = staging.cancelBatch(created.batch.id, { expectedVersion: staging.getBatch(created.batch.id)!.cancelVersion });
    expect(cancelled.cancelledTaskCount).toBe(1);
    expect(cancelled.batch.status).toBe('cancelled');
  });

  it('P2-3: uses 300ms short debounce for already-settled archives and waits remaining stability window for freshly modified files', async () => {
    const manualFile = path.join(unpackInboxRoot, 'manual', 'settled-check.7z');
    await fs.mkdir(path.dirname(manualFile), { recursive: true });
    // Write non-archive bytes so unpackItem fails cleanly right after the stability check (zero 7z dependency)
    await fs.writeFile(manualFile, Buffer.from('not-an-archive-bytes'));
    const stat = await fs.lstat(manualFile);

    const sleepCalls: number[] = [];
    let currentNow = stat.mtimeMs + 60_000; // 60 seconds older than mtime -> already settled!
    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      processingRoot,
      waitingRoot,
      inboxRoot: legacyInboxRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      nowFn: () => currentNow,
      skipMultiVolumeTopologyCheck: true
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 5 });

    await expect(
      unpacker.unpackItem({ mode: 'manual', archivePath: manualFile, source: 'ecytt', creatorId })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_ARCHIVE' });
    expect(sleepCalls).toEqual([300]);

    // Fresh file (modified 1.2s ago with 5s stability window) waits remaining ~3800ms
    sleepCalls.length = 0;
    currentNow = stat.mtimeMs + 1_200;
    await expect(
      unpacker.unpackItem({ mode: 'manual', archivePath: manualFile, source: 'ecytt', creatorId })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_ARCHIVE' });
    expect(sleepCalls).toEqual([3800]);
  });

  it('Phase 1 Guardrail 4: refreshes staging batch status on unpack start/complete/fail (staged -> downloaded) and invalidates upstream radar cache on recycleCompletedJobSource', async () => {
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({
      entryIds: [entry291Id],
      batchId: '2026-12-11-g4'
    });
    const stagingTask = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(created.batch.id) as { id: number };
    expect(created.batch.status).toBe('open');

    // Simulate extension completing cloud staging -> batch reaches 'staged'
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(stagingTask.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created.batch.id);
    expect(staging.getBatch(created.batch.id)?.status).toBe('staged');

    const batchDir = path.join(unpackInboxRoot, created.batch.id, 'ecytt__SynthCreator__Sub');
    await fs.mkdir(batchDir, { recursive: true });
    const archive291 = path.join(batchDir, '291');
    // Write 7z magic header bytes so detectArchiveMagicFile recognizes it as 7z without needing real 7-Zip binary
    await fs.writeFile(archive291, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00]));

    let shouldFailExtract = true;
    let statusDuringUnpack: string | null = null;
    const recycledPaths: string[] = [];

    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      processingRoot,
      waitingRoot,
      inboxRoot: legacyInboxRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      recycler: {
        recycle: async (targetPath: string) => {
          recycledPaths.push(targetPath);
        }
      },
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        statusDuringUnpack = staging.getBatch(created.batch.id)?.status ?? null;
        if (args[0] === 'l') {
          return { code: 0, stdout: '----------\nPath = NO.291 Synth Set/001.jpg\nSize = 1024\n', stderr: '' };
        }
        if (args[0] === 'x') {
          if (shouldFailExtract) {
            return { code: 2, stdout: '', stderr: 'Cannot open encrypted archive. Wrong password?' };
          }
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), 'NO.291 Synth Set');
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), 'synthetic-jpg');
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

    // 1) Failure path: start refreshes batch 'staged' -> 'downloaded' (all tasks unpacking -> localProgress > 0), fail keeps 'downloaded'
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: stagingTask.id, archivePath: archive291 })
    ).rejects.toMatchObject({ code: 'PASSWORD_INVALID' });
    expect(statusDuringUnpack).toBe('downloaded');
    expect(staging.getBatch(created.batch.id)?.status).toBe('downloaded');

    // Reset back to 'staged' to prove complete path ALSO independently transitions 'staged' -> 'downloaded'
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(stagingTask.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created.batch.id);
    shouldFailExtract = false;
    statusDuringUnpack = null;

    const okJob = await unpacker.unpackItem({ mode: 'staging', stagingTaskId: stagingTask.id, archivePath: archive291 });
    expect(okJob.status).toBe('unpacked');
    expect(statusDuringUnpack).toBe('downloaded');
    expect(staging.getBatch(created.batch.id)?.status).toBe('downloaded');

    // 2) Recycle path: mark job ingested, warm UpstreamRadarService.getSummary cache, then verify recycle invalidates cache
    db.prepare("UPDATE upstream_unpack_jobs SET status = 'ingested', cleanup_status = 'pending' WHERE id = ?").run(okJob.id);
    const radar = new UpstreamRadarService(db);
    const listSourcesSpy = vi.spyOn(radar, 'listSources');
    radar.getSummary(60_000);
    expect(listSourcesSpy).toHaveBeenCalled();
    const callsAfterFirst = listSourcesSpy.mock.calls.length;
    // Warm cache hit does not re-evaluate sources/overview
    radar.getSummary(60_000);
    expect(listSourcesSpy).toHaveBeenCalledTimes(callsAfterFirst);

    const recycledJob = await unpacker.recycleCompletedJobSource(okJob.id);
    expect(recycledJob.cleanupStatus).toBe('recycled');
    expect(recycledPaths).toEqual([archive291]);

    // After recycleCompletedJobSource(), cache must be invalidated so getSummary re-evaluates
    radar.getSummary(60_000);
    expect(listSourcesSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    listSourcesSpy.mockRestore();
  });

  it('Round 3 P1-2: closes TOCTOU race between unpack stability wait and concurrent task/batch cancel, while blocking cancel once unpacking starts', async () => {
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({
      entryIds: [entry291Id, entry292Id],
      batchId: '2026-12-12-toctou'
    });
    const tasks = db
      .prepare('SELECT id, entry_id FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY id ASC')
      .all(created.batch.id) as Array<{ id: number; entry_id: number }>;
    const [task291, task292] = tasks as [{ id: number; entry_id: number }, { id: number; entry_id: number }];

    const updatedAt = new Date().toISOString();
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged', updated_at = ? WHERE batch_id = ?").run(updatedAt, created.batch.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created.batch.id);

    const batchDir = path.join(unpackInboxRoot, created.batch.id, 'ecytt__SynthCreator__Sub');
    await fs.mkdir(batchDir, { recursive: true });
    const archive291 = path.join(batchDir, '291');
    const archive292 = path.join(batchDir, '292');
    const valid7zHeader = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00]);
    await fs.writeFile(archive291, valid7zHeader);
    await fs.writeFile(archive292, valid7zHeader);

    let onSleepHook: (() => void) | null = null;
    let onSevenZipHook: (() => void) | null = null;
    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      processingRoot,
      waitingRoot,
      inboxRoot: legacyInboxRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => {
        onSleepHook?.();
      },
      skipMultiVolumeTopologyCheck: true,
      sevenZipRunner: async (_req, args) => {
        onSevenZipHook?.();
        if (args[0] === 'l') {
          return { code: 0, stdout: '----------\nPath = NO.292 Synth Set/001.jpg\nSize = 512\n', stderr: '' };
        }
        if (args[0] === 'x') {
          const outArg = args.find((a) => a.startsWith('-o')) ?? '';
          const workDir = path.join(outArg.slice(2), 'NO.292 Synth Set');
          await fs.mkdir(workDir, { recursive: true });
          await fs.writeFile(path.join(workDir, '001.jpg'), 'synthetic-jpg');
          return { code: 0, stdout: 'Everything is Ok', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 1 });

    // Case 1: Concurrent single-task cancel during file stability check -> rejected 409 STAGING_TASK_NOT_UNPACKABLE
    onSleepHook = () => {
      staging.cancelTasks({
        taskIds: [task291.id],
        expectedTasks: { [task291.id]: { status: 'staged', attemptCount: 0, intentAt: null, updatedAt } }
      });
    };
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task291.id, archivePath: archive291 })
    ).rejects.toMatchObject({ status: 409, code: 'STAGING_TASK_NOT_UNPACKABLE' });

    expect(unpacker.listJobs()).toHaveLength(0);
    const waitEntriesAfterTaskCancel = await fs.readdir(waitingRoot).catch(() => []);
    expect(waitEntriesAfterTaskCancel).toHaveLength(0);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(task291.id) as { status: string }).status
    ).toBe('cancelled');
    expect(staging.getBatch(created.batch.id)?.status).toBe('staged');

    // Case 2: Concurrent whole-batch cancel during file stability check -> rejected 409 STAGING_BATCH_CLOSED
    onSleepHook = () => {
      staging.cancelBatch(created.batch.id, { expectedVersion: staging.getBatch(created.batch.id)!.cancelVersion });
    };
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task292.id, archivePath: archive292 })
    ).rejects.toMatchObject({ status: 409, code: 'STAGING_BATCH_CLOSED' });

    expect(unpacker.listJobs()).toHaveLength(0);
    const waitEntriesAfterBatchCancel = await fs.readdir(waitingRoot).catch(() => []);
    expect(waitEntriesAfterBatchCancel).toHaveLength(0);
    expect(staging.getBatch(created.batch.id)?.status).toBe('cancelled');

    // Case 3: Reverse order — once unpack enters 'unpacking', BOTH cancelTasks and cancelBatch are rejected 409!
    const created2 = staging.createOrAppendBatch({
      entryIds: [entry292Id],
      batchId: '2026-12-12-toctou-rev'
    });
    const revTask = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(created2.batch.id) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(revTask.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created2.batch.id);
    const revArchive = path.join(unpackInboxRoot, created2.batch.id, 'ecytt__SynthCreator__Sub', '292');
    await fs.mkdir(path.dirname(revArchive), { recursive: true });
    await fs.writeFile(revArchive, valid7zHeader);

    let verifiedCancelBlockedDuringUnpack = false;
    onSleepHook = null;
    onSevenZipHook = () => {
      if (verifiedCancelBlockedDuringUnpack) return;
      expect(() => staging.cancelTasks({ taskIds: [revTask.id] })).toThrowError(
        expect.objectContaining({ status: 409, code: 'TASK_NOT_CANCELLABLE' })
      );
      expect(() => staging.cancelBatch(created2.batch.id)).toThrowError(
        expect.objectContaining({ status: 409, code: 'BATCH_UNPACKING_ACTIVE' })
      );
      verifiedCancelBlockedDuringUnpack = true;
    };

    const doneJob = await unpacker.unpackItem({ mode: 'staging', stagingTaskId: revTask.id, archivePath: revArchive });
    expect(verifiedCancelBlockedDuringUnpack).toBe(true);
    expect(doneJob.status).toBe('unpacked');
    expect(staging.getBatch(created2.batch.id)?.status).toBe('downloaded');
  });

  it('§7.1-narrow: fails cleanly without stranding upstream_unpack_jobs or upstream_staging_tasks in unpacking when passwordVault.getCandidatePasswords throws', async () => {
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({
      entryIds: [entry291Id],
      batchId: '2026-12-12-vault-fail'
    });
    const task = db
      .prepare('SELECT id FROM upstream_staging_tasks WHERE batch_id = ?')
      .get(created.batch.id) as { id: number };
    db.prepare("UPDATE upstream_staging_tasks SET status = 'staged' WHERE id = ?").run(task.id);
    db.prepare("UPDATE upstream_staging_batches SET status = 'staged' WHERE id = ?").run(created.batch.id);

    const archive291 = path.join(unpackInboxRoot, created.batch.id, 'ecytt__SynthCreator__Sub', '291');
    await fs.mkdir(path.dirname(archive291), { recursive: true });
    await fs.writeFile(archive291, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0x00, 0x00]));

    // Corrupt stored vault payload in app_settings so real UpstreamPasswordVault.getCandidatePasswords throws PASSWORD_VAULT_CORRUPT
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('upstream_unpack.passwords.v1', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).run('{not-valid-json');

    const unpacker = new SafeArchiveUnpacker({
      db,
      galleryRoot,
      processingRoot,
      waitingRoot,
      inboxRoot: legacyInboxRoot,
      passwordVault: new UpstreamPasswordVault(db, privateRoot),
      diskGuard: { assertSufficientSpace: async () => undefined },
      sleepFn: async () => undefined,
      skipMultiVolumeTopologyCheck: true
    });
    unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

    // Staging mode failure: zero 'unpacking' jobs, task stays 'staged', batch still cancellable
    await expect(
      unpacker.unpackItem({ mode: 'staging', stagingTaskId: task.id, archivePath: archive291 })
    ).rejects.toMatchObject({ code: 'PASSWORD_VAULT_CORRUPT' });

    expect(db.prepare("SELECT id FROM upstream_unpack_jobs WHERE status = 'unpacking'").all()).toHaveLength(0);
    expect(
      (db.prepare('SELECT status FROM upstream_staging_tasks WHERE id = ?').get(task.id) as { status: string }).status
    ).toBe('staged');
    expect(await fs.readdir(processingRoot)).toEqual([]);

    // Manual mode failure: also leaves zero 'unpacking' rows and zero processing dir leakage
    await expect(
      unpacker.unpackItem({ mode: 'manual', archivePath: archive291, source: 'ecytt', creatorId })
    ).rejects.toMatchObject({ code: 'PASSWORD_VAULT_CORRUPT' });
    expect(db.prepare("SELECT id FROM upstream_unpack_jobs WHERE status = 'unpacking'").all()).toHaveLength(0);
    expect(await fs.readdir(processingRoot)).toEqual([]);

    // Staging batch is NOT wedged — cancelBatch succeeds cleanly!
    const cancelled = staging.cancelBatch(created.batch.id, { expectedVersion: staging.getBatch(created.batch.id)!.cancelVersion });
    expect(cancelled.batch.status).toBe('cancelled');
  });

  it('P2-3: rejects non-regular extracted entries (e.g. FIFO/device) inside assertTreeNoSymlinksAndInside BEFORE fs.rename publishes to waitingRoot', async () => {
    const manualArchive = path.join(unpackInboxRoot, 'manual', 'non-regular.7z');
    await fs.mkdir(path.dirname(manualArchive), { recursive: true });
    await fs.writeFile(manualArchive, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, 0, 0, 0, 0]));

    const realLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (targetPath, options) => {
      const stat = await realLstat(targetPath, options as never);
      if (path.basename(String(targetPath)) === 'special-node.fifo') {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => false
        });
      }
      return stat;
    });

    try {
      const unpacker = new SafeArchiveUnpacker({
        db,
        galleryRoot,
        processingRoot,
        waitingRoot,
        inboxRoot: legacyInboxRoot,
        passwordVault: new UpstreamPasswordVault(db, privateRoot),
        diskGuard: { assertSufficientSpace: async () => undefined },
        sleepFn: async () => undefined,
        skipMultiVolumeTopologyCheck: true,
        sevenZipRunner: async (_req, args) => {
          if (args[0] === 'l') {
            return { code: 0, stdout: '----------\nPath = NO.299 Special Node/special-node.fifo\nSize = 16\n', stderr: '' };
          }
          if (args[0] === 'x') {
            const outArg = args.find((a) => a.startsWith('-o')) ?? '';
            const workDir = path.join(outArg.slice(2), 'NO.299 Special Node');
            await fs.mkdir(workDir, { recursive: true });
            await fs.writeFile(path.join(workDir, 'special-node.fifo'), 'synthetic-fifo-node');
            return { code: 0, stdout: 'Everything is Ok', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        }
      });
      unpacker.saveSettings({ unpackInboxRoot, fileStableSeconds: 0 });

      await expect(
        unpacker.unpackItem({ mode: 'manual', archivePath: manualArchive, source: 'ecytt', creatorId })
      ).rejects.toMatchObject({ code: 'UNSAFE_ARCHIVE_PATH' });

      // Must have been blocked BEFORE fs.rename ever published anything into waitingRoot!
      expect(await fs.readdir(waitingRoot)).toEqual([]);
      expect(await fs.readdir(processingRoot)).toEqual([]);
    } finally {
      lstatSpy.mockRestore();
    }
  });
});
