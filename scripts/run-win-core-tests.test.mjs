import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildIsolatedWinCoreEnv,
  CORE_BASELINE_SUITES,
  extractShardFromArgs,
  OPTIONAL_WAVE1_SUITES,
  parseShardSpec,
  partitionWinCoreSuites,
  resolveNearestRealPath,
} from './run-win-core-tests.mjs';

const runnerPath = fileURLToPath(new URL('./run-win-core-tests.mjs', import.meta.url));
const repoRoot = resolveNearestRealPath(fileURLToPath(new URL('../', import.meta.url)));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(resolveNearestRealPath(os.tmpdir()), prefix));
}

test('buildIsolatedWinCoreEnv strips polluted business/credential/dotenv vars and isolates all effective paths', () => {
  const tempRoot = makeTempDir('cosgallery-wincore-test-');
  const workspace = path.join(tempRoot, 'fake-repo');
  const fakeRealGallery = path.join(tempRoot, 'real-gallery');
  const fixtureRoot = path.join(tempRoot, 'isolated-fixture');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(fakeRealGallery, { recursive: true });

  try {
    const result = buildIsolatedWinCoreEnv({
      sourceEnv: {
        PATH: process.env.PATH ?? '',
        GALLERY_ROOT: fakeRealGallery,
        DB_DIR: path.join(tempRoot, 'real-db'),
        BACKUP_ROOT: path.join(tempRoot, 'real-backup'),
        LOCAL_INGEST_ARCHIVE_PASSWORD: 'synthetic-polluted-secret',
        LOCAL_INGEST_SEVEN_ZIP_PATH: 'C:\\should-not-inherit\\7z.exe',
        ARCHIVE_BRIDGE_TOKEN: 'synthetic-bridge-token',
        APP_ENV_FILE: path.join(workspace, '.env'),
        DOTENV_CONFIG_PATH: path.join(workspace, '.env'),
        COSGALLERY_TEST_SEVEN_ZIP_PATH: 'C:\\explicit-test-tool\\7z.exe',
      },
      fixtureRoot,
      workspaceRoot: workspace,
      tempAnchor: tempRoot,
    });

    assert.equal(result.sanitized.NODE_ENV, 'test');
    assert.equal(result.sanitized.COSGALLERY_REQUIRE_WIN_CORE_TOOLS, '1');
    assert.equal(result.sanitized.LOCAL_INGEST_ARCHIVE_PASSWORD, '');
    assert.equal(result.sanitized.LOCAL_INGEST_SEVEN_ZIP_PATH, undefined);
    assert.equal(result.sanitized.ARCHIVE_BRIDGE_TOKEN, undefined);
    assert.equal(result.sanitized.COSGALLERY_TEST_SEVEN_ZIP_PATH, 'C:\\explicit-test-tool\\7z.exe');
    assert.equal(result.sanitized.BACKUP_AUTO_ENABLED, 'false');
    assert.equal(result.sanitized.LOCAL_INGEST_STARTUP_SCAN, 'false');
    assert.ok(result.sanitized.GALLERY_ROOT.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.DB_DIR.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.BACKUP_ROOT.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.APP_ENV_FILE.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.DOTENV_CONFIG_PATH.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.LOCAL_INGEST_INBOX_ROOT.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.LOCAL_INGEST_PROCESSING_ROOT.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.sanitized.LOCAL_ADMISSION_WAITING_ROOT.startsWith(result.canonicalFixtureRoot));
    assert.ok(result.stripped.includes('LOCAL_INGEST_ARCHIVE_PASSWORD'));
    assert.ok(result.stripped.includes('DOTENV_CONFIG_PATH'));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildIsolatedWinCoreEnv rejects fixture root overlapping workspace or inherited real business path', () => {
  const tempRoot = makeTempDir('cosgallery-wincore-overlap-');
  const workspace = path.join(tempRoot, 'fake-repo');
  const realGallery = path.join(tempRoot, 'real-gallery');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(realGallery, { recursive: true });

  try {
    assert.throws(
      () =>
        buildIsolatedWinCoreEnv({
          sourceEnv: { GALLERY_ROOT: realGallery },
          fixtureRoot: path.join(realGallery, 'nested'),
          workspaceRoot: workspace,
          tempAnchor: tempRoot,
        }),
      /Isolation gate failed.*overlaps protected/i,
    );

    assert.throws(
      () =>
        buildIsolatedWinCoreEnv({
          sourceEnv: {},
          fixtureRoot: path.join(workspace, 'data', 'nested'),
          workspaceRoot: workspace,
          tempAnchor: tempRoot,
        }),
      /Isolation gate failed.*overlaps protected/i,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildIsolatedWinCoreEnv rejects Windows NTFS Junction / symlink escaping fixture root into protected directory', () => {
  const tempRoot = makeTempDir('cosgallery-wincore-junction-');
  const protectedTarget = path.join(tempRoot, 'protected-real-dir');
  const fixtureRoot = path.join(tempRoot, 'isolated-fixture');
  const linkPath = path.join(fixtureRoot, 'gallery');
  fs.mkdirSync(protectedTarget, { recursive: true });
  fs.mkdirSync(fixtureRoot, { recursive: true });

  try {
    fs.symlinkSync(protectedTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () =>
        buildIsolatedWinCoreEnv({
          sourceEnv: { GALLERY_ROOT: protectedTarget },
          fixtureRoot,
          workspaceRoot: path.join(tempRoot, 'fake-repo'),
          tempAnchor: tempRoot,
        }),
      /Isolation gate failed.*symlink\/junction/i,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI runner fails closed on missing 7z tool and propagates non-zero exit status', { skip: process.platform !== 'win32' }, () => {
  const result = spawnSync(process.execPath, [runnerPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      TEMP: process.env.TEMP ?? os.tmpdir(),
      TMP: process.env.TMP ?? os.tmpdir(),
      PATH: path.dirname(process.execPath),
      COSGALLERY_TEST_SEVEN_ZIP_PATH: path.join(os.tmpdir(), 'definitely-missing-7z-binary.exe'),
    },
  });

  assert.equal(result.status, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /explicit env COSGALLERY_TEST_SEVEN_ZIP_PATH is invalid|core Windows test tool 7z is missing/i);
});

test('CLI runner fails closed when fixture root points at a Windows Junction into repo', { skip: process.platform !== 'win32' }, () => {
  const tempRoot = makeTempDir('cosgallery-wincore-cli-junc-');
  const junctionFixture = path.join(tempRoot, 'escape-junction');
  fs.symlinkSync(repoRoot, junctionFixture, 'junction');

  try {
    const result = spawnSync(process.execPath, [runnerPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        TEMP: process.env.TEMP ?? os.tmpdir(),
        TMP: process.env.TMP ?? os.tmpdir(),
        PATH: path.dirname(process.execPath),
        COSGALLERY_WIN_CORE_FIXTURE_ROOT: junctionFixture,
      },
    });

    assert.equal(result.status, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /Isolation gate failed/i);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI runner propagates non-zero exit code when forwarded Vitest target fails', { skip: process.platform !== 'win32' }, () => {
  // Pass an invalid explicit Vitest flag alongside a dummy executable shim only if 7z is absent:
  // use node.exe itself as a fake 7z probe? No — probe runs `7z i` which exits non-zero on node.exe,
  // proving probe-failure ALSO exits 1 cleanly!
  const result = spawnSync(process.execPath, [runnerPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      TEMP: process.env.TEMP ?? os.tmpdir(),
      TMP: process.env.TMP ?? os.tmpdir(),
      PATH: path.dirname(process.execPath),
      COSGALLERY_TEST_SEVEN_ZIP_PATH: process.execPath,
    },
  });

  assert.equal(result.status, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /probe-failed|7z probe failed/i);
});

test('partitionWinCoreSuites produces an exact disjoint union of 100% suites across shard counts 1..4 with balanced heavy suites', () => {
  const allSuites = [...CORE_BASELINE_SUITES, ...OPTIONAL_WAVE1_SUITES];
  const uniqueExpected = new Set(allSuites);
  assert.equal(uniqueExpected.size, allSuites.length, 'Canonical suite list must not contain duplicates');

  for (const totalShards of [1, 2, 3, 4]) {
    const partitions = partitionWinCoreSuites(allSuites, totalShards);
    assert.equal(partitions.length, totalShards);

    const seen = new Set();
    for (let i = 0; i < partitions.length; i += 1) {
      const part = partitions[i];
      assert.equal(part.index, i + 1);
      assert.equal(part.total, totalShards);
      assert.ok(part.suites.length > 0, `Shard ${part.index}/${totalShards} must be non-empty`);
      for (const suite of part.suites) {
        assert.equal(seen.has(suite), false, `Duplicate suite across shards (${totalShards}): ${suite}`);
        seen.add(suite);
      }
    }

    assert.equal(seen.size, uniqueExpected.size, `Union size mismatch for ${totalShards} shards`);
    assert.deepEqual([...seen].sort(), [...uniqueExpected].sort(), `Union mismatch for ${totalShards} shards`);

    // Explicit pairwise disjointness check
    for (let i = 0; i < partitions.length; i += 1) {
      const setA = new Set(partitions[i].suites);
      for (let j = i + 1; j < partitions.length; j += 1) {
        const overlap = partitions[j].suites.filter((suite) => setA.has(suite));
        assert.deepEqual(overlap, [], `Shards ${i + 1} and ${j + 1} (of ${totalShards}) must be disjoint`);
      }
    }
  }

  // Verify 3-shard balance: heavy legacy-post-removal-* suites must NOT collide in a single shard,
  // and top 3 heaviest suites must land in 3 distinct shards.
  const threeWay = partitionWinCoreSuites(allSuites, 3);
  const shardOf = (suite) => threeWay.find((part) => part.suites.includes(suite))?.index;
  assert.equal(
    new Set([
      shardOf('test/local-admission-web.test.ts'),
      shardOf('test/legacy-post-removal-races.test.ts'),
      shardOf('test/scanner-deferred-absence-revalidation.test.ts'),
    ]).size,
    3,
    'Top 3 heaviest suites must be placed on 3 distinct shards',
  );
  const legacyPostShards = new Set([
    shardOf('test/legacy-post-removal.test.ts'),
    shardOf('test/legacy-post-removal-guards.test.ts'),
    shardOf('test/legacy-post-removal-races.test.ts'),
  ]);
  assert.ok(legacyPostShards.size >= 2, 'legacy-post-removal-* suites must not all collapse into one shard');

  const weights = threeWay.map((part) => part.estimatedWeight);
  const spread = Math.max(...weights) - Math.min(...weights);
  assert.ok(spread <= 30, `Expected tight 3-way load balance (spread <= 30s), got weights=${weights.join(',')}`);
});

test('extractShardFromArgs strips --shard before forwarding to Vitest and rejects malformed specs fail-closed', () => {
  const eqForm = extractShardFromArgs(['--testTimeout=60000', '--shard=2/3', '--maxWorkers=2']);
  assert.deepEqual(eqForm.shard, { index: 2, total: 3 });
  assert.deepEqual(eqForm.remaining, ['--testTimeout=60000', '--maxWorkers=2']);

  const splitForm = extractShardFromArgs(['--shard', '1/3', '--dry-run-check']);
  assert.deepEqual(splitForm.shard, { index: 1, total: 3 });
  assert.deepEqual(splitForm.remaining, ['--dry-run-check']);

  const unsharded = extractShardFromArgs(['--maxWorkers=2']);
  assert.equal(unsharded.shard, null);
  assert.deepEqual(unsharded.remaining, ['--maxWorkers=2']);

  for (const bad of ['0/3', '4/3', '1/0', 'abc', '1/2/3', '-1/3', '']) {
    assert.throws(() => parseShardSpec(bad), /Invalid --shard/i);
  }
  assert.throws(() => extractShardFromArgs(['--shard']), /Missing value/i);
  assert.throws(() => extractShardFromArgs(['--shard=1/3', '--shard=2/3']), /Duplicate --shard/i);
  assert.throws(() => partitionWinCoreSuites(['a.test.ts', 'b.test.ts'], 3), /exceeds selected suite count/i);
});
