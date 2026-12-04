import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { assertNoLegacySchema, tableHasColumn } from './schema-compat.js';

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultRepositoryRoot = path.resolve(moduleDirectory, '../../..');

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const VALID_COSGALLERY_MIGRATION_VERSION_RE = /^\d{6}$/;
const KNOWN_INITIAL_MIGRATION_VERSIONS = new Set([
  '000001', '000002', '000004', '000005', '000007', '000008', '000009', '000010',
  '000011', '000012', '000013', '000014', '000015', '000016', '000017', '000018',
  '000019', '000020', '000021', '000022', '000023', '000024', '000025', '000026',
  '000027', '000028', '000029', '000030', '000031', '000032', '000033'
]);

const CURRENT_SCHEMA_REQUIRED_TABLES = [
  'folders',
  'images',
  'posts',
  'post_items',
  'app_settings',
  'scan_runs'
] as const;

const PRE_POSTS_SCHEMA_REQUIRED_TABLES = [
  'folders',
  'images',
  'app_settings',
  'scan_runs'
] as const;

const KNOWN_PRE_BASELINE_TABLES = new Set([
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
]);

export type DatabaseOpenGuardErrorCode =
  | 'DATABASE_DIR_MISSING'
  | 'DATABASE_DIR_NOT_DIRECTORY'
  | 'DATABASE_FILE_MISSING'
  | 'DATABASE_FILE_EMPTY'
  | 'DATABASE_PATH_IS_DIRECTORY'
  | 'DATABASE_UNSAFE_SYMLINK'
  | 'DATABASE_UNACCESSIBLE'
  | 'DATABASE_CORRUPT'
  | 'DATABASE_UNRECOGNIZED_SCHEMA'
  | 'DATABASE_TARGET_EXISTS'
  | 'DATABASE_INIT_IN_PROGRESS'
  | 'EXISTING_DEPLOYMENT_DATA_PRESENT'
  | 'DATABASE_UNAVAILABLE';

export class DatabaseOpenGuardError extends Error {
  readonly status: number;

  constructor(
    readonly code: DatabaseOpenGuardErrorCode,
    message: string,
    status = 503
  ) {
    super(message);
    this.name = 'DatabaseOpenGuardError';
    this.status = status;
  }
}

export type PersistenceMode = 'persistent' | 'explicit_memory' | 'blocked';

export function resolvePersistenceMode(
  state: { usingInMemoryDatabase?: boolean; persistenceMode?: PersistenceMode } | null | undefined
): PersistenceMode {
  if (!state) {
    return 'persistent';
  }
  if (state.persistenceMode) {
    return state.persistenceMode;
  }
  return state.usingInMemoryDatabase === true ? 'explicit_memory' : 'persistent';
}

export function isStoragePersistentWritable(storage: {
  isPersistentDatabaseWritable?: () => boolean;
  getState?: () => { usingInMemoryDatabase?: boolean; persistenceMode?: PersistenceMode };
}): boolean {
  if (typeof storage.isPersistentDatabaseWritable === 'function') {
    return storage.isPersistentDatabaseWritable();
  }
  if (typeof storage.getState === 'function') {
    const state = storage.getState();
    return state?.usingInMemoryDatabase !== true && resolvePersistenceMode(state) === 'persistent';
  }
  return true;
}

export function assertStoragePersistentWritable(
  storage: {
    assertPersistentDatabaseWritable?: (operation?: string) => void;
    isPersistentDatabaseWritable?: () => boolean;
    getState?: () => { usingInMemoryDatabase?: boolean; persistenceMode?: PersistenceMode };
  },
  operation = 'this operation'
): void {
  if (typeof storage.assertPersistentDatabaseWritable === 'function') {
    storage.assertPersistentDatabaseWritable(operation);
    return;
  }
  if (!isStoragePersistentWritable(storage)) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNAVAILABLE',
      `Persistent database is unavailable; ${operation} is blocked to prevent disk side effects.`
    );
  }
}

