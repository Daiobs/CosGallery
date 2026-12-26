import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveBinary } from 'dbmate';

import { appConfig, repositoryRoot } from '../config/env.js';
import {
  assertPersistentDatabaseOpenAllowed,
  DatabaseOpenGuardError,
  isIsolatedTestDatabaseAllowed,
  openGuardedDatabase
} from './database-open-guard.js';
import { completeManagedCreatorMigration } from './managed-creator-migration.js';
import {
  assertNoActiveCreatorFolderCaseDuplicates,
  completeStorageVolumeBootstrap
} from './storage-volume-bootstrap.js';
import {
  applyBaselineCompatMigrations,
  assertNoLegacySchema,
  rebuildBaselineForeignKeys,
  tableHasColumn,
  tableExists
} from './schema-compat.js';
import { applySqliteRuntimePragmas } from './sqlite-pragmas.js';
import { log } from '../services/log-service.js';
import { storageService } from '../services/storage-service.js';
import { createApplicationRecoveryService } from '../services/application-recovery-service.js';
import { canUseTestMigrationTemplate, copyTestMigrationTemplate, TEST_DBMATE_FLAGS } from './test-migration-template.js';

export const BASELINE_MIGRATION_VERSION = '000001';
const CAPTION_MIGRATION_VERSION = '000002';
const FOLDER_SHARES_MIGRATION_VERSION = '000004';
const POSTS_MIGRATION_VERSION = '000005';
const COS_GALLERY_MIGRATION_VERSION = '000007';
const CREATOR_RATINGS_MIGRATION_VERSION = '000008';
const REDUNDANT_INDEX_MIGRATION_VERSION = '000027';
export const STORAGE_VOLUMES_MIGRATION_VERSION = '000034';
export const ARCHIVE_CATALOG_MIGRATION_VERSION = '000009';
const SCHEMA_MIGRATIONS_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY)';
const APP_SCHEMA_TABLES = [
  'folders',
  'images',
  'posts',
  'post_items',
  'creator_rating_sources',
  'places',
  'scan_runs',
  'app_settings',
  'folder_scan_state',
  'likes',
  'collections',
  'collection_items',
  'folder_share_links',
  'folder_share_passwords'
] as const;

export interface BaselineResult {
  baselineInserted: boolean;
  existingSchemaDetected: boolean;
}

export interface StartupMigrationResult {
  baselineInserted: boolean;
  databasePath: string;
  usedInMemoryDatabase: boolean;
}

export const STARTUP_VALIDATION_STAMP_FILENAME = '.startup-validation-stamp.json';
export const STARTUP_VALIDATION_STAMP_MAX_AGE_MS = 60_000;

export interface StartupValidationStamp {
  version: 1;
  databasePath: string;
  sizeBytes: number;
  mtimeMs: number;
  latestMigrationVersion: string;
  validatedAtMs: number;
  schemaSignature: string;
}

export interface BuildMigrationsFileEntry {
  filename: string;
  version: string | null;
  size: number;
  sha256: string;
}

export interface BuildMigrationsManifest {
  count: number;
  latestVersion: string | null;
  digest: string;
  files: BuildMigrationsFileEntry[];
}

export type MigrationCompatibilityErrorCode =
  | 'MIGRATION_MANIFEST_MISMATCH'
  | 'SCHEMA_AHEAD_OF_CODE'
  | 'UNKNOWN_APPLIED_MIGRATIONS';

export class MigrationCompatibilityError extends Error {
  constructor(
    readonly code: MigrationCompatibilityErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'MigrationCompatibilityError';
  }
}

export interface StartupMigrationOptions {
  databasePath?: string;
  migrationsDirectory?: string;
  buildInfoPath?: string;
  expectedMigrations?: BuildMigrationsManifest | null;
  /** Override compiled JS runtime detection for deterministic testing of missing build-info.json in production. */
  compiledRuntime?: boolean;
  spawnSyncImpl?: typeof spawnSync;
  allowRecentValidationStamp?: boolean;
  writeValidationStamp?: boolean;
  validationStampMaxAgeMs?: number;
}

let armedRecentValidationStampHandoff = false;

export function armRecentValidationStampHandoff(): void {
  armedRecentValidationStampHandoff = true;
}

export function resetRecentValidationStampHandoff(): void {
  armedRecentValidationStampHandoff = false;
}

function consumeArmedRecentValidationStampHandoff(): boolean {
  if (!armedRecentValidationStampHandoff) {
    return false;
  }
  armedRecentValidationStampHandoff = false;
  return true;
}

function canonicalizeDatabasePath(databasePath: string): string {
  const resolved = path.resolve(databasePath);
  try {
    return path.normalize(fs.realpathSync.native(resolved));
  } catch {
    return path.normalize(resolved);
  }
}

function foldDatabasePathForCompare(canonicalPath: string): string {
  return process.platform === 'win32' ? canonicalPath.toLocaleLowerCase() : canonicalPath;
}

export function getStartupValidationStampPath(databasePath: string): string {
  const canonicalPath = canonicalizeDatabasePath(databasePath);
  return path.join(path.dirname(canonicalPath), STARTUP_VALIDATION_STAMP_FILENAME);
}

function computeSchemaSignature(database: DatabaseSync): string {
  const rows = database
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
    .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function hasNonEmptyWalSidecar(canonicalDatabasePath: string): boolean {
  try {
    const walStat = fs.lstatSync(`${canonicalDatabasePath}-wal`);
    return walStat.isFile() && walStat.size > 0;
  } catch {
    return false;
  }
}

function canReuseRecentValidationStamp(
  databasePath: string,
  database: DatabaseSync,
  maxAgeMs: number
): { reusable: boolean; stampPath: string } {
  const canonicalPath = canonicalizeDatabasePath(databasePath);
  const stampPath = path.join(path.dirname(canonicalPath), STARTUP_VALIDATION_STAMP_FILENAME);
  try {
    const stampStat = fs.lstatSync(stampPath);
    if (!stampStat.isFile() || stampStat.isSymbolicLink() || stampStat.size > 64 * 1024) {
      return { reusable: false, stampPath };
    }
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as Partial<StartupValidationStamp>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      typeof parsed.databasePath !== 'string' ||
      typeof parsed.sizeBytes !== 'number' ||
      !Number.isFinite(parsed.sizeBytes) ||
      typeof parsed.mtimeMs !== 'number' ||
      !Number.isFinite(parsed.mtimeMs) ||
      typeof parsed.latestMigrationVersion !== 'string' ||
      parsed.latestMigrationVersion.length === 0 ||
      typeof parsed.validatedAtMs !== 'number' ||
      !Number.isFinite(parsed.validatedAtMs) ||
      typeof parsed.schemaSignature !== 'string' ||
      parsed.schemaSignature.length === 0
    ) {
      return { reusable: false, stampPath };
    }

    const ageMs = Date.now() - parsed.validatedAtMs;
    if (ageMs < 0 || ageMs > maxAgeMs) {
      return { reusable: false, stampPath };
    }

    if (
      foldDatabasePathForCompare(canonicalizeDatabasePath(parsed.databasePath)) !==
      foldDatabasePathForCompare(canonicalPath)
    ) {
      return { reusable: false, stampPath };
    }

    if (hasNonEmptyWalSidecar(canonicalPath)) {
      return { reusable: false, stampPath };
    }

    const dbStat = fs.statSync(canonicalPath);
    if (dbStat.size !== parsed.sizeBytes || dbStat.mtimeMs !== parsed.mtimeMs) {
      return { reusable: false, stampPath };
    }

    const latestMigrationVersion = appliedMigrationVersions(database).at(-1) ?? '';
    if (latestMigrationVersion !== parsed.latestMigrationVersion) {
      return { reusable: false, stampPath };
    }

    if (computeSchemaSignature(database) !== parsed.schemaSignature) {
      return { reusable: false, stampPath };
    }

    return { reusable: true, stampPath };
  } catch {
    return { reusable: false, stampPath };
  }
}

