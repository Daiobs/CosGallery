import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveBinary } from 'dbmate';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { acquisitionHeldSql } from '../src/services/archive-local-fulfillment-service.js';
import { LocalScanOperation, ScanCancelledError } from '../src/services/scan-operation.js';

const migrationsDir = path.resolve(process.cwd(), 'db/migrations');

function toDbmateUrl(dbPath: string): string {
  return `sqlite:${pathToFileURL(dbPath).pathname.replace(/^\/([A-Za-z]:)/, '$1')}`;
}

async function createSyntheticJpeg(targetPath: string, width = 64, height = 64, color = '#225588'): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background: color } })
    .jpeg({ quality: 80 })
    .toFile(targetPath);
}

describe.sequential('Post-PR34 Autonomous RSI regressions (Clues A, C, D, F + Horizontal L1-L3/I1-I2/W1)', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('Clue A + F: 000038 dbmate up/down/up hardens source-reuse triggers, cleans falsely materialized stringified entries, guards acquisitionHeldSql, and indexes all hot queries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-rsi-clue-af-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'rsi-af.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    // 1. Apply 000001..000037 first, then seed a collection with primitive stringified entry before 000038
    const through037 = path.join(root, 'mig-037');
    await fs.cp(migrationsDir, through037, { recursive: true });
    for (const file of await fs.readdir(through037)) {
      if (file.endsWith('.sql') && file.slice(0, 6) > '000037') {
        await fs.rm(path.join(through037, file));
      }
    }
    const up37 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through037, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up37.status).toBe(0);

    const validEntry = {
      sourceOrder: 7,
      rawTitle: 'Valid Entry',
      normalizedTitle: 'valid entry',
      reason: 'review needed',
      satisfied: false,
      ruleVersion: 1,
      status: 'review'
    };

    let db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES(1, 'SynthA', 'syntha', 'manual', 's-1', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();
      // Insert with hardened 000036: primitive strings and stringified objects must neither crash nor falsely materialize
      db.prepare(
        `INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at, metadata_json, created_at, updated_at)
         VALUES(10, 1, 'costuan', 'c-10', 'Col10', '2026-01-01T00:00:00Z', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run(JSON.stringify({ localSourceReuse: ['foo', JSON.stringify(validEntry), 42, null, validEntry] }));
      // Manually inject a legacy falsely materialized stringified row to prove 000038 re-backfill purges it
      db.prepare(
        `INSERT OR REPLACE INTO archive_catalog_source_reuse_entries(collection_id, entry_index, creator_id, entry_json)
         VALUES(10, 1, 1, ?)`
      ).run(JSON.stringify(validEntry));
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM archive_catalog_source_reuse_entries WHERE collection_id = 10').get() as { c: number }).c
      ).toBe(2);
    } finally {
      db.close();
    }

    // 2. Apply 000038 -> down -> up via real dbmate (bounded to 000038 so later 000044 retirement does not clear the 000038 fixture)
    const through038 = path.join(root, 'mig-038');
    await fs.cp(migrationsDir, through038, { recursive: true });
    for (const file of await fs.readdir(through038)) {
      if (file.endsWith('.sql') && file.slice(0, 6) > '000038') {
        await fs.rm(path.join(through038, file));
      }
    }
    const up38 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through038, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up38.status).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      // Only genuine object at index 4 remains after 000038 clean re-backfill
      const rows = db
        .prepare('SELECT entry_index FROM archive_catalog_source_reuse_entries WHERE collection_id = 10 ORDER BY entry_index')
        .all() as Array<{ entry_index: number }>;
      expect(rows.map((r) => Number(r.entry_index))).toEqual([4]);

      // Adversarial UPDATE with primitive string & malformed outer JSON never throws
      db.prepare('UPDATE archive_catalog_collections SET metadata_json = ? WHERE id = 10').run(
        JSON.stringify({ localSourceReuse: ['bar', JSON.stringify(validEntry)] })
      );
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM archive_catalog_source_reuse_entries WHERE collection_id = 10').get() as { c: number }).c
      ).toBe(0);
      db.prepare("UPDATE archive_catalog_collections SET metadata_json = '{malformed-outer' WHERE id = 10").run();

      // Adversarial A2: acquisitionHeldSql safely handles malformed metadata_json, primitive arrays, and malformed provenance_json
      db.prepare(
        `INSERT INTO archive_catalog_works(id, creator_id, display_title, title_policy, created_at, updated_at)
         VALUES(100, 1, 'Work100', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, collection_id, work_id, source, source_work_id, source_order, source_title, first_seen_at, last_seen_at, is_active)
         VALUES(200, 10, 100, 'costuan', '7', 7, 'Valid Entry', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1)`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
         VALUES(300, 1, 'R:/g', 'SynthA', 'R:/g/SynthA', 'SynthA', 'matched', 1, '2026-01-01T00:00:00Z')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, folder_name, relative_path, absolute_path, match_status, provenance_json, is_active, scanned_at, created_at, updated_at)
         VALUES(400, 300, NULL, 'Ambig', 'SynthA/Ambig', 'R:/g/SynthA/Ambig', 'ambiguous', '{bad-provenance', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();

      const heldMalformed = db
        .prepare(`SELECT ${acquisitionHeldSql('s')} AS held FROM archive_catalog_source_works s WHERE s.id = 200`)
        .get() as { held: number };
      expect(Number(heldMalformed.held)).toBe(0);

      // Primitive string + stringified object inside localSourceReuse MUST NOT crash or falsely hold
      db.prepare('UPDATE archive_catalog_collections SET metadata_json = ? WHERE id = 10').run(
        JSON.stringify({ localSourceReuse: ['not-an-object', JSON.stringify(validEntry)] })
      );
      const heldPrimitive = db
        .prepare(`SELECT ${acquisitionHeldSql('s')} AS held FROM archive_catalog_source_works s WHERE s.id = 200`)
        .get() as { held: number };
      expect(Number(heldPrimitive.held)).toBe(0);

      // Genuine review object MUST hold
      db.prepare('UPDATE archive_catalog_collections SET metadata_json = ? WHERE id = 10').run(
        JSON.stringify({ localSourceReuse: ['not-an-object', validEntry] })
      );
      const heldReal = db
        .prepare(`SELECT ${acquisitionHeldSql('s')} AS held FROM archive_catalog_source_works s WHERE s.id = 200`)
        .get() as { held: number };
      expect(Number(heldReal.held)).toBe(1);

      // Partial expression indexes tolerate malformed JSON rows cleanly
      db.prepare(
        `INSERT INTO local_admission_web_batches(id, creator_id, input_root, state, created_at, updated_at, context_json)
         VALUES('b-bad', 1, 'R:/wait', 'draft', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{bad-context')`
      ).run();
      db.prepare(
        `INSERT INTO archive_local_admission_plans(plan_id, content_hash, payload_json, created_at, updated_at)
         VALUES('p-bad', 'h-bad', '{bad-payload', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();

      // Clue F: Verify EXPLAIN QUERY PLAN hits every 000038 index
      const eqp = (sql: string) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(eqp('SELECT COUNT(*) FROM archive_catalog_source_reuse_entries WHERE creator_id = 1')).toContain(
        'idx_source_reuse_entries_order_creator'
      );
      expect(
        eqp(
          `SELECT DISTINCT c.collection_id FROM local_admission_web_collection_batches c
           JOIN local_admission_web_batches b ON b.id=c.batch_id
           WHERE json_valid(b.context_json) AND json_extract(b.context_json,'$.previousCollectionId')='c1'`
        )
      ).toContain('idx_admission_web_batches_prev_collection');
      expect(
        eqp(
          `SELECT p.plan_id FROM archive_local_admission_plans p
           WHERE p.plan_id<>'x' AND json_valid(p.payload_json) AND json_extract(p.payload_json,'$.creatorId')=1`
        )
      ).toContain('idx_admission_plans_creator_id');
      expect(
        eqp(
          `SELECT p.plan_id FROM archive_local_admission_plans p
           WHERE json_valid(p.payload_json) AND lower(json_extract(p.payload_json,'$.inputRoot'))=lower('R:/wait')`
        )
      ).toContain('idx_admission_plans_lower_input_root');
      expect(eqp("SELECT id FROM local_admission_web_batches WHERE state IN ('queued','running')")).toContain(
        'idx_admission_web_batches_active_state'
      );
      expect(eqp("SELECT id FROM local_admission_web_collections WHERE state IN ('queued','running')")).toContain(
        'idx_admission_web_collections_active_state'
      );
      expect(eqp('SELECT id FROM local_admission_web_batches ORDER BY created_at DESC, id DESC LIMIT 30')).toContain(
        'idx_admission_web_batches_created_order'
      );
      expect(
        eqp("SELECT id FROM local_admission_web_batches WHERE confirmed_json IS NOT NULL AND lower(input_root)=lower('R:/wait')")
      ).toContain('idx_admission_web_batches_lower_input_root');
    } finally {
      db.close();
    }

    const downStep = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through038, '--no-dump-schema', 'down'], {
      encoding: 'utf8'
    });
    expect(downStep.status).toBe(0);

    // Red-Team P2-3: after 000038 -- migrate:down, hardened triggers MUST remain safe for updates containing primitive entries
    db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE archive_catalog_collections SET metadata_json = ? WHERE id = 10').run(
        JSON.stringify({ localSourceReuse: ['primitive-after-down', validEntry] })
      );
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM archive_catalog_source_reuse_entries WHERE collection_id = 10').get() as { c: number }).c
      ).toBe(1);
    } finally {
      db.close();
    }

    const up38Again = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through038, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up38Again.status).toBe(0);

    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    // Also verify :memory: schemaSql mirrors hardened triggers cleanly
    const mem = new DatabaseSync(':memory:');
    try {
      mem.exec(schemaSql);
      mem.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES(1, 'MemC', 'memc', 'manual', 'm-1', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();
      mem.prepare(
        `INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at, metadata_json, created_at, updated_at)
         VALUES(1, 1, 'costuan', 'm-1', 'M1', '2026-01-01T00:00:00Z', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run(JSON.stringify({ localSourceReuse: ['foo', JSON.stringify(validEntry), validEntry] }));
      expect(
        (mem.prepare('SELECT COUNT(*) AS c FROM archive_catalog_source_reuse_entries').get() as { c: number }).c
      ).toBe(1);
    } finally {
      mem.close();
    }
  });

  it('Clue C2: LocalScanOperation.forceCancelForShutdown cancels non-controllable operations cleanly at checkpoint and respects sealControls()', async () => {
    const op = new LocalScanOperation('rebuild-thumbnails');
    op.state = 'running';
    op.controllable = false;

    expect(op.controls).toEqual([]);
    expect(() => op.control('cancel')).toThrow();

    op.forceCancelForShutdown();
    expect(op.isCancelling).toBe(true);
    await expect(op.checkpoint()).rejects.toBeInstanceOf(ScanCancelledError);

    // Red-Team P2-4 & R2-P1: once sealControls() has entered the commit phase, forceCancelForShutdown() must NOT flip state to cancelling;
    // after the commit finishes and unsealForNextStage() runs before volume 2..N, forceCancelForShutdown() cancels cleanly again!
    const sealedOp = new LocalScanOperation('manual');
    sealedOp.state = 'running';
    sealedOp.controllable = true;
    await sealedOp.sealControls();
    sealedOp.forceCancelForShutdown();
    expect(sealedOp.isCancelling).toBe(false);
    expect(sealedOp.state).toBe('running');

    sealedOp.unsealForNextStage();
    sealedOp.forceCancelForShutdown();
    expect(sealedOp.isCancelling).toBe(true);
    await expect(sealedOp.checkpoint()).rejects.toBeInstanceOf(ScanCancelledError);
  });

  it('Clue D + Horizontal L1/L2 + I1/I2 + W1 + C1: targeted volume probing, non-backup waiting check, idempotent execute, schedule finally cleanup, avatar ID lookup, Windows path case folding, and shutdown drain', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-rsi-d-horiz-'));
    tempRoots.push(root);
    const gallery = path.join(root, 'gallery');
    const waiting = path.join(root, 'waiting');
    const backup = path.join(root, 'backup');
    const dbDir = path.join(root, 'db');
    const thumbs = path.join(root, 'thumbs');
    const previews = path.join(root, 'previews');
    for (const dir of [gallery, waiting, backup, dbDir, thumbs, previews]) {
      await fs.mkdir(dir, { recursive: true });
    }

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('GALLERY_ROOT', gallery);
    vi.stubEnv('BACKUP_ROOT', backup);
    vi.stubEnv('THUMBNAILS_DIR', thumbs);
    vi.stubEnv('PREVIEWS_DIR', previews);
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    const db = databaseManager.connection;
    db.prepare(`UPDATE storage_volumes SET root_path = ?, waiting_root_path = ? WHERE is_primary = 1`).run(gallery, waiting);
    db.prepare(`INSERT OR REPLACE INTO app_settings(key, value) VALUES('local-admission.waiting-root.v1', ?)`).run(waiting);

    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const creatorId = new ManagedCreatorService(db, gallery).create({
      name: 'SynthCreatorRSI',
      rating: 'R15',
      preference: 'liked'
    }).id;

    // 1. Clue D: WorkRemovalService.listTrash() & checkOnline() use targeted probeVolumeById (ZERO probeSnapshot, ZERO N+1)
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { WorkRemovalService } = await import('../src/services/work-removal-service.js');
    const probeSnapshotSpy = vi.spyOn(volumeRegistryService, 'probeSnapshot');
    const probeByIdSpy = vi.spyOn(volumeRegistryService, 'probeVolumeById');

    db.prepare(
      `INSERT INTO archive_catalog_works(id, creator_id, display_title, title_policy, created_at, updated_at)
       VALUES(11, ?, 'TrashW1', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             (12, ?, 'TrashW2', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run(creatorId, creatorId);
    db.prepare(
      `INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at, volume_id)
       VALUES('op-11', 'work', 11, 'trash', 'completed', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1),
             ('op-12', 'work', 12, 'trash', 'completed', '{}', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', 1)`
    ).run();
    db.prepare(
      `INSERT INTO work_removals(work_id, state, operation_id, snapshot_json, created_at)
       VALUES(11, 'trashed', 'op-11', '{}', '2026-01-01T00:00:00Z'),
             (12, 'trashed', 'op-12', '{}', '2026-01-02T00:00:00Z')`
    ).run();

    const removalSvc = new WorkRemovalService(() => db);
    const trashResult = removalSvc.listTrash();
    expect(trashResult.items).toHaveLength(2);
    expect(probeSnapshotSpy).not.toHaveBeenCalled();
    // Both trashed works share volume 1 -> cached in listTrash, probed ONLY ONCE!
    expect(probeByIdSpy).toHaveBeenCalledTimes(1);

    // 2. Clue D: evaluateStagingCapabilityAsync matches sync evaluateStagingCapability
    const { evaluateStagingCapability, evaluateStagingCapabilityAsync } = await import(
      '../src/services/volume-management-service.js'
    );
    const vol1Info = volumeRegistryService.probeVolumeById(db, 1, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: false,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    })!;
    expect(await evaluateStagingCapabilityAsync(db, vol1Info)).toEqual(evaluateStagingCapability(db, vol1Info));

    // 3. Clue D + L1: validateRoot uses targeted probeVolumeById (never full-fleet probeSnapshot) and
    //    rejects lexical overlap with BACKUP_ROOT without probing BACKUP_ROOT; concurrent duplicate execute() calls deduplicate cleanly!
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const admissionWeb = new LocalAdmissionWebService(db, gallery, new LocalFolderAdmissionService(db, gallery));

    const nestedBackup = path.join(backup, 'nested-waiting');
    await fs.mkdir(nestedBackup, { recursive: true });
    await expect(admissionWeb.saveSettings(nestedBackup)).rejects.toThrow(/备份|backup/i);

    const parentDir = path.join(waiting, 'SynthCreatorRSI');
    const setDir = path.join(parentDir, '001 Verify Set');
    await createSyntheticJpeg(path.join(setDir, '01.jpg'));

    probeSnapshotSpy.mockClear();
    const draft = await admissionWeb.preview({
      creatorId,
      parent: 'SynthCreatorRSI',
      directories: ['001 Verify Set'],
      acceptExistingVersion: true
    });
    // preparePreview used targeted probeVolumeById, never full-fleet probeSnapshot!
    expect(probeSnapshotSpy).not.toHaveBeenCalled();

    // L1: Concurrent duplicate execute() with same requestKey -> BOTH succeed idempotently!
    const itemKey = draft.items[0]!.key;
    const reqPayload = {
      requestKey: 'req-l1-concurrent',
      confirmed: true as const,
      acceptExistingVersion: true,
      actions: [{ key: itemKey, action: 'skip' as const, approvedAds: [] }]
    };
    const [res1, res2] = await Promise.all([
      admissionWeb.execute(draft.id, reqPayload),
      admissionWeb.execute(draft.id, reqPayload)
    ]);
    expect(res1.id).toBe(draft.id);
    expect(res2.id).toBe(draft.id);
    expect(res1.state).toBe('completed');
    expect(res2.state).toBe('completed');

    // 4. L2: schedule() DB throw on initial UPDATE state='running' MUST still clear heartbeat and active tasks so waitForIdle resolves!
    const draft3 = await admissionWeb.preview({
      creatorId,
      parent: 'SynthCreatorRSI',
      directories: ['001 Verify Set'],
      acceptExistingVersion: true
    });
    const itemKey3 = draft3.items[0]!.key;
    const origPrepare = db.prepare.bind(db);
    let failInitialRunningOnce = true;
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (failInitialRunningOnce && sql.includes("UPDATE local_admission_web_batches SET state='running'")) {
        failInitialRunningOnce = false;
        throw new Error('INJECTED_SCHEDULE_UPDATE_FAILURE');
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    await admissionWeb.execute(draft3.id, {
      requestKey: 'req-l2-schedule-throw',
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: itemKey3, action: 'new', approvedAds: [] }]
    });
    await admissionWeb.waitForIdle();
    prepareSpy.mockRestore();

    const rowAfterL2 = db
      .prepare('SELECT state, owner_pid, owner_token, error FROM local_admission_web_batches WHERE id = ?')
      .get(draft3.id) as { state: string; owner_pid: number | null; owner_token: string | null; error: string | null };
    expect(rowAfterL2.owner_pid).toBeNull();
    expect(rowAfterL2.owner_token).toBeNull();
    expect(rowAfterL2.state).toBe('needs_review');
    expect(rowAfterL2.error).toContain('INJECTED_SCHEDULE_UPDATE_FAILURE');

    // 5. Horizontal I1 & I2: buildFolderSummary fallback resolves folder.avatar_image_id via images.id (NOT posts.id!),
    //    and getImageDetail hidden-cover check matches folderAvatarImageId against mediaItems[].imageId (NOT post.id!)
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { imageRepository } = await import('../src/db/repositories.js');
    db.prepare(
      `INSERT INTO folders(id, slug, name, folder_path, role, volume_id, avatar_image_id)
       VALUES(700, 'avatar-folder', 'AvatarFolder', 'AvatarFolder', 'normal', 1, NULL)`
    ).run();
    db.prepare(
      `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, thumbnail_path, preview_path, width, height, file_size, mime_type, media_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp)
       VALUES(9050, 700, 'av.jpg', '.jpg', 'AvatarFolder/av.jpg', ?, 'aa/av.webp', 'aa/av-prev.webp', 100, 100, 1234, 'image/jpeg', 'image', 'fp-9050', 1700000000000, '2026-01-01T00:00:00Z', 1700000000000)`
    ).run(path.join(gallery, 'AvatarFolder', 'av.jpg'));
    db.prepare('UPDATE folders SET avatar_image_id = 9050 WHERE id = 700').run();
    db.prepare(
      `INSERT INTO posts(id, folder_id, post_type, source_path, sort_timestamp)
       VALUES(801, 700, 'single', 'AvatarFolder/av.jpg', 1700000000000)`
    ).run();
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(801, 9050, 1)`).run();

    // Folder summary fallback path (without preloaded summary_avatar_* columns) — avatarImageId MUST resolve via images.id (9050), NOT posts.id!
    const { folderRepository } = await import('../src/db/repositories.js');
    const origGetSummaryBySlug = folderRepository.getSummaryBySlug.bind(folderRepository);
    const summarySpy = vi.spyOn(folderRepository, 'getSummaryBySlug').mockImplementation((slug: string) => {
      const row = origGetSummaryBySlug(slug);
      if (!row) return row;
      const stripped = { ...row } as Record<string, unknown>;
      delete stripped.summary_avatar_image_id;
      delete stripped.summary_avatar_thumbnail_path;
      delete stripped.summary_avatar_source_version;
      delete stripped.summary_avatar_media_type;
      return stripped as unknown as ReturnType<typeof origGetSummaryBySlug>;
    });
    try {
      const folderDetail = galleryService.getFolderBySlug('avatar-folder');
      expect(folderDetail).not.toBeNull();
      expect(folderDetail!.avatarImageId).toBe(9050);
      expect(folderDetail!.avatarUrl).toContain('/thumbnails/aa/av.webp');
    } finally {
      summarySpy.mockRestore();
    }

    // I2: Simulate hidden-cover fallback where post.id (801) != image.id (9050) == folderAvatarImageId (9050)
    const origGetImageDetail = imageRepository.getImageDetail.bind(imageRepository);
    const hiddenCoverSpy = vi.spyOn(imageRepository, 'getImageDetail').mockImplementation((id, mediaType, allowHiddenCover, order) => {
      if (!allowHiddenCover) return undefined;
      return origGetImageDetail(id, mediaType, allowHiddenCover, order);
    });
    try {
      const hiddenDetail = galleryService.getImageDetail(801);
      expect(hiddenDetail).not.toBeNull();
      expect(hiddenDetail!.id).toBe(801);
    } finally {
      hiddenCoverSpy.mockRestore();
    }

    // 6. Horizontal W1: LocalSourceReuseService treats differing Windows path casing as equal
    const { LocalSourceReuseService } = await import('../src/services/local-source-reuse-service.js');
    const reuseFolder = path.join(gallery, 'SynthCreatorRSI', 'CaseTestWork');
    const reuseImg = path.join(reuseFolder, '01.jpg');
    await createSyntheticJpeg(reuseImg);
    const imgStat = await fs.stat(reuseImg);

    db.prepare(
      `INSERT INTO folders(id, slug, name, folder_path, role, volume_id)
       VALUES(701, 'case-folder', 'SynthCreatorRSI', 'SynthCreatorRSI', 'normal', 1)`
    ).run();
    db.prepare(
      `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, thumbnail_path, preview_path, width, height, file_size, mime_type, media_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp)
       VALUES(9051, 701, '01.jpg', '.jpg', 'SynthCreatorRSI/CaseTestWork/01.jpg', ?, 'bb/01.webp', 'bb/01-p.webp', 64, 64, ?, 'image/jpeg', 'image', 'fp-9051', ?, '2026-01-01T00:00:00Z', ?)`
    ).run(reuseImg, imgStat.size, imgStat.mtimeMs, Math.round(imgStat.mtimeMs));
    db.prepare(
      `INSERT INTO posts(id, folder_id, post_type, source_path, sort_timestamp)
       VALUES(802, 701, 'carousel', 'SynthCreatorRSI/CaseTestWork', ?)`
    ).run(Math.round(imgStat.mtimeMs));
    db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(802, 9051, 1)`).run();
    db.prepare(
      `INSERT INTO archive_catalog_works(id, creator_id, display_title, title_policy, created_at, updated_at)
       VALUES(13, ?, 'CaseTestWork', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run(creatorId);
    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders(id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, volume_id)
       VALUES(301, ?, ?, 'SynthCreatorRSI', ?, 'SynthCreatorRSI', 'matched', 1, '2026-01-01T00:00:00Z', 1)`
    ).run(creatorId, gallery, path.join(gallery, 'SynthCreatorRSI'));
    const flippedAbsPath =
      process.platform === 'win32'
        ? reuseFolder.replace(/^([A-Za-z]):/, (_, d: string) => `${d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()}:`)
        : reuseFolder;
    db.prepare(
      `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, folder_name, relative_path, absolute_path, image_count, video_count, total_bytes, match_status, provenance_json, is_active, scanned_at, created_at, updated_at)
       VALUES(401, 301, 13, 802, 'CaseTestWork', 'CaseTestWork', ?, 1, 0, ?, 'matched', ?, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
    ).run(flippedAbsPath, imgStat.size, JSON.stringify({ acceptExistingVersion: true }));

    probeSnapshotSpy.mockClear();
    const reuseSvc = new LocalSourceReuseService(db);
    const precomputed = reuseSvc.prepareLocalAvailabilityForCreators([creatorId]);
    expect(probeSnapshotSpy).not.toHaveBeenCalled();
    expect(precomputed.get(401)?.availability).toBe('online_usable');

    // 7. Clue C1: lazy-derivatives rejects queued generation with 503 SERVER_SHUTTING_DOWN when draining,
    //    and waitForInflightLazyGenerations / waitForInflightReelRemuxes resolve cleanly!
    const { shutdownCoordinator } = await import('../src/services/shutdown-coordinator.js');
    const { serveDerivativeForImage, waitForInflightLazyGenerations } = await import('../src/routes/lazy-derivatives.js');
    const { waitForInflightReelRemuxes } = await import('../src/routes/reel-media.js');
    const drainingSpy = vi.spyOn(shutdownCoordinator, 'isDraining').mockReturnValue(true);
    try {
      let statusCode = 0;
      let jsonBody: unknown = null;
      const fakeReq = { query: {}, aborted: false };
      const fakeRes = {
        req: fakeReq,
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        setHeader: vi.fn(),
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: unknown) {
          jsonBody = body;
          return this;
        }
      };
      const avRecord = db.prepare('SELECT * FROM images WHERE id = 9050').get() as import('../src/types/models.js').ImageRecord;
      await serveDerivativeForImage(fakeRes as unknown as import('express').Response, avRecord, 'thumbnail');
      expect(statusCode).toBe(503);
      expect(jsonBody).toMatchObject({ code: 'SERVICE_SHUTTING_DOWN' });
      await expect(waitForInflightLazyGenerations()).resolves.toBeUndefined();
      await expect(waitForInflightReelRemuxes()).resolves.toBeUndefined();
    } finally {
      drainingSpy.mockRestore();
    }

    databaseManager.close();
  }, 60000);
});