export function classifyFatalSqlitePersistenceError(error: unknown): DatabaseOpenGuardErrorCode | null {
  if (error instanceof DatabaseOpenGuardError) {
    return error.code;
  }
  const err = error as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown } | null | undefined;
  const parts = [
    typeof err?.code === 'string' ? err.code : '',
    typeof err?.errstr === 'string' ? err.errstr : '',
    typeof err?.message === 'string' ? err.message : error instanceof Error ? error.message : ''
  ]
    .join(' ')
    .toLowerCase();

  if (
    parts.includes('sqlite_corrupt')
    || parts.includes('sqlite_notadb')
    || parts.includes('database disk image is malformed')
    || parts.includes('file is not a database')
  ) {
    return 'DATABASE_CORRUPT';
  }

  if (
    parts.includes('sqlite_readonly')
    || parts.includes('readonly database')
    || parts.includes('sqlite_ioerr')
    || parts.includes('disk i/o error')
    || parts.includes('sqlite_cantopen')
    || parts.includes('unable to open database file')
    || parts.includes('sqlite_full')
    || parts.includes('database or disk is full')
    || parts.includes('database is not open')
    || parts.includes('database is closed')
  ) {
    return 'DATABASE_UNACCESSIBLE';
  }

  return null;
}

export type CosGallerySchemaKind =
  | 'current'
  | 'pre_posts_foldergram'
  | 'pre_baseline_foldergram';

export interface CosGalleryDatabaseInspection {
  kind: CosGallerySchemaKind;
  dev: bigint;
  ino: bigint;
  size: bigint;
  tables: Set<string>;
}

export interface PersistentDatabaseOpenCheckResult {
  exists: boolean;
  allowCreate: boolean;
  inspection: CosGalleryDatabaseInspection | null;
}

export interface DatabaseOpenGuardOptions {
  mode: 'read' | 'write';
  allowCreateInIsolatedTest?: boolean;
  nodeEnv?: string;
  repoRoot?: string;
  tempRoot?: string;
  _beforeOpenForTest?: () => void;
}