function writeStartupValidationStampBestEffort(
  databasePath: string,
  latestMigrationVersion: string,
  schemaSignature: string
): void {
  if (databasePath === ':memory:' || !latestMigrationVersion || !schemaSignature) {
    return;
  }

  let tmpPath: string | null = null;
  try {
    const canonicalPath = canonicalizeDatabasePath(databasePath);
    const dbStat = fs.statSync(canonicalPath);
    const stampPath = path.join(path.dirname(canonicalPath), STARTUP_VALIDATION_STAMP_FILENAME);
    const payload: StartupValidationStamp = {
      version: 1,
      databasePath: canonicalPath,
      sizeBytes: dbStat.size,
      mtimeMs: dbStat.mtimeMs,
      latestMigrationVersion,
      validatedAtMs: Date.now(),
      schemaSignature
    };
    tmpPath = `${stampPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tmpPath, stampPath);
    tmpPath = null;
  } catch {
    // Best-effort handoff stamp: never break migrations if the stamp cannot be written.
  } finally {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}

export function defaultMigrationsDirectory(): string {
  return path.join(repositoryRoot, 'server', 'db', 'migrations');
}

const MIGRATION_SHA256_RE = /^[0-9a-f]{64}$/;
const MIGRATION_VERSION_RE = /^(\d+)(?:_.*)?\.sql$/;

function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeSqlBytes(buffer: Buffer): Buffer {
  if (!buffer.includes(0x0d)) return buffer;
  const out = Buffer.allocUnsafe(buffer.length);
  let write = 0;
  for (let read = 0; read < buffer.length; read++) {
    if (buffer[read] === 0x0d && read + 1 < buffer.length && buffer[read + 1] === 0x0a) {
      continue;
    }
    out[write++] = buffer[read]!;
  }
  return out.subarray(0, write);
}

function extractMigrationVersion(filename: string): string | null {
  const match = MIGRATION_VERSION_RE.exec(filename);
  return match?.[1] ?? null;
}

function compareMigrationVersions(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const diff = BigInt(left) - BigInt(right);
    if (diff < 0n) return -1;
    if (diff > 0n) return 1;
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function computeLatestMigrationVersion(files: readonly BuildMigrationsFileEntry[]): string | null {
  let latest: string | null = null;
  for (const entry of files) {
    if (!entry.version) continue;
    if (latest === null || compareMigrationVersions(entry.version, latest) > 0) {
      latest = entry.version;
    }
  }
  return latest;
}

function computeMigrationsDigest(files: readonly BuildMigrationsFileEntry[]): string {
  const hash = createHash('sha256');
  for (const entry of files) {
    hash.update(`${entry.filename}\0${entry.sha256}\n`);
  }
  return hash.digest('hex');
}

function validateBuildMigrationsManifest(raw: unknown, sourceLabel: string): BuildMigrationsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Invalid migrations manifest in ${sourceLabel}: expected an object.`
    );
  }
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.files) || candidate.files.length === 0) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Invalid migrations manifest in ${sourceLabel}: files must be a non-empty array.`
    );
  }
  const files: BuildMigrationsFileEntry[] = [];
  const seenLower = new Set<string>();
  const seenVersions = new Set<string>();
  let previousFilename: string | null = null;
  for (const item of candidate.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Invalid migrations manifest entry in ${sourceLabel}.`
      );
    }
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.filename !== 'string' ||
      !entry.filename ||
      entry.filename.includes('/') ||
      entry.filename.includes('\\') ||
      entry.filename === '.' ||
      entry.filename === '..' ||
      !entry.filename.toLowerCase().endsWith('.sql') ||
      /[<>:"|?*\x00-\x1f]/.test(entry.filename) ||
      /[. ]$/.test(entry.filename)
    ) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Invalid migration filename in ${sourceLabel}: ${String(entry.filename)}.`
      );
    }
    if (previousFilename !== null && !(previousFilename < entry.filename)) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Migrations manifest in ${sourceLabel} must be strictly ordered by filename.`
      );
    }
    previousFilename = entry.filename;
    const lower = entry.filename.toLowerCase();
    if (seenLower.has(lower)) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Duplicate migration filename in ${sourceLabel}: ${entry.filename}.`
      );
    }
    seenLower.add(lower);
    const expectedVersion = extractMigrationVersion(entry.filename);
    if (entry.version !== expectedVersion) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Invalid migration version in ${sourceLabel} for ${entry.filename}.`
      );
    }
    if (expectedVersion !== null) {
      if (seenVersions.has(expectedVersion)) {
        throw new MigrationCompatibilityError(
          'MIGRATION_MANIFEST_MISMATCH',
          `Duplicate migration version in ${sourceLabel}: ${expectedVersion}.`
        );
      }
      seenVersions.add(expectedVersion);
    }
    if (
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== 'string' ||
      !MIGRATION_SHA256_RE.test(entry.sha256)
    ) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Invalid migration digest metadata in ${sourceLabel} for ${entry.filename}.`
      );
    }
    files.push({
      filename: entry.filename,
      version: expectedVersion,
      size: entry.size,
      sha256: entry.sha256
    });
  }
  const expectedLatest = computeLatestMigrationVersion(files);
  const expectedDigest = computeMigrationsDigest(files);
  if (
    candidate.count !== files.length ||
    candidate.latestVersion !== expectedLatest ||
    candidate.digest !== expectedDigest
  ) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Corrupt or inconsistent migrations manifest summary in ${sourceLabel}.`
    );
  }
  return {
    count: files.length,
    latestVersion: expectedLatest,
    digest: expectedDigest,
    files
  };
}

export function inspectInstalledMigrationsDirectory(migrationsDirectory: string): BuildMigrationsManifest {
  const resolved = path.resolve(migrationsDirectory);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Installed migrations directory is missing or inaccessible (${code ?? 'IO_ERROR'}): ${resolved}`
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Installed migrations path must be a regular directory (not a symlink or file): ${resolved}`
    );
  }
  const names = fs.readdirSync(resolved).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const files: BuildMigrationsFileEntry[] = [];
  const seenLower = new Set<string>();
  for (const name of names) {
    const fullPath = path.join(resolved, name);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Installed migrations directory contains an unsupported symlink: ${name}`
      );
    }
    if (!name.toLowerCase().endsWith('.sql')) continue;
    if (!stat.isFile()) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Installed migrations directory contains a non-file SQL entry: ${name}`
      );
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new MigrationCompatibilityError(
        'MIGRATION_MANIFEST_MISMATCH',
        `Installed migrations directory contains case-colliding SQL files: ${name}`
      );
    }
    seenLower.add(lower);
    const normalized = normalizeSqlBytes(fs.readFileSync(fullPath));
    files.push({
      filename: name,
      version: extractMigrationVersion(name),
      size: normalized.length,
      sha256: createHash('sha256').update(normalized).digest('hex')
    });
  }
  return {
    count: files.length,
    latestVersion: computeLatestMigrationVersion(files),
    digest: computeMigrationsDigest(files),
    files
  };
}

function defaultCompiledBuildInfoPath(): string {
  return fileURLToPath(new URL('../build-info.json', import.meta.url));
}

