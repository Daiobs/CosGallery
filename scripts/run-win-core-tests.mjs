import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isolatedTestEnvironment } from './test-environment.mjs';

export function resolveNearestRealPath(targetPath) {
  let cursor = path.resolve(targetPath);
  const suffix = [];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(targetPath);
    }
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  let realBase;
  try {
    realBase = realpathSync.native(cursor);
  } catch {
    realBase = cursor;
  }
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

export function normalizeForCompare(targetPath, platform = process.platform) {
  const resolved = path.resolve(targetPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrWithin(parentPath, childPath, platform = process.platform) {
  const rel = path.relative(
    normalizeForCompare(parentPath, platform),
    normalizeForCompare(childPath, platform),
  );
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function pathsOverlap(firstPath, secondPath, platform = process.platform) {
  return (
    isSameOrWithin(firstPath, secondPath, platform) ||
    isSameOrWithin(secondPath, firstPath, platform)
  );
}

export function findSymlinkSegment(rootAnchor, targetPath) {
  const resolvedAnchor = path.resolve(rootAnchor);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedAnchor, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return resolvedTarget;
  }
  const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  let cursor = resolvedAnchor;
  for (const segment of ['', ...segments]) {
    cursor = segment ? path.join(cursor, segment) : resolvedAnchor;
    if (!existsSync(cursor)) {
      break;
    }
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      return cursor;
    }
  }
  return null;
}

const repoRoot = resolveNearestRealPath(fileURLToPath(new URL('../', import.meta.url)));

const TOOL_ENV_VARS = {
  '7z': ['COSGALLERY_TEST_SEVEN_ZIP_PATH', 'SEVEN_ZIP_PATH'],
  ffmpeg: ['COSGALLERY_TEST_FFMPEG_PATH', 'FFMPEG_PATH'],
  ffprobe: ['COSGALLERY_TEST_FFPROBE_PATH', 'FFPROBE_PATH'],
};

const STANDARD_WINDOWS_PATHS = {
  '7z': [
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ],
  ffmpeg: [],
  ffprobe: [],
};

const BUSINESS_PATH_ENV_KEYS = [
  'DATA_ROOT',
  'DATA_DIR',
  'DB_DIR',
  'GALLERY_ROOT',
  'THUMBNAILS_DIR',
  'PREVIEWS_DIR',
  'BACKUP_ROOT',
  'APP_ENV_FILE',
  'APP_RUN_CONFIG_FILE',
  'DOTENV_CONFIG_PATH',
  'LOCAL_INGEST_INBOX_ROOT',
  'LOCAL_INGEST_PROCESSING_ROOT',
  'LOCAL_ADMISSION_WAITING_ROOT',
];

const STRIPPED_ENV_KEYS = new Set([
  ...BUSINESS_PATH_ENV_KEYS,
  'TMP',
  'TEMP',
  'TMPDIR',
  'LOCAL_INGEST_ARCHIVE_PASSWORD',
  'LOCAL_INGEST_SEVEN_ZIP_PATH',
  'ARCHIVE_BRIDGE_TOKEN',
  'BACKUP_AUTO_ENABLED',
  'BACKUP_INTERVAL_HOURS',
  'BACKUP_RETAIN_DAILY',
  'BACKUP_RETAIN_WEEKLY',
  'BACKUP_ROOT_REQUIRE_MOUNT',
  'LOCAL_INGEST_STARTUP_SCAN',
  'SERVER_HOST',
  'SERVER_ALLOWED_HOSTS',
  'SERVER_PORT',
  'DEV_SERVER_PORT',
  'DEV_CLIENT_PORT',
  'PUBLIC_DEMO_MODE',
  'COS_GALLERY_MODE',
  'CSRF_TRUSTED_ORIGINS',
  'GALLERY_EXCLUDED_FOLDERS',
  'FFMPEG_VIDEO_ENCODER',
  'SCAN_MEDIA_ERROR_MODE',
  'SCAN_DISCOVERY_CONCURRENCY',
  'SCAN_DERIVATIVE_CONCURRENCY',
  'IMAGE_DETAIL_SOURCE',
  'DERIVATIVE_MODE',
  'LOG_VERBOSE',
]);

export const CORE_BASELINE_SUITES = [
  'test/binary-discovery.test.ts',
  'test/trusted-seven-zip.test.ts',
  'test/permanent-deletion.test.ts',
  'test/legacy-post-removal.test.ts',
  'test/legacy-post-removal-guards.test.ts',
  'test/legacy-post-removal-races.test.ts',
  'test/work-removal.test.ts',
  'test/work-removal-guards.test.ts',
  'test/local-folder-admission.test.ts',
  'test/local-admission-web.test.ts',
  'test/local-admission-parent-cleanup.test.ts',
  'test/local-ingest-hardening.test.ts',
  'test/application-recovery-core.test.ts',
];

export const OPTIONAL_WAVE1_SUITES = [
  'test/derivative-gc-lifecycle.test.ts',
  'test/persistence-fail-closed.test.ts',
  'test/scan-safety-gate.test.ts',
  'test/storage-topology-validator.test.ts',
  'test/shutdown-coordinator.test.ts',
  'test/library-relocation-and-identity.test.ts',
  'test/readiness-and-diagnostics.test.ts',
  'test/runtime-hardening.test.ts',
  'test/archive-bridge-security.test.ts',
  'test/private-fs-acl.test.ts',
  'test/video-derivative-strategy.test.ts',
  'test/watcher-opt-in.test.ts',
  'test/quick-rescan-and-cancel.test.ts',
  'test/scanner-deferred-absence-revalidation.test.ts',
  'test/storage-volumes-foundation.test.ts',
  'test/storage-volumes-pr6b.test.ts',
  'test/storage-volumes-pr6b-r2-review.test.ts',
  'test/storage-volumes-pr6b-r3-review.test.ts',
  'test/storage-volumes-pr6c.test.ts',
  'test/storage-volumes-pr6c-review.test.ts',
  'test/wave6-p0-p1-hardening.test.ts',
  'test/ingest-and-volume-confirmed-bugs.test.ts',
  'test/server-instance-ownership-lock.test.ts',
  'test/application-recovery-concurrency.test.ts',
  'test/migration-manifest-compat.test.ts',
  'test/governance-stage1-unpack-and-shutdown.test.ts',
  'test/governance-stage1-review-recovery.test.ts',
  'test/governance-stage1-volume-rebind.test.ts',
  'test/governance-stage2-wave1b.test.ts',
  'test/governance-stage2-work-identity.test.ts',
  'test/governance-stage2-upstream-radar.test.ts',
  'test/phase1-local-identity-and-hygiene.test.ts',
  'test/phase2a-costuan-retirement.test.ts',
  'test/phase2b-costuan-code-retirement.test.ts',
  'test/upstream-multisource-platform.test.ts',
  'test/costuan-upstream-adapter.test.ts',
  'test/post-pr78-rsi-a-hardening.test.ts',
];

// Empirically measured Windows CI suite weights (seconds, with Defender exclusion and
// lazy-app fixture) used for LPT greedy bin-packing so all shards finish evenly.
export const SUITE_WEIGHT_SECONDS = {
  'test/legacy-post-removal-races.test.ts': 187,
  'test/work-removal.test.ts': 97,
  'test/legacy-post-removal-guards.test.ts': 79,
  'test/scanner-deferred-absence-revalidation.test.ts': 76,
  'test/storage-volumes-pr6b-r2-review.test.ts': 59,
  'test/wave6-p0-p1-hardening.test.ts': 57,
  'test/scan-safety-gate.test.ts': 56,
  'test/storage-volumes-pr6c-review.test.ts': 48,
  'test/permanent-deletion.test.ts': 46,
  'test/persistence-fail-closed.test.ts': 44,
  'test/application-recovery-core.test.ts': 39,
  'test/local-admission-web.test.ts': 38,
  'test/migration-manifest-compat.test.ts': 38,
  'test/local-folder-admission.test.ts': 38,
  'test/storage-volumes-foundation.test.ts': 35,
  'test/legacy-post-removal.test.ts': 34,
  'test/library-relocation-and-identity.test.ts': 33,
  'test/storage-volumes-pr6b.test.ts': 27,
  'test/derivative-gc-lifecycle.test.ts': 26,
  'test/quick-rescan-and-cancel.test.ts': 26,
  'test/storage-volumes-pr6b-r3-review.test.ts': 25,
  'test/storage-volumes-pr6c.test.ts': 25,
  'test/governance-stage1-volume-rebind.test.ts': 25,
  'test/ingest-and-volume-confirmed-bugs.test.ts': 22,
  'test/server-instance-ownership-lock.test.ts': 22,
  'test/application-recovery-concurrency.test.ts': 12,
  'test/governance-stage1-review-recovery.test.ts': 12,
  'test/archive-bridge-security.test.ts': 8,
  'test/governance-stage1-unpack-and-shutdown.test.ts': 8,
  'test/governance-stage2-wave1b.test.ts': 5,
  'test/governance-stage2-work-identity.test.ts': 5,
  'test/governance-stage2-upstream-radar.test.ts': 5,
  'test/phase1-local-identity-and-hygiene.test.ts': 6,
  'test/phase2a-costuan-retirement.test.ts': 10,
  'test/phase2b-costuan-code-retirement.test.ts': 2,
  'test/upstream-multisource-platform.test.ts': 6,
  'test/costuan-upstream-adapter.test.ts': 5,
  'test/post-pr78-rsi-a-hardening.test.ts': 10,
  'test/storage-topology-validator.test.ts': 7,
  'test/shutdown-coordinator.test.ts': 6,
  'test/local-ingest-hardening.test.ts': 4,
  'test/private-fs-acl.test.ts': 3,
  'test/runtime-hardening.test.ts': 3,
  'test/readiness-and-diagnostics.test.ts': 2,
  'test/work-removal-guards.test.ts': 1,
  'test/video-derivative-strategy.test.ts': 1,
  'test/watcher-opt-in.test.ts': 1,
  'test/binary-discovery.test.ts': 1,
  'test/local-admission-parent-cleanup.test.ts': 1,
  'test/trusted-seven-zip.test.ts': 1,
};

const DEFAULT_SUITE_WEIGHT_SECONDS = 12;

export function parseShardSpec(rawSpec) {
  if (typeof rawSpec !== 'string') {
    throw new Error('Invalid --shard specification: expected <index>/<total>');
  }
  const match = /^(\d+)\/(\d+)$/.exec(rawSpec.trim());
  if (!match) {
    throw new Error(`Invalid --shard specification "${rawSpec}": expected <index>/<total> (e.g. 1/3)`);
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`Invalid --shard total "${rawSpec}": total must be >= 1`);
  }
  if (!Number.isInteger(index) || index < 1 || index > total) {
    throw new Error(`Invalid --shard index "${rawSpec}": index must be between 1 and ${total}`);
  }
  return { index, total };
}