export function resolveNearestRealPath(targetPath: string): string {
  let cursor = path.resolve(targetPath);
  const suffix: string[] = [];

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(targetPath);
    }
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }

  let realBase: string;
  try {
    realBase = fs.realpathSync.native(cursor);
  } catch {
    realBase = cursor;
  }

  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrWithinCanonical(parentPath: string, childPath: string): boolean {
  const rel = path.relative(normalizeForCompare(parentPath), normalizeForCompare(childPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveGitMainRepositoryRoot(repoRoot = defaultRepositoryRoot): string | null {
  try {
    const canonicalRepoRoot = resolveNearestRealPath(repoRoot);
    const dotGitPath = path.join(canonicalRepoRoot, '.git');
    const stat = fs.lstatSync(dotGitPath);
    if (!stat.isFile()) {
      return null;
    }
    const content = fs.readFileSync(dotGitPath, 'utf8');
    const match = content.match(/^gitdir:\s*(.+)$/im);
    if (!match?.[1]) {
      return null;
    }
    const gitDir = resolveNearestRealPath(path.resolve(canonicalRepoRoot, match[1].trim()));
    const commonDirFile = path.join(gitDir, 'commondir');
    let commonGitDir: string | null = null;
    if (fs.existsSync(commonDirFile)) {
      const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (commonRel) {
        commonGitDir = resolveNearestRealPath(path.resolve(gitDir, commonRel));
      }
    }
    if (!commonGitDir) {
      const parentDir = path.dirname(gitDir);
      if (path.basename(parentDir).toLowerCase() === 'worktrees') {
        commonGitDir = path.dirname(parentDir);
      }
    }
    if (!commonGitDir) {
      return null;
    }
    return path.basename(commonGitDir).toLowerCase() === '.git' ? path.dirname(commonGitDir) : commonGitDir;
  } catch {
    return null;
  }
}

function isStrictlyInsideCanonical(parentPath: string, childPath: string): boolean {
  const parentNorm = normalizeForCompare(parentPath);
  const childNorm = normalizeForCompare(childPath);
  if (parentNorm === childNorm) {
    return false;
  }
  const rel = path.relative(parentNorm, childNorm);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasGitMarkerWithinBoundary(targetDir: string, boundaryRoot: string): boolean {
  let cursor = resolveNearestRealPath(targetDir);
  const canonicalBoundary = resolveNearestRealPath(boundaryRoot);
  const seen = new Set<string>();

  while (isStrictlyInsideCanonical(canonicalBoundary, cursor)) {
    const key = normalizeForCompare(cursor);
    if (seen.has(key)) {
      break;
    }
    seen.add(key);

    try {
      fs.lstatSync(path.join(cursor, '.git'));
      return true;
    } catch {
      // No .git marker at this level.
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return false;
}

export function isPathInsideRepositoryRoot(
  targetPath: string,
  repoRoot = defaultRepositoryRoot
): boolean {
  const canonicalRepoRoot = resolveNearestRealPath(repoRoot);
  const canonicalTarget = resolveNearestRealPath(targetPath);
  if (
    isSameOrWithinCanonical(canonicalRepoRoot, canonicalTarget) ||
    isSameOrWithinCanonical(canonicalTarget, canonicalRepoRoot)
  ) {
    return true;
  }

  const mainRepoRoot = resolveGitMainRepositoryRoot(canonicalRepoRoot);
  if (
    mainRepoRoot &&
    (isSameOrWithinCanonical(mainRepoRoot, canonicalTarget) ||
      isSameOrWithinCanonical(canonicalTarget, mainRepoRoot))
  ) {
    return true;
  }

  return false;
}

/**
 * Automatic temp DB creation / :memory: fallback is ONLY allowed when:
 * 1) NODE_ENV === 'test', AND
 * 2) the resolved databasePath (via nearest-existing realpathSync.native) is:
 *    - strictly OUTSIDE repositoryRoot AND its linked main Git repository root (for worktrees),
 *    - strictly INSIDE an isolated temp boundary (os.tmpdir() or explicit tempRoot / COSGALLERY_TEST_ISOLATED_ROOT),
 *    - NOT inside any nested Git worktree/checkout directory within that temp boundary.
 */
export function isIsolatedTestDatabaseAllowed(
  databasePath: string,
  options: { nodeEnv?: string; repoRoot?: string; tempRoot?: string } = {}
): boolean {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  if (nodeEnv !== 'test') {
    return false;
  }

  if (databasePath === ':memory:') {
    return true;
  }

  const repoRoot = options.repoRoot ?? defaultRepositoryRoot;
  if (isPathInsideRepositoryRoot(databasePath, repoRoot)) {
    return false;
  }

  const canonicalTarget = resolveNearestRealPath(databasePath);
  const candidateTempRoots: string[] = [resolveNearestRealPath(options.tempRoot ?? os.tmpdir())];
  const explicitIsolatedRoot = process.env.COSGALLERY_TEST_ISOLATED_ROOT?.trim();
  if (explicitIsolatedRoot && !isPathInsideRepositoryRoot(explicitIsolatedRoot, repoRoot)) {
    candidateTempRoots.push(resolveNearestRealPath(explicitIsolatedRoot));
  }

  for (const tempBoundary of candidateTempRoots) {
    if (
      isStrictlyInsideCanonical(tempBoundary, canonicalTarget) &&
      !hasGitMarkerWithinBoundary(path.dirname(canonicalTarget), tempBoundary)
    ) {
      return true;
    }
  }

  return false;
}

export function assertNoSymlinkOrJunction(
  targetPath: string,
  label = 'Database path'
): void {
  let cursor = path.resolve(targetPath);
  const seen = new Set<string>();

  for (;;) {
    const key = normalizeForCompare(cursor);
    if (seen.has(key)) {
      break;
    }
    seen.add(key);

    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new DatabaseOpenGuardError(
          'DATABASE_UNSAFE_SYMLINK',
          `${label} contains a symlink or NTFS junction segment, which is not allowed.`
        );
      }
    } catch (error) {
      if (error instanceof DatabaseOpenGuardError) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new DatabaseOpenGuardError(
          'DATABASE_UNACCESSIBLE',
          `${label} could not be verified (${code ?? 'IO_ERROR'}).`
        );
      }
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
}

function hasValidCosGalleryMigrationVersion(database: DatabaseSync): boolean {
  if (!tableHasColumn(database, 'schema_migrations', 'version')) {
    return false;
  }

  const rows = database
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version: unknown }>;

  return rows.some(
    (row) =>
      typeof row.version === 'string' &&
      VALID_COSGALLERY_MIGRATION_VERSION_RE.test(row.version) &&
      KNOWN_INITIAL_MIGRATION_VERSIONS.has(row.version)
  );
}

function hasFoldergramCoreColumns(database: DatabaseSync): boolean {
  return (
    tableHasColumn(database, 'folders', 'slug') &&
    tableHasColumn(database, 'folders', 'folder_path') &&
    tableHasColumn(database, 'images', 'folder_id') &&
    tableHasColumn(database, 'images', 'relative_path') &&
    tableHasColumn(database, 'images', 'thumbnail_path') &&
    tableHasColumn(database, 'images', 'preview_path')
  );
}

export function classifyOpenedCosGallerySchema(database: DatabaseSync): CosGallerySchemaKind {
  let rawTables: Array<{ name: string }>;
  try {
    rawTables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DatabaseOpenGuardError(
      'DATABASE_CORRUPT',
      `SQLite database metadata could not be read: ${message}`
    );
  }

  const tables = new Set(rawTables.map((row) => row.name));

  // Preserve exact unsupported legacy profile schema guidance before rejecting unrecognized schemas.
  if (tables.has('profiles') || (tables.has('images') && tableHasColumn(database, 'images', 'profile_id'))) {
    assertNoLegacySchema(database);
  }

  const hasCurrentTables = CURRENT_SCHEMA_REQUIRED_TABLES.every((table) => tables.has(table));
  if (hasCurrentTables && hasFoldergramCoreColumns(database)) {
    if (tables.has('schema_migrations') && !hasValidCosGalleryMigrationVersion(database)) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNRECOGNIZED_SCHEMA',
        'SQLite database has schema_migrations without any recognized Foldergram/CosGallery migration version.'
      );
    }
    return 'current';
  }

  const hasPrePostsTables = PRE_POSTS_SCHEMA_REQUIRED_TABLES.every((table) => tables.has(table));
  if (hasPrePostsTables && hasFoldergramCoreColumns(database)) {
    if (tables.has('schema_migrations') && !hasValidCosGalleryMigrationVersion(database)) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNRECOGNIZED_SCHEMA',
        'SQLite database has schema_migrations without any recognized Foldergram/CosGallery migration version.'
      );
    }
    return 'pre_posts_foldergram';
  }

  // Supported pre-baseline legacy Foldergram schema (pre-dbmate): no schema_migrations yet,
  // has core folders/images with Foldergram columns and no unrelated-application tables.
  if (!tables.has('schema_migrations') && tables.has('folders') && tables.has('images') && hasFoldergramCoreColumns(database)) {
    const userTables = [...tables].filter((name) => !name.startsWith('sqlite_'));
    const allKnown = userTables.every((name) => KNOWN_PRE_BASELINE_TABLES.has(name));
    if (allKnown) {
      return 'pre_baseline_foldergram';
    }
  }

  throw new DatabaseOpenGuardError(
    'DATABASE_UNRECOGNIZED_SCHEMA',
    'Refusing to open SQLite file: it does not match a recognized CosGallery/Foldergram database schema. ' +
      'Verify DB_DIR points to your CosGallery database directory or restore from a verified backup.'
  );
}

