import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));

const SHA256_RE = /^[0-9a-f]{64}$/;
const MIGRATION_VERSION_RE = /^(\d+)(?:_.*)?\.sql$/;

/**
 * Normalizes CRLF (\r\n) to LF (\n) at byte level without altering any other bytes
 * so Git blobs (LF), Linux checkouts (LF), and Windows checkouts (CRLF) hash identically.
 */
export function normalizeSqlBytes(buffer) {
  if (!buffer.includes(0x0d)) return buffer;
  const out = Buffer.allocUnsafe(buffer.length);
  let write = 0;
  for (let read = 0; read < buffer.length; read++) {
    if (
      buffer[read] === 0x0d &&
      read + 1 < buffer.length &&
      buffer[read + 1] === 0x0a
    ) {
      continue;
    }
    out[write++] = buffer[read];
  }
  return out.subarray(0, write);
}

export function extractMigrationVersion(filename) {
  if (typeof filename !== "string") return null;
  const match = MIGRATION_VERSION_RE.exec(filename);
  return match ? match[1] : null;
}

export function compareMigrationVersions(left, right) {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const diff = BigInt(left) - BigInt(right);
    if (diff < 0n) return -1;
    if (diff > 0n) return 1;
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function computeLatestMigrationVersion(files) {
  let latest = null;
  for (const entry of files) {
    if (typeof entry?.version !== "string" || !entry.version) continue;
    if (
      latest === null ||
      compareMigrationVersions(entry.version, latest) > 0
    ) {
      latest = entry.version;
    }
  }
  return latest;
}

export function computeMigrationsDigest(files) {
  const hash = createHash("sha256");
  for (const entry of files) {
    hash.update(`${entry.filename}\0${entry.sha256}\n`);
  }
  return hash.digest("hex");
}

export function buildMigrationsManifestFromEntries(entries) {
  const ordered = [...entries].sort((left, right) =>
    left.filename < right.filename
      ? -1
      : left.filename > right.filename
        ? 1
        : 0,
  );
  return {
    count: ordered.length,
    latestVersion: computeLatestMigrationVersion(ordered),
    digest: computeMigrationsDigest(ordered),
    files: ordered,
  };
}

export function hashMigrationSqlEntry(filename, rawBuffer) {
  const normalized = normalizeSqlBytes(rawBuffer);
  return {
    filename,
    version: extractMigrationVersion(filename),
    size: normalized.length,
    sha256: createHash("sha256").update(normalized).digest("hex"),
  };
}

export function validateMigrationsManifest(
  manifest,
  label = "migrations",
  { requireNonEmpty = true } = {},
) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`${label} must be an object`);
  }
  if (!Array.isArray(manifest.files)) {
    throw new Error(`${label}.files must be an array`);
  }
  if (requireNonEmpty && manifest.files.length === 0) {
    throw new Error(`${label}.files must not be empty`);
  }
  const seenLower = new Set();
  const seenVersions = new Set();
  let previousFilename = null;
  for (const item of manifest.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid ${label} entry`);
    }
    if (
      typeof item.filename !== "string" ||
      !item.filename ||
      item.filename.includes("/") ||
      item.filename.includes("\\") ||
      item.filename === "." ||
      item.filename === ".." ||
      !item.filename.toLowerCase().endsWith(".sql") ||
      /[<>:"|?*\x00-\x1f]/.test(item.filename) ||
      /[. ]$/.test(item.filename) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(item.filename)
    ) {
      throw new Error(`Invalid ${label} filename: ${String(item.filename)}`);
    }
    if (previousFilename !== null && !(previousFilename < item.filename)) {
      throw new Error(`${label}.files must be strictly ordered by filename`);
    }
    previousFilename = item.filename;
    const lower = item.filename.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate ${label} filename: ${item.filename}`);
    }
    seenLower.add(lower);
    const expectedVersion = extractMigrationVersion(item.filename);
    if (item.version !== expectedVersion) {
      throw new Error(
        `Invalid ${label} version for ${item.filename}: expected ${String(expectedVersion)}`,
      );
    }
    if (expectedVersion !== null) {
      if (seenVersions.has(expectedVersion)) {
        throw new Error(`Duplicate ${label} version: ${expectedVersion}`);
      }
      seenVersions.add(expectedVersion);
    }
    if (
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      typeof item.sha256 !== "string" ||
      !SHA256_RE.test(item.sha256)
    ) {
      throw new Error(`Invalid ${label} digest metadata for ${item.filename}`);
    }
  }
  if (manifest.count !== manifest.files.length) {
    throw new Error(`${label}.count does not match ${label}.files.length`);
  }
  const expectedLatest = computeLatestMigrationVersion(manifest.files);
  if (manifest.latestVersion !== expectedLatest) {
    throw new Error(`${label}.latestVersion does not match ${label}.files`);
  }
  if (
    typeof manifest.digest !== "string" ||
    !SHA256_RE.test(manifest.digest) ||
    manifest.digest !== computeMigrationsDigest(manifest.files)
  ) {
    throw new Error(`${label}.digest does not match ${label}.files`);
  }
  return manifest;
}