export function extractShardFromArgs(rawArgs) {
  let shard = null;
  const remaining = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--shard') {
      if (shard !== null) {
        throw new Error('Duplicate --shard argument is not allowed');
      }
      const next = rawArgs[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Missing value for --shard (expected <index>/<total>)');
      }
      shard = parseShardSpec(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--shard=')) {
      if (shard !== null) {
        throw new Error('Duplicate --shard argument is not allowed');
      }
      shard = parseShardSpec(arg.slice('--shard='.length));
      continue;
    }
    remaining.push(arg);
  }
  return { shard, remaining };
}

export function partitionWinCoreSuites(suites, totalShards, weights = SUITE_WEIGHT_SECONDS) {
  if (!Array.isArray(suites) || suites.length === 0) {
    throw new Error('Cannot partition an empty win-core suite list');
  }
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid shard count "${totalShards}": expected integer >= 1`);
  }
  if (totalShards > suites.length) {
    throw new Error(`Shard count (${totalShards}) exceeds selected suite count (${suites.length})`);
  }
  if (totalShards === 1) {
    const totalWeight = suites.reduce((sum, s) => sum + (weights[s] ?? DEFAULT_SUITE_WEIGHT_SECONDS), 0);
    return [{ index: 1, total: 1, suites: [...suites], estimatedWeight: totalWeight }];
  }

  const ranked = suites.map((suite, order) => ({
    suite,
    order,
    weight: weights[suite] ?? DEFAULT_SUITE_WEIGHT_SECONDS,
  }));
  ranked.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.order - b.order));

  const buckets = Array.from({ length: totalShards }, (_, idx) => ({
    index: idx + 1,
    total: totalShards,
    suites: [],
    estimatedWeight: 0,
  }));

  for (const item of ranked) {
    let target = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].estimatedWeight < target.estimatedWeight) {
        target = buckets[i];
      }
    }
    target.suites.push(item.suite);
    target.estimatedWeight += item.weight;
  }

  return buckets;
}

const VIDEO_TEST_CASES = [];

function getEnvValue(env, key, platform = process.platform) {
  if (Object.prototype.hasOwnProperty.call(env, key)) {
    return env[key];
  }
  if (platform === 'win32') {
    const lower = key.toLowerCase();
    const matched = Object.keys(env).find((entry) => entry.toLowerCase() === lower);
    if (matched !== undefined) {
      return env[matched];
    }
  }
  return undefined;
}

function validateFilePath(candidatePath) {
  if (candidatePath.includes('\0')) {
    return { valid: false, reason: 'path contains NUL byte' };
  }
  const resolved = path.resolve(candidatePath);
  try {
    const stat = statSync(resolved);
    if (!stat.isFile()) {
      return { valid: false, reason: `path is not a regular file: ${resolved}` };
    }
    return { valid: true, resolved };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return {
      valid: false,
      reason: code ? `file unavailable (${code}): ${resolved}` : `file unavailable: ${resolved}`,
    };
  }
}

export function discoverBinary(tool, env, platform = process.platform) {
  const envVars = TOOL_ENV_VARS[tool];

  for (const envVar of envVars) {
    const rawValue = getEnvValue(env, envVar, platform);
    if (rawValue === undefined) {
      continue;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const check = validateFilePath(trimmed);
    if (check.valid) {
      return { tool, path: check.resolved, source: 'env', envVar };
    }
    return {
      tool,
      path: null,
      source: 'missing',
      envVar,
      reason: `explicit env ${envVar} is invalid (${check.reason}); refusing silent fallback`,
    };
  }

  const pathValue = getEnvValue(env, 'PATH', platform);
  if (pathValue) {
    const candidates = platform === 'win32' ? [`${tool}.exe`, tool] : [tool];
    const delimiter = platform === 'win32' ? ';' : ':';
    for (const rawEntry of pathValue.split(delimiter)) {
      const trimmed = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim();
      if (!trimmed) {
        continue;
      }
      for (const candidateName of candidates) {
        const check = validateFilePath(path.join(trimmed, candidateName));
        if (check.valid) {
          return { tool, path: check.resolved, source: 'path' };
        }
      }
    }
  }

  if (platform === 'win32') {
    for (const standardCandidate of STANDARD_WINDOWS_PATHS[tool]) {
      const check = validateFilePath(standardCandidate);
      if (check.valid) {
        return { tool, path: check.resolved, source: 'standard' };
      }
    }
  }

  const searched = [
    ...envVars,
    'PATH',
    ...(platform === 'win32' && STANDARD_WINDOWS_PATHS[tool].length > 0
      ? [`standard Windows locations (${STANDARD_WINDOWS_PATHS[tool].join(', ')})`]
      : []),
  ];

  return {
    tool,
    path: null,
    source: 'missing',
    reason: `${tool} executable not found via ${searched.join(', ')}`,
  };
}

export function buildIsolatedWinCoreEnv({
  sourceEnv,
  fixtureRoot,
  workspaceRoot = repoRoot,
  tempAnchor = os.tmpdir(),
  platform = process.platform,
  extraForbiddenPaths = [],
}) {
  const canonicalTempAnchor = resolveNearestRealPath(tempAnchor);
  const resolvedWorkspace = resolveNearestRealPath(workspaceRoot);
  const rawFixtureRoot = path.resolve(fixtureRoot);

  // Reject any symlink/junction on or inside the fixture root path relative to tempAnchor.
  const fixtureSymlink = findSymlinkSegment(canonicalTempAnchor, rawFixtureRoot);
  if (fixtureSymlink) {
    throw new Error(
      `Isolation gate failed: fixture root contains symlink/junction segment at ${fixtureSymlink}`,
    );
  }

  const canonicalFixtureRoot = resolveNearestRealPath(rawFixtureRoot);
  if (normalizeForCompare(canonicalTempAnchor, platform) === normalizeForCompare(canonicalFixtureRoot, platform)) {
    throw new Error('Isolation gate failed: fixture root must be a dedicated subdirectory of the temp anchor.');
  }
  if (!isSameOrWithin(canonicalTempAnchor, canonicalFixtureRoot, platform)) {
    throw new Error(
      `Isolation gate failed: fixture root (${canonicalFixtureRoot}) escapes temp anchor (${canonicalTempAnchor})`,
    );
  }

  // Capture all inherited business paths BEFORE stripping so we prove our temp roots never intersect them.
  const inheritedForbidden = [];
  for (const key of BUSINESS_PATH_ENV_KEYS) {
    const value = getEnvValue(sourceEnv, key, platform);
    if (typeof value === 'string' && value.trim().length > 0) {
      const resolvedValue = path.isAbsolute(value.trim())
        ? value.trim()
        : path.resolve(resolvedWorkspace, value.trim());
      inheritedForbidden.push({ label: `env:${key}`, path: resolveNearestRealPath(resolvedValue) });
    }
  }

  const forbiddenPaths = [
    { label: 'workspaceRoot', path: resolvedWorkspace },
    { label: 'workspaceData', path: resolveNearestRealPath(path.join(resolvedWorkspace, 'data')) },
    { label: 'workspaceBackup', path: resolveNearestRealPath(path.join(resolvedWorkspace, 'data_backup')) },
    { label: 'workspaceEnv', path: resolveNearestRealPath(path.join(resolvedWorkspace, '.env')) },
    { label: 'workspaceRun', path: resolveNearestRealPath(path.join(resolvedWorkspace, '.run')) },
    ...inheritedForbidden,
    ...extraForbiddenPaths.map((p, idx) => ({ label: `forbidden[${idx}]`, path: resolveNearestRealPath(p) })),
  ];

  // Build isolated environment overrides via the repository's canonical isolatedTestEnvironment().
  const isolatedOverrides = {
    ...isolatedTestEnvironment(canonicalFixtureRoot, { nodeEnv: 'test' }),
    // Vitest and its forks derive fresh PID-specific roots from os.tmpdir(), not DATA_ROOT.
    TMP: canonicalFixtureRoot,
    TEMP: canonicalFixtureRoot,
    TMPDIR: canonicalFixtureRoot,
    DOTENV_CONFIG_PATH: path.join(canonicalFixtureRoot, 'test.env'),
    LOCAL_INGEST_INBOX_ROOT: path.join(canonicalFixtureRoot, 'inbox'),
    LOCAL_INGEST_PROCESSING_ROOT: path.join(canonicalFixtureRoot, 'processing'),
    LOCAL_ADMISSION_WAITING_ROOT: path.join(canonicalFixtureRoot, 'waiting'),
  };

  const effectivePaths = [
    { label: 'fixtureRoot', path: canonicalFixtureRoot },
    ...BUSINESS_PATH_ENV_KEYS
      .filter((key) => typeof isolatedOverrides[key] === 'string' && isolatedOverrides[key].length > 0)
      .map((key) => ({ label: key, path: isolatedOverrides[key] })),
  ];

  for (const effective of effectivePaths) {
    const symlinkSeg = findSymlinkSegment(canonicalFixtureRoot, effective.path);
    if (symlinkSeg) {
      throw new Error(
        `Isolation gate failed: effective ${effective.label} (${effective.path}) traverses symlink/junction at ${symlinkSeg}`,
      );
    }
    const canonicalEffective = resolveNearestRealPath(effective.path);
    if (!isSameOrWithin(canonicalFixtureRoot, canonicalEffective, platform)) {
      throw new Error(
        `Isolation gate failed: effective ${effective.label} (${canonicalEffective}) resolves outside isolated fixture root (${canonicalFixtureRoot})`,
      );
    }
    for (const forbidden of forbiddenPaths) {
      if (pathsOverlap(canonicalEffective, forbidden.path, platform)) {
        throw new Error(
          `Isolation gate failed: effective ${effective.label} (${canonicalEffective}) overlaps protected ${forbidden.label} (${forbidden.path})`,
        );
      }
    }
  }

  // Strip business/config/credential keys and apply isolated overrides.
  const sanitized = {};
  const stripped = [];
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) {
      stripped.push(key);
      continue;
    }
    sanitized[key] = value;
  }

  Object.assign(sanitized, isolatedOverrides);
  const pathKey = Object.keys(sanitized).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  sanitized[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${sanitized[pathKey] ?? ''}`;
  sanitized.COSGALLERY_REQUIRE_WIN_CORE_TOOLS = '1';

  return {
    sanitized,
    stripped,
    canonicalFixtureRoot,
    verifiedEffectiveCount: effectivePaths.length,
    verifiedForbiddenCount: forbiddenPaths.length,
  };
}