function readExpectedBuildMigrationsManifest(
  effectiveMigrationsDirectory: string,
  options: StartupMigrationOptions
): BuildMigrationsManifest | null {
  if (options.expectedMigrations !== undefined) {
    if (options.expectedMigrations === null) return null;
    return validateBuildMigrationsManifest(options.expectedMigrations, 'expectedMigrations');
  }

  const isDefaultMigrationsDir =
    options.migrationsDirectory === undefined ||
    normalizePathForCompare(effectiveMigrationsDirectory) === normalizePathForCompare(defaultMigrationsDirectory());

  if (options.buildInfoPath === undefined && !isDefaultMigrationsDir) {
    return null;
  }

  const buildInfoPath = path.resolve(options.buildInfoPath ?? defaultCompiledBuildInfoPath());
  const isCompiledRuntime = options.compiledRuntime ?? import.meta.url.endsWith('.js');
  const isCompiledProduction = isCompiledRuntime && process.env.NODE_ENV === 'production';
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(buildInfoPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      if (isCompiledProduction) {
        throw new MigrationCompatibilityError(
          'MIGRATION_MANIFEST_MISMATCH',
          'Compiled production installation is missing build-info.json; rebuild or restore matching release artifacts before starting.'
        );
      }
      return null;
    }
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Unable to read compiled build-info.json (${code ?? 'IO_ERROR'}).`
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      'Compiled build-info.json must be a regular file (not a symlink or directory).'
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  } catch {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      'Compiled build-info.json is unreadable or contains invalid JSON.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      'Compiled build-info.json must contain a JSON object.'
    );
  }
  const rawMigrations = (parsed as Record<string, unknown>).migrations;
  if (rawMigrations === undefined) {
    return null;
  }
  return validateBuildMigrationsManifest(rawMigrations, 'build-info.json');
}

export function verifyInstalledMigrationsAgainstBuildManifest(
  migrationsDirectory: string,
  options: StartupMigrationOptions = {}
): BuildMigrationsManifest {
  const actual = inspectInstalledMigrationsDirectory(migrationsDirectory);
  const expected = readExpectedBuildMigrationsManifest(migrationsDirectory, options);
  if (expected === null) {
    return actual;
  }

  const expectedByName = new Map(expected.files.map((entry) => [entry.filename, entry]));
  const actualByName = new Map(actual.files.map((entry) => [entry.filename, entry]));
  const missing: string[] = [];
  const modified: string[] = [];
  const extra: string[] = [];

  for (const [filename, entry] of expectedByName) {
    const found = actualByName.get(filename);
    if (!found) {
      missing.push(filename);
    } else if (entry.size !== found.size || entry.sha256 !== found.sha256) {
      modified.push(filename);
    }
  }
  for (const filename of actualByName.keys()) {
    if (!expectedByName.has(filename)) {
      extra.push(filename);
    }
  }

  if (missing.length > 0 || modified.length > 0 || extra.length > 0 || actual.digest !== expected.digest) {
    const details: string[] = [];
    if (missing.length > 0) details.push(`missing: ${missing.join(', ')}`);
    if (modified.length > 0) details.push(`modified: ${modified.join(', ')}`);
    if (extra.length > 0) details.push(`unexpected: ${extra.join(', ')}`);
    throw new MigrationCompatibilityError(
      'MIGRATION_MANIFEST_MISMATCH',
      `Installed server/db/migrations does not match compiled build-info.json ` +
        `(expected ${expected.count} file(s) through ${expected.latestVersion ?? 'none'}, ` +
        `found ${actual.count} file(s) through ${actual.latestVersion ?? 'none'}; ${details.join('; ') || 'digest mismatch'}). ` +
        'Deploy server/db/migrations from the same build as server/dist and verify with release-tools before starting.'
    );
  }

  return actual;
}

export function assertAppliedMigrationsCompatibleWithDirectory(
  appliedVersions: readonly string[],
  installedMigrations: BuildMigrationsManifest,
  context: { isCustomMigrationsDirectory: boolean; nodeEnv: string }
): void {
  if (appliedVersions.length === 0) {
    return;
  }

  const availableVersions = installedMigrations.files
    .map((entry) => entry.version)
    .filter((version): version is string => version !== null)
    .sort(compareMigrationVersions);
  const availableSet = new Set(availableVersions);
  const missingApplied = appliedVersions
    .filter((version) => !availableSet.has(version))
    .sort(compareMigrationVersions);

  if (missingApplied.length === 0) {
    return;
  }

  const minAvailable = availableVersions[0] ?? null;
  const maxAvailable = availableVersions.at(-1) ?? null;

  // Allow strictly forward incremental custom migration directories in isolated unit tests
  // (e.g. a synthetic directory containing only 900001_test.sql applied onto an existing DB).
  if (
    context.isCustomMigrationsDirectory &&
    context.nodeEnv === 'test' &&
    minAvailable !== null &&
    missingApplied.every((version) => compareMigrationVersions(version, minAvailable) < 0)
  ) {
    return;
  }

  const aheadVersions = missingApplied.filter(
    (version) => maxAvailable === null || compareMigrationVersions(version, maxAvailable) > 0
  );

  if (aheadVersions.length > 0) {
    throw new MigrationCompatibilityError(
      'SCHEMA_AHEAD_OF_CODE',
      `Database schema is ahead of installed migrations: applied migration version(s) [${aheadVersions.join(', ')}] ` +
        `are not present in installed migrations (latest installed: ${maxAvailable ?? 'none'}). ` +
        'Refusing unsafe startup/rollback without modifying or downgrading the database. ' +
        'Upgrade the application to a build that includes these migrations or restore a matching pre-upgrade backup.'
    );
  }

  throw new MigrationCompatibilityError(
    'UNKNOWN_APPLIED_MIGRATIONS',
    `Database schema_migrations references applied migration version(s) [${missingApplied.join(', ')}] ` +
      `that are missing from the installed migrations directory (latest installed: ${maxAvailable ?? 'none'}). ` +
      'Refusing unsafe startup without modifying the database. Restore the matching migrations directory or backup before retrying.'
  );
}

function readAppliedMigrationVersionsReadOnly(databasePath: string): string[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return appliedMigrationVersions(database);
  } finally {
    database.close();
  }
}

function baselineMigrationPath(migrationsDirectory: string): string {
  return path.join(migrationsDirectory, `${BASELINE_MIGRATION_VERSION}_baseline.sql`);
}

function extractMigrationUpSql(migrationSql: string): string {
  const lines = migrationSql.split(/\r?\n/);
  const upLines: string[] = [];
  let inUpSection = false;

  for (const line of lines) {
    if (/^\s*--\s*migrate:up\b/i.test(line)) {
      inUpSection = true;
      continue;
    }

    if (/^\s*--\s*migrate:down\b/i.test(line)) {
      break;
    }

    if (inUpSection) {
      upLines.push(line);
    }
  }

  if (!inUpSection || upLines.length === 0) {
    throw new Error(`Baseline migration is missing an up section: ${migrationSql}`);
  }

  return upLines.join('\n').trim();
}

function applyBaselineSchema(database: DatabaseSync, migrationsDirectory: string): void {
  const migrationSql = fs.readFileSync(baselineMigrationPath(migrationsDirectory), 'utf8');
  database.exec(extractMigrationUpSql(migrationSql));
}

function buildSqliteDatabaseUrl(databasePath: string): string {
  return `sqlite:${pathToFileURL(databasePath).pathname}`;
}

function hasExistingAppSchema(database: DatabaseSync): boolean {
  return APP_SCHEMA_TABLES.some((tableName) => tableExists(database, tableName));
}

function migrationVersionExists(database: DatabaseSync, version: string): boolean {
  if (!tableExists(database, 'schema_migrations')) {
    return false;
  }

  const row = database
    .prepare('SELECT version FROM schema_migrations WHERE version = ? LIMIT 1')
    .get(version) as { version: string } | undefined;

  return row?.version === version;
}

function removeMigrationVersion(database: DatabaseSync, version: string): void {
  database.prepare('DELETE FROM schema_migrations WHERE version = ?').run(version);
}

function countRowsMatching(database: DatabaseSync, sql: string): number {
  const row = database.prepare(sql).get() as { count: number };
  return row.count;
}

function hasCompleteFolderSharesSchema(database: DatabaseSync): boolean {
  return (
    tableExists(database, 'folder_share_links') &&
    tableExists(database, 'folder_share_passwords') &&
    tableHasColumn(database, 'folders', 'share_password_version')
  );
}

function repairIncorrectFolderSharesMigrationMarker(database: DatabaseSync, beforeMutation: () => void): boolean {
  if (!migrationVersionExists(database, FOLDER_SHARES_MIGRATION_VERSION)) {
    return false;
  }

  if (hasCompleteFolderSharesSchema(database)) {
    return false;
  }

  const hasShareLinks = tableExists(database, 'folder_share_links');
  const hasSharePasswords = tableExists(database, 'folder_share_passwords');
  const hasSharePasswordVersion = tableHasColumn(database, 'folders', 'share_password_version');

  if (!hasShareLinks && !hasSharePasswords && !hasSharePasswordVersion) {
    beforeMutation();
    removeMigrationVersion(database, FOLDER_SHARES_MIGRATION_VERSION);
    log.info('Removed an incomplete migration 000004 marker so folder-sharing tables can be created');
    return true;
  }

  throw new Error(
    'Migration 000004 is recorded as applied, but its folder-sharing schema is only partially present. Restore the database from backup before retrying the upgrade.'
  );
}

function repairInterruptedPostsMigrationMarker(database: DatabaseSync, validateBeforeMigration: ((database: DatabaseSync) => void) | null, beforeMutation: () => void): boolean {
  if (!migrationVersionExists(database, POSTS_MIGRATION_VERSION)) {
    return false;
  }

  const hasCarouselOwner = tableHasColumn(database, 'folders', 'carousel_owner_folder_id');
  const hasWarningCount = tableHasColumn(database, 'scan_runs', 'warning_count');
  const hasWarningText = tableHasColumn(database, 'scan_runs', 'warning_text');
  const hasPosts = tableExists(database, 'posts');
  const hasPostItems = tableExists(database, 'post_items');
  const likesUsePostId = tableHasColumn(database, 'likes', 'post_id');
  const collectionItemsUsePostId = tableHasColumn(database, 'collection_items', 'post_id');

  const migrationComplete =
    hasCarouselOwner &&
    hasWarningCount &&
    hasWarningText &&
    hasPosts &&
    hasPostItems &&
    likesUsePostId &&
    collectionItemsUsePostId;

  if (migrationComplete) {
    // With no pending migration the final validation below is sufficient. Never
    // reuse a pre-migration result across a schema/data-changing migration.
    validateBeforeMigration?.(database);
    return false;
  }

  const stillUsesPreMigrationPostSchema =
    !hasPosts &&
    !hasPostItems &&
    tableHasColumn(database, 'likes', 'image_id') &&
    !likesUsePostId &&
    tableHasColumn(database, 'collection_items', 'image_id') &&
    !collectionItemsUsePostId;

  if (!stillUsesPreMigrationPostSchema) {
    throw new Error(
      'Migration 000005 is recorded as applied, but its posts schema is only partially present. Restore the database from backup before retrying the upgrade.'
    );
  }

  if (
    hasCarouselOwner &&
    countRowsMatching(database, 'SELECT COUNT(*) AS count FROM folders WHERE carousel_owner_folder_id IS NOT NULL') > 0
  ) {
    throw new Error('Cannot safely resume migration 000005 because carousel ownership data already exists.');
  }

  if (
    hasWarningCount &&
    countRowsMatching(database, 'SELECT COUNT(*) AS count FROM scan_runs WHERE warning_count <> 0') > 0
  ) {
    throw new Error('Cannot safely resume migration 000005 because scan warning counts already exist.');
  }

  if (
    hasWarningText &&
    countRowsMatching(database, 'SELECT COUNT(*) AS count FROM scan_runs WHERE warning_text IS NOT NULL') > 0
  ) {
    throw new Error('Cannot safely resume migration 000005 because scan warning details already exist.');
  }

  beforeMutation();
  database.exec('BEGIN IMMEDIATE');
  try {
    if (hasCarouselOwner) {
      database.exec('ALTER TABLE folders DROP COLUMN carousel_owner_folder_id');
    }
    if (hasWarningCount) {
      database.exec('ALTER TABLE scan_runs DROP COLUMN warning_count');
    }
    if (hasWarningText) {
      database.exec('ALTER TABLE scan_runs DROP COLUMN warning_text');
    }
    removeMigrationVersion(database, POSTS_MIGRATION_VERSION);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }

  log.info('Reset an interrupted migration 000005 marker so the posts migration can resume');
  return true;
}

function repairKnownIncompleteMigrationMarkers(
  databasePath: string,
  options: StartupMigrationOptions,
  validate: (database: DatabaseSync) => void,
  beforeMutation: () => void
): { versions: string[]; repaired: boolean } {
  const database = new DatabaseSync(databasePath);

  try {
    applySqliteRuntimePragmas(database, {
      databasePath,
      mode: 'validation',
      nodeEnv: appConfig.nodeEnv
    });
    if (!tableExists(database, 'schema_migrations')) {
      return { versions: [], repaired: false };
    }

    const folderSharesRepaired = repairIncorrectFolderSharesMigrationMarker(database, beforeMutation);
    const versions = appliedMigrationVersions(database);
    const pending = fs.readdirSync(options.migrationsDirectory ?? defaultMigrationsDirectory())
      .some(name => { const version = /^(\d+)_.*\.sql$/.exec(name)?.[1]; return version !== undefined && !versions.includes(version); });
    const postsRepaired = repairInterruptedPostsMigrationMarker(database, pending ? validate : null, beforeMutation);
    return {
      versions: appliedMigrationVersions(database),
      repaired: folderSharesRepaired || postsRepaired
    };
  } finally {
    database.close();
  }
}

function appliedMigrationVersions(database: DatabaseSync): string[] {
  if (!tableExists(database, 'schema_migrations')) return [];
  return (database.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {version:string}[]).map(row => row.version);
}

function migrationRecoveryProtection(databasePath: string): () => void {
  // Capture whether an application database existed before this invocation. A
  // fresh empty database must not gain a misleading "before upgrade" backup.
  let required = false;
  if (fs.existsSync(databasePath) && fs.statSync(databasePath).size > 0) {
    const original = new DatabaseSync(databasePath, { readOnly: true });
    try { required = hasExistingAppSchema(original); } finally { original.close(); }
  }
  let completed = false;
  return () => {
    if (!required || completed) return;
    createApplicationRecoveryService(databasePath).createSync('pre-migration');
    completed = true;
  };
}

export function baselineExistingDatabaseIfNeeded(databasePath: string, options: StartupMigrationOptions = {}): BaselineResult {
  return baselineExistingDatabase(databasePath, options, migrationRecoveryProtection(databasePath));
}

function baselineExistingDatabase(databasePath: string, options: StartupMigrationOptions, beforeMutation: () => void): BaselineResult {
  const database = new DatabaseSync(databasePath);
  const migrationsDirectory = options.migrationsDirectory ?? defaultMigrationsDirectory();

  try {
    assertNoLegacySchema(database);

    const existingSchemaDetected = hasExistingAppSchema(database);
    if (!existingSchemaDetected || migrationVersionExists(database, BASELINE_MIGRATION_VERSION)) {
      return {
        baselineInserted: false,
        existingSchemaDetected
      };
    }

    beforeMutation();
    applyBaselineCompatMigrations(database);
    applyBaselineSchema(database, migrationsDirectory);
    const rebuiltForeignKeys = rebuildBaselineForeignKeys(database);
    if (rebuiltForeignKeys) {
      applyBaselineSchema(database, migrationsDirectory);
    }
    database.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
    // Compatibility work materializes the original baseline and the caption
    // column. Folder-sharing and later feature migrations must still run
    // through Dbmate so their complete schema transformations are applied.
    const baselineVersions = [BASELINE_MIGRATION_VERSION, CAPTION_MIGRATION_VERSION];
    if (hasCompleteFolderSharesSchema(database)) {
      baselineVersions.push(FOLDER_SHARES_MIGRATION_VERSION);
    }
    for (const version of baselineVersions) {
      database.prepare('INSERT OR IGNORE INTO schema_migrations(version) VALUES (?)').run(version);
    }

    return {
      baselineInserted: true,
      existingSchemaDetected
    };
  } finally {
    database.close();
  }
}

function runDbmateUpInternal(
  databasePath: string,
  options: StartupMigrationOptions,
  skipManifestVerification: boolean
): void {
  const effectiveMigrationsDirectory = options.migrationsDirectory ?? defaultMigrationsDirectory();
  if (!skipManifestVerification) {
    verifyInstalledMigrationsAgainstBuildManifest(effectiveMigrationsDirectory, options);
  }
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const result = spawnSyncImpl(
    resolveBinary(),
    [
      '--url',
      buildSqliteDatabaseUrl(databasePath),
      '--migrations-dir',
      effectiveMigrationsDirectory,
      ...(appConfig.nodeEnv === 'test' ? TEST_DBMATE_FLAGS : []),
      '--no-dump-schema',
      'up'
    ],
    {
      cwd: repositoryRoot,
      env: process.env,
      stdio: 'inherit',
      windowsHide: true
    }
  );

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(`Dbmate exited with status ${result.status ?? 'unknown'}`);
  }
}

export function runDbmateUp(databasePath: string, options: StartupMigrationOptions = {}): void {
  runDbmateUpInternal(databasePath, options, false);
}

interface TableColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface RequiredColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKeyPosition?: number;
  defaultValue?: string | null;
}

interface ForeignKeyInfo {
  table: string;
  from: string;
  to: string;
  on_delete: string;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function normalizeDefaultValue(value: string | null): string | null {
  if (value === null) return null;
  let normalized = value.trim();
  while (normalized.startsWith('(') && normalized.endsWith(')')) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized.toUpperCase();
}

function validateRequiredColumns(database: DatabaseSync, tableName: string, requiredColumns: RequiredColumn[]): void {
  if (!tableExists(database, tableName)) {
    throw new Error(`Migration 000005 integrity check failed: missing required table ${tableName}.`);
  }

  const columns = database
    .prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`)
    .all() as unknown as TableColumnInfo[];
  const byName = new Map(columns.map((column) => [column.name, column]));

  for (const required of requiredColumns) {
    const actual = byName.get(required.name);
    if (!actual) {
      throw new Error(`Migration 000005 integrity check failed: ${tableName}.${required.name} is missing.`);
    }
    if (actual.type.trim().toUpperCase() !== required.type) {
      throw new Error(
        `Migration 000005 integrity check failed: ${tableName}.${required.name} must be declared as ${required.type}.`
      );
    }
    const isNotNull = actual.notnull === 1 || actual.pk > 0;
    if (isNotNull !== required.notNull) {
      throw new Error(
        `Migration 000005 integrity check failed: ${tableName}.${required.name} has incorrect nullability.`
      );
    }
    if (required.primaryKeyPosition !== undefined && actual.pk !== required.primaryKeyPosition) {
      throw new Error(
        `Migration 000005 integrity check failed: ${tableName}.${required.name} has incorrect primary-key position.`
      );
    }
    if (
      required.defaultValue !== undefined &&
      normalizeDefaultValue(actual.dflt_value) !== normalizeDefaultValue(required.defaultValue)
    ) {
      throw new Error(`Migration 000005 integrity check failed: ${tableName}.${required.name} has an incorrect default.`);
    }
  }
}