export function inspectMigrationsDirectory(
  migrationsDir,
  { rejectDuplicateVersions = false } = {},
) {
  const resolved = resolve(migrationsDir);
  const dirStat = lstatSync(resolved);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(
      `Migrations path must be a regular directory: ${migrationsDir}`,
    );
  }
  const names = readdirSync(resolved).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const entries = [];
  const seenLower = new Set();
  const seenVersions = new Set();
  for (const name of names) {
    const fullPath = join(resolved, name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Migrations directory contains a link: ${name}`);
    }
    if (!name.toLowerCase().endsWith(".sql")) continue;
    if (!stat.isFile()) {
      throw new Error(`Unsupported migration entry: ${name}`);
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Case-colliding migration filename: ${name}`);
    }
    seenLower.add(lower);
    const entry = hashMigrationSqlEntry(name, readFileSync(fullPath));
    if (rejectDuplicateVersions && entry.version !== null) {
      if (seenVersions.has(entry.version)) {
        throw new Error(`Duplicate migration version: ${entry.version}`);
      }
      seenVersions.add(entry.version);
    }
    entries.push(entry);
  }
  return buildMigrationsManifestFromEntries(entries);
}

export function diffMigrationsManifests(expected, actual) {
  const differences = [];
  const expectedByName = new Map(
    expected.files.map((entry) => [entry.filename, entry]),
  );
  const actualByName = new Map(
    (actual?.files ?? []).map((entry) => [entry.filename, entry]),
  );
  for (const [filename, entry] of expectedByName) {
    const found = actualByName.get(filename);
    if (!found) {
      differences.push({
        side: "migrations",
        path: filename,
        issue: "missing",
      });
    } else if (entry.size !== found.size || entry.sha256 !== found.sha256) {
      differences.push({
        side: "migrations",
        path: filename,
        issue: "changed",
      });
    }
  }
  for (const filename of actualByName.keys()) {
    if (!expectedByName.has(filename)) {
      differences.push({ side: "migrations", path: filename, issue: "extra" });
    }
  }
  return differences;
}

export function collectMigrationsManifest(
  migrationsDir = resolve(root, "server", "db", "migrations"),
) {
  const manifest = inspectMigrationsDirectory(migrationsDir, {
    rejectDuplicateVersions: true,
  });
  validateMigrationsManifest(manifest, "migrations", { requireNonEmpty: true });
  return manifest;
}

// Only called while building. Runtime code must never inspect the checkout.
export function createBuildInfo(cwd = root, options = {}) {
  const { includeMigrations = false, migrationsDir } = options;
  const run = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  const version = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ).version;
  let commit = null,
    tree = null,
    dirty = null;
  try {
    commit = run("rev-parse", "HEAD");
    tree = run("rev-parse", "HEAD^{tree}");
    dirty = run("status", "--porcelain", "--untracked-files=normal").length > 0;
  } catch {
    /* Source archives without Git are explicitly unverified builds. */
  }
  const info = {
    product: "CosGallery",
    version,
    commit,
    tree,
    dirty,
    builtAt: new Date().toISOString(),
    node: process.version,
  };
  if (includeMigrations) {
    info.migrations = collectMigrationsManifest(
      migrationsDir ?? resolve(cwd, "server", "db", "migrations"),
    );
  }
  return info;
}