function probeVersion(tool, resolvedPath, env) {
  if (!resolvedPath) {
    return { ok: false, version: '-', detail: 'not found' };
  }
  const args = tool === '7z' ? ['i'] : ['-version'];
  const result = spawnSync(resolvedPath, args, {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    return { ok: false, version: '-', detail: result.error.message };
  }
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const firstLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (result.status !== 0) {
    return {
      ok: false,
      version: firstLine ?? '-',
      detail: `exit code ${result.status ?? 'unknown'}`,
    };
  }
  return { ok: true, version: firstLine ?? '(empty version output)', detail: null };
}

function printDiagnosticTable(rows) {
  const headers = ['tool', 'source', 'version', 'status'];
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length)),
  );
  const formatRow = (cells) =>
    cells.map((cell, index) => cell.padEnd(widths[index])).join(' | ');
  console.log(formatRow(headers));
  console.log(widths.map((width) => '-'.repeat(width)).join('-+-'));
  for (const row of rows) {
    console.log(formatRow(row));
  }
}

export function runWinCoreCli(argv = process.argv.slice(2), env = process.env) {
  if (process.platform !== 'win32') {
    console.error(`[win-core] ERROR: test:server:win-core requires Windows (win32); current platform is ${process.platform}.`);
    process.exit(1);
  }

  const customFixtureRoot = getEnvValue(env, 'COSGALLERY_WIN_CORE_FIXTURE_ROOT');
  const fixtureRoot = customFixtureRoot && customFixtureRoot.trim().length > 0
    ? customFixtureRoot.trim()
    : path.join(resolveNearestRealPath(os.tmpdir()), `cosgallery-win-core-${process.pid}`);

  let isolated;
  try {
    isolated = buildIsolatedWinCoreEnv({
      sourceEnv: env,
      fixtureRoot,
      workspaceRoot: repoRoot,
    });
    // mkdtemp callers require an existing directory. Do not create it until the isolation gate passes.
    mkdirSync(isolated.canonicalFixtureRoot, { recursive: true });
  } catch (error) {
    console.error(`[win-core] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const { sanitized: childEnv, stripped, canonicalFixtureRoot, verifiedEffectiveCount, verifiedForbiddenCount } = isolated;
  console.log(
    `[win-core] Isolation gate verified: ${verifiedEffectiveCount} effective test paths inside isolated temp root, disjoint from ${verifiedForbiddenCount} protected paths (0 symlinks/junctions).`,
  );
  if (stripped.length > 0) {
    console.log(`[win-core] Stripped & overridden ${stripped.length} inherited business/config env vars: ${stripped.join(', ')}`);
  }

  // Discover 7z, ffmpeg, ffprobe and probe version headers (never log personal absolute paths).
  const sevenZip = discoverBinary('7z', childEnv);
  const ffmpeg = discoverBinary('ffmpeg', childEnv);
  const ffprobe = discoverBinary('ffprobe', childEnv);

  const probes = [sevenZip, ffmpeg, ffprobe].map((entry) => {
    const probe = probeVersion(entry.tool, entry.path, childEnv);
    let status;
    if (!entry.path) {
      status = entry.tool === '7z' ? 'MISSING (required)' : 'missing (optional)';
    } else if (!probe.ok) {
      status = `probe-failed (${probe.detail})`;
    } else {
      status = 'ok';
    }
    const sourceLabel = entry.envVar ? `${entry.source}:${entry.envVar}` : entry.source;
    return { entry, probe, status, sourceLabel };
  });

  console.log('[win-core] Binary discovery & version probe:');
  printDiagnosticTable(probes.map(({ entry, probe, status, sourceLabel }) => [
    entry.tool,
    sourceLabel,
    probe.version,
    status,
  ]));

  // Fail closed if 7z is missing or unusable.
  const sevenZipProbe = probes[0];
  if (!sevenZip.path || !sevenZipProbe.probe.ok) {
    const reason = !sevenZip.path
      ? sevenZip.reason
      : `7z probe failed (${sevenZipProbe.probe.detail})`;
    console.error(
      `[win-core] ERROR: core Windows test tool 7z is missing or unusable (${reason}); set COSGALLERY_TEST_SEVEN_ZIP_PATH or install 7-Zip at standard PATH / C:\\Program Files\\7-Zip\\7z.exe`,
    );
    process.exit(1);
  }

  const strictMedia = getEnvValue(childEnv, 'COSGALLERY_REQUIRE_WIN_CORE_MEDIA_TOOLS') === '1';
  const missingMedia = probes.slice(1).filter(({ entry, probe }) => !entry.path || !probe.ok);
  if (missingMedia.length > 0) {
    const detail = missingMedia
      .map(({ entry, probe }) => `${entry.tool}: ${!entry.path ? entry.reason : `probe failed (${probe.detail})`}`)
      .join('; ');
    if (strictMedia) {
      console.error(
        `[win-core] ERROR: core Windows media test tools are missing or unusable (${detail}); set COSGALLERY_TEST_FFMPEG_PATH and COSGALLERY_TEST_FFPROBE_PATH or add ffmpeg/ffprobe to PATH`,
      );
      process.exit(1);
    }
    const skipNote = VIDEO_TEST_CASES.length > 0
      ? ` Video cases that will skip: ${VIDEO_TEST_CASES.join(' | ')}.`
      : ' No Windows Core suites currently skip when optional media tools are absent.';
    console.warn(
      `[win-core] WARN: optional media tools unavailable (${detail}).${skipNote}`,
    );
  }

  const serverDir = path.join(repoRoot, 'server');
  const missingCoreSuites = CORE_BASELINE_SUITES.filter((relPath) => !existsSync(path.join(serverDir, relPath)));
  if (missingCoreSuites.length > 0) {
    console.error(`[win-core] ERROR: required core baseline test suites are missing under server/: ${missingCoreSuites.join(', ')}`);
    process.exit(1);
  }

  const presentOptionalSuites = OPTIONAL_WAVE1_SUITES.filter((relPath) => existsSync(path.join(serverDir, relPath)));
  const absentOptionalSuites = OPTIONAL_WAVE1_SUITES.filter((relPath) => !existsSync(path.join(serverDir, relPath)));
  const selectedSuites = [...CORE_BASELINE_SUITES, ...presentOptionalSuites];

  console.log(
    `[win-core] Selected ${selectedSuites.length} suites (${CORE_BASELINE_SUITES.length} core baseline + ${presentOptionalSuites.length} optional Wave 1+ present).`,
  );
  if (presentOptionalSuites.length > 0) {
    console.log(`[win-core] Included optional Wave 1+ suites: ${presentOptionalSuites.join(', ')}`);
  }
  if (absentOptionalSuites.length > 0) {
    console.log(`[win-core] Optional Wave 1+ suites not yet present (auto-included when added): ${absentOptionalSuites.join(', ')}`);
  }

  const rawForwardedArgs = argv[0] === '--' ? argv.slice(1) : argv;
  let parsedShard;
  try {
    parsedShard = extractShardFromArgs(rawForwardedArgs);
  } catch (error) {
    console.error(`[win-core] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  let suitesToRun = selectedSuites;
  if (parsedShard.shard) {
    let partitions;
    try {
      partitions = partitionWinCoreSuites(selectedSuites, parsedShard.shard.total);
    } catch (error) {
      console.error(`[win-core] ERROR: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    const activePartition = partitions[parsedShard.shard.index - 1];
    suitesToRun = activePartition.suites;
    console.log(
      `[win-core] Balanced shard ${activePartition.index}/${activePartition.total}: running ${suitesToRun.length}/${selectedSuites.length} suites (est. weight ${activePartition.estimatedWeight}s): ${suitesToRun.join(', ')}`,
    );
  }

  if (parsedShard.remaining.includes('--dry-run-check')) {
    console.log(`[win-core] Dry-run check passed (fixture root ready: ${path.basename(canonicalFixtureRoot)}, suites=${suitesToRun.length}).`);
    process.exit(0);
  }

  const forwardedArgs = [...parsedShard.remaining];
  const hasFlag = (name) => forwardedArgs.some((arg) => arg === name || arg.startsWith(`${name}=`));
  if (process.env.CI === 'true') {
    if (!hasFlag('--testTimeout')) {
      forwardedArgs.push('--testTimeout=60000');
    }
    if (!hasFlag('--hookTimeout')) {
      forwardedArgs.push('--hookTimeout=60000');
    }
    if (process.platform === 'win32' && !hasFlag('--maxWorkers')) {
      forwardedArgs.push('--maxWorkers=2');
    }
  }

  const vitestBin = path.join(serverDir, 'node_modules', 'vitest', 'vitest.mjs');
  const packageManager = process.env.npm_execpath;
  let child;
  if (packageManager && existsSync(packageManager)) {
    const vitestArgs = ['--dir', 'server', 'exec', 'vitest', 'run', '--config', 'vitest.config.ts', ...suitesToRun, ...forwardedArgs];
    child = spawn(process.execPath, [packageManager, ...vitestArgs], {
      cwd: repoRoot,
      env: childEnv,
      stdio: 'inherit',
      windowsHide: true,
    });
  } else if (existsSync(vitestBin)) {
    child = spawn(process.execPath, [vitestBin, 'run', '--config', 'vitest.config.ts', ...suitesToRun, ...forwardedArgs], {
      cwd: serverDir,
      env: childEnv,
      stdio: 'inherit',
      windowsHide: true,
    });
  } else {
    console.error(`[win-core] ERROR: neither npm_execpath nor local Vitest entry (${vitestBin}) is available.`);
    process.exit(1);
  }

  const onInterrupt = () => child.kill('SIGINT');
  const onTerminate = () => child.kill('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);

  child.on('error', (error) => {
    console.error(`[win-core] ERROR: failed to launch Vitest via pnpm: ${error.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

const invokedPath = process.argv[1] ? resolveNearestRealPath(process.argv[1]) : '';
const currentPath = resolveNearestRealPath(fileURLToPath(import.meta.url));
if (normalizeForCompare(invokedPath) === normalizeForCompare(currentPath)) {
  runWinCoreCli();
}