function getIndexColumns(database: DatabaseSync, indexName: string): string[] {
  return (
    database.prepare(`PRAGMA index_info(${quoteIdentifier(indexName)})`).all() as Array<{ seqno: number; name: string }>
  )
    .sort((left, right) => left.seqno - right.seqno)
    .map((row) => row.name);
}

function validateRequiredIndex(
  database: DatabaseSync,
  tableName: string,
  indexName: string,
  columns: string[],
  unique: boolean
): void {
  const indexes = database
    .prepare(`PRAGMA index_list(${quoteIdentifier(tableName)})`)
    .all() as Array<{ name: string; unique: number }>;
  const index = indexes.find((candidate) => candidate.name === indexName);
  if (!index) {
    throw new Error(
      `Migration 000005 integrity check failed: missing required index ${indexName} on table ${tableName}. Restore the database from backup before retrying.`
    );
  }
  if ((index.unique === 1) !== unique || getIndexColumns(database, indexName).join('\0') !== columns.join('\0')) {
    throw new Error(
      `Migration 000005 integrity check failed: index ${indexName} has an incorrect uniqueness or column order.`
    );
  }
}

function validateUniqueColumns(database: DatabaseSync, tableName: string, columns: string[]): void {
  const indexes = database
    .prepare(`PRAGMA index_list(${quoteIdentifier(tableName)})`)
    .all() as Array<{ name: string; unique: number }>;
  const found = indexes.some(
    (index) => index.unique === 1 && getIndexColumns(database, index.name).join('\0') === columns.join('\0')
  );
  if (!found) {
    throw new Error(
      `Migration 000005 integrity check failed: ${tableName} is missing a unique constraint on (${columns.join(', ')}).`
    );
  }
}