/**
 * Inspects an existing file path via an opened file descriptor to verify:
 * 1. Real regular file (not directory, not symlink/junction), size > 0;
 * 2. Valid 16-byte SQLite header ('SQLite format 3\0');
 * 3. Strict CosGallery/Foldergram schema identity in sqlite_master.
 */
export function inspectCosGalleryDatabase(
  databasePath: string,
  expectedStat?: fs.BigIntStats
): CosGalleryDatabaseInspection {
  const resolvedPath = path.resolve(databasePath);
  assertNoSymlinkOrJunction(resolvedPath, 'Database file');

  let lstat: fs.BigIntStats;
  try {
    lstat = expectedStat ?? fs.lstatSync(resolvedPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      throw new DatabaseOpenGuardError(
        'DATABASE_FILE_MISSING',
        'Configured SQLite database file does not exist. CosGallery will not automatically create an empty database. ' +
          'Run "pnpm --dir server init-db" (or "migrate --init") for a new installation, or verify DB_DIR.'
      );
    }
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured SQLite database file is inaccessible (${code ?? 'IO_ERROR'}).`
    );
  }

  if (lstat.isSymbolicLink()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNSAFE_SYMLINK',
      'Database file path cannot be a symlink or NTFS junction.'
    );
  }
  if (lstat.isDirectory()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_PATH_IS_DIRECTORY',
      'Configured SQLite database path is a directory, not a regular SQLite file.'
    );
  }
  if (!lstat.isFile()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      'Configured SQLite database path is not a regular file.'
    );
  }

  let fd: number;
  try {
    const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(resolvedPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      throw new DatabaseOpenGuardError(
        'DATABASE_FILE_MISSING',
        'Configured SQLite database file disappeared before it could be opened.'
      );
    }
    if (code === 'ELOOP') {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNSAFE_SYMLINK',
        'Database file path cannot be a symlink or NTFS junction.'
      );
    }
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured SQLite database file cannot be opened for reading (${code ?? 'IO_ERROR'}).`
    );
  }

  let fdStat: fs.BigIntStats;
  try {
    fdStat = fs.fstatSync(fd, { bigint: true });
    if (fdStat.isDirectory()) {
      throw new DatabaseOpenGuardError(
        'DATABASE_PATH_IS_DIRECTORY',
        'Configured SQLite database path is a directory, not a regular SQLite file.'
      );
    }
    if (!fdStat.isFile()) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNACCESSIBLE',
        'Configured SQLite database path is not a regular file.'
      );
    }
    if (fdStat.dev !== lstat.dev || fdStat.ino !== lstat.ino) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNACCESSIBLE',
        'Database file identity changed between stat and open.'
      );
    }
    if (fdStat.size === 0n) {
      throw new DatabaseOpenGuardError(
        'DATABASE_FILE_EMPTY',
        'Configured SQLite database file is 0 bytes. Refusing to open or overwrite an empty database file; ' +
          'verify DB_DIR or restore from a verified backup.'
      );
    }

    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 16 || !header.equals(SQLITE_HEADER_MAGIC)) {
      throw new DatabaseOpenGuardError(
        'DATABASE_CORRUPT',
        'Configured SQLite database file does not have a valid SQLite 3 header.'
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  let database: DatabaseSync;
  try {
    database = new DatabaseSync(resolvedPath, { readOnly: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DatabaseOpenGuardError(
      'DATABASE_CORRUPT',
      `Configured SQLite database file could not be opened by SQLite: ${message}`
    );
  }

  try {
    const kind = classifyOpenedCosGallerySchema(database);
    const tableRows = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    return {
      kind,
      dev: fdStat.dev,
      ino: fdStat.ino,
      size: fdStat.size,
      tables: new Set(tableRows.map((row) => row.name))
    };
  } finally {
    database.close();
  }
}

export function assertDatabaseDirectoryReachable(
  dbDir: string,
  options: {
    mode: 'read' | 'write';
    allowCreateInIsolatedTest?: boolean;
    databasePath?: string;
    nodeEnv?: string;
    repoRoot?: string;
    tempRoot?: string;
  }
): { exists: boolean; created: boolean } {
  const resolvedDir = path.resolve(dbDir);
  const targetForTestBoundary = options.databasePath ?? path.join(resolvedDir, 'gallery.sqlite');
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const repoRoot = options.repoRoot ?? defaultRepositoryRoot;
  const tempRoot = options.tempRoot;

  if (nodeEnv === 'test' && !isIsolatedTestDatabaseAllowed(targetForTestBoundary, { nodeEnv, repoRoot, tempRoot })) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      'Refusing to open or create a database outside an isolated temp directory (or inside a repository/worktree root) while NODE_ENV=test. Configure an isolated temp DB_DIR.'
    );
  }

  assertNoSymlinkOrJunction(resolvedDir, 'Database directory');

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      if (
        options.allowCreateInIsolatedTest &&
        isIsolatedTestDatabaseAllowed(targetForTestBoundary, { nodeEnv, repoRoot, tempRoot })
      ) {
        fs.mkdirSync(resolvedDir, { recursive: true });
        return { exists: true, created: true };
      }
      throw new DatabaseOpenGuardError(
        'DATABASE_DIR_MISSING',
        'Configured database directory does not exist. Verify DB_DIR or run "pnpm --dir server init-db" for a new installation.'
      );
    }
    if (code === 'ENOTDIR') {
      throw new DatabaseOpenGuardError(
        'DATABASE_DIR_NOT_DIRECTORY',
        'Configured database directory path is blocked by a non-directory entry.'
      );
    }
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured database directory is inaccessible (${code ?? 'IO_ERROR'}).`
    );
  }

  if (dirStat.isSymbolicLink()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNSAFE_SYMLINK',
      'Database directory cannot be a symlink or NTFS junction.'
    );
  }
  if (!dirStat.isDirectory()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_DIR_NOT_DIRECTORY',
      'Configured database directory path is not a directory.'
    );
  }

  try {
    const accessMode = fs.constants.R_OK | (options.mode === 'write' ? fs.constants.W_OK : 0);
    fs.accessSync(resolvedDir, accessMode);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured database directory lacks required permissions (${code ?? 'EACCES'}).`
    );
  }

  return { exists: true, created: false };
}