export function validateRedundantIndexReplacements(database: DatabaseSync): void {
  const constraints: Array<[string, string[]]> = [
    ['images', ['relative_path']], ['post_items', ['post_id', 'position']],
    ['post_items', ['image_id']], ['posts', ['source_path']],
    ['folders', ['slug']], ['places', ['slug']],
    ['archive_catalog_download_tasks', ['source_work_id', 'provider']],
    ['archive_catalog_metadata_tasks', ['creator_id', 'source']]
  ];
  for (const [table, columns] of constraints) {
    const indexes = database.prepare(`PRAGMA index_list(${quoteIdentifier(table)})`).all() as Array<{
      name: string; unique: number; partial: number; origin: string;
    }>;
    const valid = indexes.some(index => {
      if (index.unique !== 1 || index.partial !== 0 || !['u', 'pk'].includes(index.origin)) return false;
      const keys = (database.prepare(`PRAGMA index_xinfo(${quoteIdentifier(index.name)})`).all() as Array<{
        name: string | null; seqno: number; key: number; desc: number; coll: string;
      }>).filter(row => row.key === 1).sort((a, b) => a.seqno - b.seqno);
      return keys.length === columns.length && keys.every((key, position) =>
        key.name === columns[position] && key.desc === 0 && key.coll === 'BINARY');
    });
    if (!valid) throw new Error(`Migration 000027 integrity check failed: ${table} is missing its full BINARY ascending UNIQUE/PRIMARY KEY constraint on (${columns.join(', ')}).`);
  }
}