export function assertPersistentDatabaseOpenAllowed(
  databasePath: string,
  options: DatabaseOpenGuardOptions
): PersistentDatabaseOpenCheckResult {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const repoRoot = options.repoRoot ?? defaultRepositoryRoot;
  const tempRoot = options.tempRoot;

  if (databasePath === ':memory:') {
    if (!isIsolatedTestDatabaseAllowed(':memory:', { nodeEnv, repoRoot, tempRoot })) {
      throw new DatabaseOpenGuardError(
        'DATABASE_UNAVAILABLE',
        'In-memory SQLite database is forbidden outside isolated test mode.'
      );
    }
    return { exists: false, allowCreate: true, inspection: null };
  }

  const resolvedPath = path.resolve(databasePath);
  if (nodeEnv === 'test' && !isIsolatedTestDatabaseAllowed(resolvedPath, { nodeEnv, repoRoot, tempRoot })) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      'Refusing to open or create a database outside an isolated temp directory (or inside a repository/worktree root) while NODE_ENV=test. Configure an isolated temp DB_DIR.'
    );
  }

  const dbDir = path.dirname(resolvedPath);
  const allowCreate =
    options.mode === 'write' &&
    options.allowCreateInIsolatedTest === true &&
    isIsolatedTestDatabaseAllowed(resolvedPath, { nodeEnv, repoRoot, tempRoot });

  assertDatabaseDirectoryReachable(dbDir, {
    mode: options.mode,
    allowCreateInIsolatedTest: allowCreate,
    databasePath: resolvedPath,
    nodeEnv,
    repoRoot,
    tempRoot
  });

  assertNoSymlinkOrJunction(resolvedPath, 'Database file');

  let targetStat: fs.BigIntStats;
  try {
    targetStat = fs.lstatSync(resolvedPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT') {
      if (allowCreate) {
        return { exists: false, allowCreate: true, inspection: null };
      }
      throw new DatabaseOpenGuardError(
        'DATABASE_FILE_MISSING',
        'Configured SQLite database file does not exist. CosGallery will not automatically create an empty database. ' +
          'Run "pnpm --dir server init-db" (or "migrate --init") for a brand-new installation, or verify DB_DIR and restore from backup.'
      );
    }
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured SQLite database file is inaccessible (${code ?? 'IO_ERROR'}).`
    );
  }

  if (targetStat.isSymbolicLink()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNSAFE_SYMLINK',
      'Database file cannot be a symlink or NTFS junction.'
    );
  }
  if (targetStat.isDirectory()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_PATH_IS_DIRECTORY',
      'Configured SQLite database path is a directory, not a regular SQLite file.'
    );
  }
  if (!targetStat.isFile()) {
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      'Configured SQLite database path is not a regular file.'
    );
  }

  try {
    const accessMode = fs.constants.R_OK | (options.mode === 'write' ? fs.constants.W_OK : 0);
    fs.accessSync(resolvedPath, accessMode);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Configured SQLite database file lacks required permissions (${code ?? 'EACCES'}).`
    );
  }

  const inspection = inspectCosGalleryDatabase(resolvedPath, targetStat);
  return { exists: true, allowCreate: false, inspection };
}

function tryUnlinkEmptyDisappearanceStub(
  resolvedPath: string,
  stubStat: fs.BigIntStats,
  preDev: bigint,
  preIno: bigint
): void {
  try {
    const current = fs.lstatSync(resolvedPath, { bigint: true });
    if (
      current.isFile() &&
      !current.isSymbolicLink() &&
      current.dev === stubStat.dev &&
      current.ino === stubStat.ino &&
      current.size === 0n &&
      !(current.dev === preDev && current.ino === preIno && stubStat.size > 0n)
    ) {
      fs.unlinkSync(resolvedPath);
    }
  } catch {
    // Never mask the original DATABASE_FILE_MISSING error.
  }
}

/**
 * Opens an existing persistent CosGallery SQLite database with pre-open validation
 * AND post-open (dev, ino) + schema verification to prevent stat-to-open disappearance
 * or replacement races.
 */
export function openGuardedDatabase(
  databasePath: string,
  options: DatabaseOpenGuardOptions
): DatabaseSync {
  const preCheck = assertPersistentDatabaseOpenAllowed(databasePath, options);
  const resolvedPath = path.resolve(databasePath);

  if (!preCheck.exists) {
    // Only reachable when allowCreateInIsolatedTest && isIsolatedTestDatabaseAllowed.
    return new DatabaseSync(resolvedPath, { readOnly: options.mode === 'read' });
  }

  const inspection = preCheck.inspection!;
  options._beforeOpenForTest?.();

  let database: DatabaseSync;
  try {
    database = new DatabaseSync(resolvedPath, { readOnly: options.mode === 'read' });
  } catch (error) {
    if (!fs.existsSync(resolvedPath)) {
      throw new DatabaseOpenGuardError(
        'DATABASE_FILE_MISSING',
        'Configured SQLite database file disappeared during open.'
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new DatabaseOpenGuardError(
      'DATABASE_UNACCESSIBLE',
      `Failed to open SQLite database: ${message}`
    );
  }

  try {
    const postStat = fs.lstatSync(resolvedPath, { bigint: true });
    if (postStat.isSymbolicLink()) {
      database.close();
      throw new DatabaseOpenGuardError(
        'DATABASE_UNSAFE_SYMLINK',
        'Database file path became a symlink or NTFS junction during open.'
      );
    }

    const identityChanged = postStat.dev !== inspection.dev || postStat.ino !== inspection.ino;
    const tableCount = Number(
      (
        database
          .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'")
          .get() as { count: number }
      ).count
    );

    if (identityChanged || tableCount === 0) {
      database.close();
      if (options.mode === 'write' && tableCount === 0 && postStat.size === 0n) {
        tryUnlinkEmptyDisappearanceStub(resolvedPath, postStat, inspection.dev, inspection.ino);
        throw new DatabaseOpenGuardError(
          'DATABASE_FILE_MISSING',
          'Database file disappeared during open; cleaned up empty stub and refused to continue.'
        );
      }
      throw new DatabaseOpenGuardError(
        'DATABASE_UNACCESSIBLE',
        'Database file identity changed during open.'
      );
    }

    // Re-verify the opened handle still contains a recognized CosGallery/Foldergram schema.
    classifyOpenedCosGallerySchema(database);
    return database;
  } catch (error) {
    try {
      database.close();
    } catch {
      // Already closed.
    }
    throw error;
  }
}