function validateForeignKey(
  database: DatabaseSync,
  tableName: string,
  sourceColumn: string,
  referencedTable: string,
  referencedColumn: string,
  onDelete: string
): void {
  const foreignKeys = database
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`)
    .all() as unknown as ForeignKeyInfo[];
  const found = foreignKeys.some(
    (foreignKey) =>
      foreignKey.from === sourceColumn &&
      foreignKey.table === referencedTable &&
      foreignKey.to === referencedColumn &&
      foreignKey.on_delete.toUpperCase() === onDelete
  );
  if (!found) {
    throw new Error(
      `Migration 000005 integrity check failed: ${tableName}.${sourceColumn} must reference ${referencedTable}.${referencedColumn} ON DELETE ${onDelete}.`
    );
  }
}

function validateCheckConstraint(database: DatabaseSync, tableName: string, pattern: RegExp, description: string): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql: string | null } | undefined;
  if (!row?.sql || !pattern.test(row.sql)) {
    throw new Error(`Migration 000005 integrity check failed: ${tableName} is missing ${description}.`);
  }
}

function assertNoRows(database: DatabaseSync, sql: string, message: string): void {
  const count = countRowsMatching(database, sql);
  if (count > 0) {
    throw new Error(`Migration 000005 integrity check failed: ${count} ${message}.`);
  }
}

export function validatePostsMigrationCompleteness(
  database: DatabaseSync,
  options: { skipIntegrityCheck?: boolean } = {}
): void {
  if (!migrationVersionExists(database, POSTS_MIGRATION_VERSION)) {
    return;
  }

  let stage = 'structure';
  let started = performance.now();
  let finalStatus: 'ok' | 'failed' | 'skipped_recent_stamp' = 'failed';
  const nextStage = (next: string) => {
    log.diagnostic('Startup database validation stage', { stage, durationMs: Number((performance.now() - started).toFixed(2)), status: 'ok' });
    stage = next; started = performance.now();
  };
  try {

  const hasCosGalleryMigration = migrationVersionExists(database, COS_GALLERY_MIGRATION_VERSION);
  const hasCreatorRatingsMigration = migrationVersionExists(database, CREATOR_RATINGS_MIGRATION_VERSION);
  const hasRedundantIndexMigration = migrationVersionExists(database, REDUNDANT_INDEX_MIGRATION_VERSION);
  const hasStorageVolumesMigration = migrationVersionExists(database, STORAGE_VOLUMES_MIGRATION_VERSION);

  validateRequiredColumns(database, 'folders', [
    { name: 'carousel_owner_folder_id', type: 'INTEGER', notNull: false, defaultValue: null }
  ]);
  validateRequiredColumns(database, 'scan_runs', [
    { name: 'warning_count', type: 'INTEGER', notNull: true, defaultValue: '0' },
    { name: 'warning_text', type: 'TEXT', notNull: false, defaultValue: null }
  ]);
  const requiredPostColumns: RequiredColumn[] = [
    { name: 'id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
    { name: 'folder_id', type: 'INTEGER', notNull: true },
    { name: 'place_id', type: 'INTEGER', notNull: false },
    { name: 'source_path', type: 'TEXT', notNull: true },
    { name: 'post_type', type: 'TEXT', notNull: true, defaultValue: "'single'" },
    { name: 'caption', type: 'TEXT', notNull: false },
    { name: 'sort_timestamp', type: 'INTEGER', notNull: true },
    { name: 'taken_at', type: 'INTEGER', notNull: false },
    { name: 'taken_at_source', type: 'TEXT', notNull: false },
    { name: 'is_deleted', type: 'INTEGER', notNull: true, defaultValue: '0' },
    { name: 'deleted_at', type: 'TEXT', notNull: false },
    { name: 'is_trashed', type: 'INTEGER', notNull: true, defaultValue: '0' },
    { name: 'trashed_at', type: 'TEXT', notNull: false },
    { name: 'created_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' },
    { name: 'updated_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' }
  ];
  if (hasCosGalleryMigration) {
    requiredPostColumns.splice(5, 0, {
      name: 'content_rating',
      type: 'TEXT',
      notNull: true,
      defaultValue: "'R15'"
    });
  }
  if (hasCreatorRatingsMigration) {
    validateRequiredColumns(database, 'creator_rating_sources', [
      { name: 'folder_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
      { name: 'source', type: 'TEXT', notNull: true, primaryKeyPosition: 2 },
      { name: 'source_creator_id', type: 'TEXT', notNull: true, primaryKeyPosition: 3 },
      { name: 'source_display_name', type: 'TEXT', notNull: true },
      { name: 'rating', type: 'TEXT', notNull: true },
      { name: 'is_manual', type: 'INTEGER', notNull: true, defaultValue: '0' },
      { name: 'observed_at', type: 'INTEGER', notNull: false },
      { name: 'metadata_json', type: 'TEXT', notNull: false },
      { name: 'created_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' },
      { name: 'updated_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' }
    ]);
  }
  validateRequiredColumns(database, 'posts', requiredPostColumns);
  validateRequiredColumns(database, 'post_items', [
    { name: 'post_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
    { name: 'image_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 0 },
    { name: 'position', type: 'INTEGER', notNull: true, primaryKeyPosition: 2 }
  ]);
  validateRequiredColumns(database, 'likes', [
    { name: 'post_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
    { name: 'created_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' }
  ]);
  validateRequiredColumns(database, 'collection_items', [
    { name: 'collection_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
    { name: 'post_id', type: 'INTEGER', notNull: true, primaryKeyPosition: 2 },
    { name: 'created_at', type: 'TEXT', notNull: true, defaultValue: 'CURRENT_TIMESTAMP' }
  ]);

  const requiredIndexes: Array<readonly [string, string, readonly string[], boolean]> = [
    ['posts', 'idx_posts_folder_visible_sort', ['folder_id', 'is_deleted', 'is_trashed', 'sort_timestamp', 'id'], false],
    ['posts', 'idx_posts_visible_sort', ['is_deleted', 'is_trashed', 'sort_timestamp', 'id'], false],
    ['posts', 'idx_posts_type_visibility', ['post_type', 'is_deleted', 'is_trashed'], false],
    ['posts', 'idx_posts_place_visibility', ['place_id', 'is_deleted', 'is_trashed', 'sort_timestamp'], false],
    ['posts', 'idx_posts_trashed_listing', ['is_trashed', 'is_deleted', 'trashed_at', 'id'], false],
    ['likes', 'idx_likes_created_at', ['created_at'], false],
    ['collection_items', 'idx_collection_items_post', ['post_id'], false],
    ['collection_items', 'idx_collection_items_created', ['collection_id', 'created_at', 'post_id'], false],
    ['folders', 'idx_folders_carousel_owner', ['carousel_owner_folder_id'], false]
  ];
  if (hasRedundantIndexMigration) {
    validateRedundantIndexReplacements(database);
  } else {
    requiredIndexes.push(
      ['posts', 'idx_posts_source_path', ['source_path'], false],
      ['post_items', 'idx_post_items_image_id', ['image_id'], true],
      ['post_items', 'idx_post_items_post_id', ['post_id', 'position'], false]
    );
  }
  if (hasCosGalleryMigration) {
    requiredIndexes.push([
      'posts',
      'idx_posts_content_rating_visible_sort',
      ['content_rating', 'is_deleted', 'is_trashed', 'sort_timestamp', 'id'],
      false
    ]);
  }
  if (hasCreatorRatingsMigration) {
    requiredIndexes.push(
      ['creator_rating_sources', 'idx_creator_rating_sources_folder', ['folder_id', 'is_manual', 'rating'], false],
      ['creator_rating_sources', 'idx_creator_rating_sources_source', ['source', 'source_creator_id'], false]
    );
  }
  if (hasStorageVolumesMigration) {
    validateRequiredColumns(database, 'storage_volumes', [
      { name: 'id', type: 'INTEGER', notNull: true, primaryKeyPosition: 1 },
      { name: 'volume_uuid', type: 'TEXT', notNull: true },
      { name: 'slug', type: 'TEXT', notNull: true },
      { name: 'display_name', type: 'TEXT', notNull: true },
      { name: 'driver_kind', type: 'TEXT', notNull: true, defaultValue: "'local'" },
      { name: 'root_path', type: 'TEXT', notNull: true },
      { name: 'canonical_root_key', type: 'TEXT', notNull: true },
      { name: 'legacy_gallery_root', type: 'TEXT', notNull: false },
      { name: 'is_primary', type: 'INTEGER', notNull: true, defaultValue: '0' },
      { name: 'is_enabled', type: 'INTEGER', notNull: true, defaultValue: '1' },
      { name: 'is_writable', type: 'INTEGER', notNull: true, defaultValue: '1' }
    ]);
    validateRequiredColumns(database, 'folders', [
      { name: 'volume_id', type: 'INTEGER', notNull: true, defaultValue: '1' }
    ]);
    validateRequiredColumns(database, 'folder_scan_state', [
      { name: 'volume_id', type: 'INTEGER', notNull: true, defaultValue: '1' }
    ]);
    validateRequiredColumns(database, 'archive_catalog_local_creator_folders', [
      { name: 'volume_id', type: 'INTEGER', notNull: true, defaultValue: '1' }
    ]);
    requiredIndexes.push(
      ['folders', 'idx_folders_volume_role', ['volume_id', 'role', 'folder_path'], false],
      ['folder_scan_state', 'idx_folder_scan_state_volume', ['volume_id', 'folder_path'], false],
      ['archive_catalog_local_creator_folders', 'idx_archive_local_creator_vol_rel_active', ['volume_id', 'relative_path'], true],
      ['archive_catalog_local_creator_folders', 'idx_archive_local_creator_volume_active', ['volume_id', 'is_active'], false]
    );
  }
  for (const [tableName, indexName, columns, unique] of requiredIndexes) {
    validateRequiredIndex(database, tableName, indexName, [...columns], unique);
  }
  validateUniqueColumns(database, 'posts', ['source_path']);
  validateUniqueColumns(database, 'post_items', ['image_id']);

  validateForeignKey(database, 'folders', 'carousel_owner_folder_id', 'folders', 'id', 'SET NULL');
  validateForeignKey(database, 'posts', 'folder_id', 'folders', 'id', 'CASCADE');
  validateForeignKey(database, 'posts', 'place_id', 'places', 'id', 'SET NULL');
  validateForeignKey(database, 'post_items', 'post_id', 'posts', 'id', 'CASCADE');
  validateForeignKey(database, 'post_items', 'image_id', 'images', 'id', 'CASCADE');
  if (hasCreatorRatingsMigration) {
    validateForeignKey(database, 'creator_rating_sources', 'folder_id', 'folders', 'id', 'CASCADE');
  }
  validateForeignKey(database, 'likes', 'post_id', 'posts', 'id', 'CASCADE');
  validateForeignKey(database, 'collection_items', 'collection_id', 'collections', 'id', 'CASCADE');
  validateForeignKey(database, 'collection_items', 'post_id', 'posts', 'id', 'CASCADE');

  validateCheckConstraint(
    database,
    'posts',
    /CHECK\s*\(\s*post_type\s+IN\s*\(\s*'single'\s*,\s*'carousel'\s*\)\s*\)/i,
    'the post_type single/carousel check constraint'
  );
  validateCheckConstraint(
    database,
    'post_items',
    hasCosGalleryMigration
      ? /CHECK\s*\(\s*position\s*>=\s*1\s*\)/i
      : /CHECK\s*\(\s*position\s*>=\s*1\s+AND\s+position\s*<=\s*20\s*\)/i,
    hasCosGalleryMigration
      ? 'the positive position check constraint'
      : 'the bounded position check constraint'
  );
  if (hasCosGalleryMigration) {
    validateCheckConstraint(
      database,
      'posts',
      /CHECK\s*\(\s*content_rating\s+IN\s*\(\s*'R15'\s*,\s*'R18'\s*\)\s*\)/i,
      'the content_rating R15/R18 check constraint'
    );
  }

  nextStage('relationships');
  assertNoRows(
    database,
    'SELECT COUNT(*) AS count FROM posts WHERE posts.is_deleted = 0 AND NOT EXISTS (SELECT 1 FROM post_items WHERE post_items.post_id = posts.id AND post_items.position = 1)',
    'post(s) lack a representative position 1 item'
  );
  // Fuse contiguity and post_type count checks into a single scan of posts JOIN post_items.
  const postMembershipIssues = database
    .prepare(
      `SELECT
         SUM(CASE WHEN min_pos <> 1 OR max_pos <> item_count THEN 1 ELSE 0 END) AS non_contiguous_count,
         SUM(CASE WHEN (post_type = 'single' AND item_count <> 1)
                    OR (post_type = 'carousel' AND item_count < 2) THEN 1 ELSE 0 END) AS type_mismatch_count
       FROM (
         SELECT
           posts.id,
           posts.post_type,
           MIN(post_items.position) AS min_pos,
           MAX(post_items.position) AS max_pos,
           COUNT(*) AS item_count
         FROM posts
         JOIN post_items ON post_items.post_id = posts.id
         GROUP BY posts.id, posts.post_type
       )`
    )
    .get() as { non_contiguous_count: number | null; type_mismatch_count: number | null } | undefined;
  const nonContiguousCount = Number(postMembershipIssues?.non_contiguous_count ?? 0);
  if (nonContiguousCount > 0) {
    throw new Error(`Migration 000005 integrity check failed: ${nonContiguousCount} post(s) have non-contiguous item positions.`);
  }
  const typeMismatchCount = Number(postMembershipIssues?.type_mismatch_count ?? 0);
  if (typeMismatchCount > 0) {
    throw new Error(`Migration 000005 integrity check failed: ${typeMismatchCount} post(s) have an item count inconsistent with post_type.`);
  }
  assertNoRows(
    database,
    `SELECT COUNT(*) AS count
     FROM images
     JOIN folders ON folders.id = images.folder_id
     WHERE images.is_deleted = 0
       AND folders.role = 'normal'
       AND LOWER(images.filename) NOT IN ('cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif')
       AND NOT EXISTS (SELECT 1 FROM post_items WHERE post_items.image_id = images.id)`,
    'active normal media item(s) lack post membership'
  );

  nextStage('foreign_keys');
  const foreignKeyErrors = database.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeyErrors.length > 0) {
    throw new Error(
      `Migration 000005 integrity check failed: foreign_key_check found ${foreignKeyErrors.length} violation(s).`
    );
  }
  nextStage('integrity');
  if (options.skipIntegrityCheck) {
    finalStatus = 'skipped_recent_stamp';
    return;
  }
  const integrityRows = database.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
  const integrityMessages = integrityRows.flatMap((row) => Object.values(row).map(String));
  if (integrityMessages.length !== 1 || integrityMessages[0].toLowerCase() !== 'ok') {
    throw new Error(
      `Migration 000005 integrity check failed: integrity_check returned ${integrityMessages.join('; ') || 'no result'}.`
    );
  }
  finalStatus = 'ok';
  } finally {
    log.diagnostic('Startup database validation stage', { stage, durationMs: Number((performance.now() - started).toFixed(2)), status: finalStatus });
  }
}

export function runStartupMigrations(options: StartupMigrationOptions = {}): StartupMigrationResult {
  const databasePath = options.databasePath ?? storageService.getDatabasePath();
  if (databasePath === ':memory:') {
    if (!isIsolatedTestDatabaseAllowed(':memory:', { nodeEnv: appConfig.nodeEnv })) {
      storageService.markDatabaseBlocked?.(
        'DATABASE_UNAVAILABLE',
        'In-memory SQLite fallback is forbidden outside isolated test mode.'
      );
      throw new DatabaseOpenGuardError(
        'DATABASE_UNAVAILABLE',
        'In-memory SQLite fallback is forbidden outside isolated test mode.'
      );
    }
    log.info('Skipping Dbmate migrations because the configured database directory is unavailable in isolated test mode');
    return {
      baselineInserted: false,
      databasePath,
      usedInMemoryDatabase: true
    };
  }

  const allowCreateInIsolatedTest = isIsolatedTestDatabaseAllowed(databasePath, {
    nodeEnv: appConfig.nodeEnv
  });
  let preCheck: ReturnType<typeof assertPersistentDatabaseOpenAllowed>;
  try {
    preCheck = assertPersistentDatabaseOpenAllowed(databasePath, {
      mode: 'write',
      allowCreateInIsolatedTest,
      nodeEnv: appConfig.nodeEnv
    });
  } catch (error) {
    if (error instanceof DatabaseOpenGuardError && !options.databasePath) {
      storageService.markDatabaseBlocked?.(error.code, error.message);
    }
    throw error;
  }

  const effectiveMigrationsDirectory = options.migrationsDirectory ?? defaultMigrationsDirectory();
  try {
    const installedMigrations = verifyInstalledMigrationsAgainstBuildManifest(effectiveMigrationsDirectory, options);
    if (preCheck.exists) {
      const appliedBeforeAnyWrite = readAppliedMigrationVersionsReadOnly(databasePath);
      assertAppliedMigrationsCompatibleWithDirectory(appliedBeforeAnyWrite, installedMigrations, {
        isCustomMigrationsDirectory:
          options.migrationsDirectory !== undefined &&
          normalizePathForCompare(effectiveMigrationsDirectory) !==
            normalizePathForCompare(defaultMigrationsDirectory()),
        nodeEnv: appConfig.nodeEnv
      });
    }
  } catch (error) {
    if (error instanceof MigrationCompatibilityError && !options.databasePath) {
      storageService.markDatabaseBlocked?.('DATABASE_UNAVAILABLE', error.message);
    }
    throw error;
  }

  const allowRecentValidationStamp =
    options.allowRecentValidationStamp !== undefined
      ? options.allowRecentValidationStamp
      : consumeArmedRecentValidationStampHandoff();

  let validationRuns = 0;
  const validate = (database: DatabaseSync, validateOptions: { skipIntegrityCheck?: boolean } = {}) => {
    if (migrationVersionExists(database, POSTS_MIGRATION_VERSION)) validationRuns++;
    validatePostsMigrationCompleteness(database, validateOptions);
  };
  const beforeMutation = migrationRecoveryProtection(databasePath);
  const baselineResult = preCheck.exists
    ? baselineExistingDatabase(databasePath, options, beforeMutation)
    : { baselineInserted: false, existingSchemaDetected: false };
  const markerRepairResult = preCheck.exists
    ? repairKnownIncompleteMigrationMarkers(databasePath, options, (db) => validate(db), beforeMutation)
    : { versions: [], repaired: false };
  const before = markerRepairResult.versions;
  const pendingVersions = fs.readdirSync(effectiveMigrationsDirectory)
    .map(name => /^(\d+)_.*\.sql$/.exec(name)?.[1])
    .filter((version): version is string => version !== undefined && !before.includes(version));
  const pending = pendingVersions.length > 0;
  if (preCheck.exists && pendingVersions.includes(STORAGE_VOLUMES_MIGRATION_VERSION)) {
    const preflightDb = new DatabaseSync(databasePath, { readOnly: true });
    try {
      assertNoActiveCreatorFolderCaseDuplicates(preflightDb);
    } finally {
      preflightDb.close();
    }
  }
  if (pending) beforeMutation();
  const migrationStarted = performance.now();
  const useTemplate =
    !preCheck.exists &&
    canUseTestMigrationTemplate({
      targetDatabasePath: databasePath,
      nodeEnv: appConfig.nodeEnv,
      migrationsDirectory: effectiveMigrationsDirectory,
      defaultMigrationsDirectory: defaultMigrationsDirectory(),
      hasCustomSpawnSync: options.spawnSyncImpl !== undefined
    });
  const shouldRunDbmate =
    !preCheck.exists ||
    before.length === 0 ||
    pending ||
    baselineResult.baselineInserted ||
    markerRepairResult.repaired ||
    options.spawnSyncImpl !== undefined;
  try {
    if (useTemplate) {
      copyTestMigrationTemplate(databasePath, {
        migrationsDirectory: effectiveMigrationsDirectory,
        exclusive: true,
        materialize: (tempDbPath, migrationsDir) => {
          runDbmateUpInternal(tempDbPath, { migrationsDirectory: migrationsDir }, true);
          const templateDb = new DatabaseSync(tempDbPath);
          try {
            validatePostsMigrationCompleteness(templateDb);
          } finally {
            templateDb.close();
          }
        }
      });
    } else if (shouldRunDbmate) {
      runDbmateUpInternal(databasePath, options, true);
    }
  }
  catch (error) {
    log.diagnostic('Startup migration phase', { status: 'failed', durationMs: Number((performance.now() - migrationStarted).toFixed(2)), validationRuns });
    throw error;
  }

  let stampLatestMigrationVersion = '';
  let stampSchemaSignature = '';
  const database = openGuardedDatabase(databasePath, {
    mode: 'write',
    nodeEnv: appConfig.nodeEnv
  });
  try {
    applySqliteRuntimePragmas(database, {
      databasePath,
      mode: 'validation',
      nodeEnv: appConfig.nodeEnv
    });
    const applied = appliedMigrationVersions(database).filter(version => !before.includes(version));
    log.diagnostic('Startup migration phase', { status: 'ok', migrationsApplied: applied, migrationExecuted: applied.length > 0, durationMs: Number((performance.now() - migrationStarted).toFixed(2)) });

    let skipIntegrityCheck = false;
    let consumedStampPath: string | null = null;
    if (
      allowRecentValidationStamp &&
      applied.length === 0 &&
      !baselineResult.baselineInserted &&
      !markerRepairResult.repaired &&
      migrationVersionExists(database, POSTS_MIGRATION_VERSION)
    ) {
      const stampCheck = canReuseRecentValidationStamp(
        databasePath,
        database,
        options.validationStampMaxAgeMs ?? STARTUP_VALIDATION_STAMP_MAX_AGE_MS
      );
      if (stampCheck.reusable) {
        skipIntegrityCheck = true;
        consumedStampPath = stampCheck.stampPath;
      }
    }

    validate(database, { skipIntegrityCheck });
    if (consumedStampPath) {
      try {
        fs.rmSync(consumedStampPath, { force: true });
      } catch {
        // Best-effort single-use consumption of startup validation handoff stamp.
      }
    }
    completeStorageVolumeBootstrap(database, appConfig.galleryRoot);
    if (tableExists(database, 'archive_catalog_creators') && tableHasColumn(database, 'archive_catalog_creators', 'is_active')) {
      const marker = database.prepare('SELECT value FROM app_settings WHERE key=?').get('managed_creators.migration_000016') as { value: string } | undefined;
      if (!marker || JSON.parse(marker.value).completed !== true) beforeMutation();
    }
    completeManagedCreatorMigration(database, appConfig.galleryRoot);
    if (options.writeValidationStamp && !skipIntegrityCheck) {
      stampLatestMigrationVersion = appliedMigrationVersions(database).at(-1) ?? '';
      stampSchemaSignature = computeSchemaSignature(database);
    }
  } finally {
    log.diagnostic('Startup database validation summary', { validationRuns });
    database.close();
  }

  if (options.writeValidationStamp && stampLatestMigrationVersion && stampSchemaSignature) {
    writeStartupValidationStampBestEffort(databasePath, stampLatestMigrationVersion, stampSchemaSignature);
  }

  if (!options.databasePath) {
    storageService.markDatabaseReady?.();
  }

  return {
    baselineInserted: baselineResult.baselineInserted,
    databasePath,
    usedInMemoryDatabase: false
  };
}
