import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  collectMigrationsManifest,
  createBuildInfo,
  diffMigrationsManifests,
  root,
  validateMigrationsManifest,
} from "./build-info.mjs";

test("build identity records source at build time without private paths", () => {
  const value = createBuildInfo();
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  assert.equal(value.commit, commit);
  assert.match(value.tree, /^[a-f0-9]{40}$/);
  assert.equal(value.product, "CosGallery");
  assert.equal(typeof value.dirty, "boolean");
  assert.deepEqual(
    Object.keys(value).sort(),
    ["product", "version", "commit", "tree", "dirty", "builtAt", "node"].sort(),
  );
  assert(!JSON.stringify(value).includes(root));
});

test("source archive outside Git is explicitly unverified, not current runtime HEAD", () => {
  const folder = mkdtempSync(join(tmpdir(), "cosgallery-build-test-"));
  try {
    const value = createBuildInfo(folder);
    assert.equal(value.commit, null);
    assert.equal(value.tree, null);
    assert.equal(value.dirty, null);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("server build identity includes ordered SQL migration filenames, SHA-256 digests, and latestVersion distinct from count", () => {
  const value = createBuildInfo(root, { includeMigrations: true });
  assert.ok(value.migrations);
  assert.equal(value.migrations.count, value.migrations.files.length);
  assert.ok(value.migrations.count >= 38);
  assert.equal(value.migrations.files[0].filename, "000001_baseline.sql");
  assert.equal(value.migrations.files[0].version, "000001");
  assert.ok(
    value.migrations.files.some(
      (entry) => entry.filename === "000040_upstream_staging_and_unpack.sql",
    ),
  );
  assert.ok(Number(value.migrations.latestVersion) >= 40);
  assert.notEqual(
    value.migrations.count,
    Number(value.migrations.latestVersion),
  );
  assert.match(value.migrations.digest, /^[0-9a-f]{64}$/);
  const filenames = value.migrations.files.map((entry) => entry.filename);
  const sorted = [...filenames].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  assert.deepEqual(filenames, sorted);
  for (const entry of value.migrations.files) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(entry.size) && entry.size > 0);
  }
  assert(!JSON.stringify(value).includes(root));
  assert.doesNotThrow(() => validateMigrationsManifest(value.migrations));
});

test("migration manifest normalizes CRLF/LF consistently and rejects missing, duplicate-version, out-of-order, tampered, or linked entries", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "cosgallery-migrations-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));

  const lfDir = join(folder, "lf");
  const crlfDir = join(folder, "crlf");
  mkdirSync(lfDir);
  mkdirSync(crlfDir);
  const sql1 = "-- migrate:up\nCREATE TABLE demo(id INTEGER PRIMARY KEY);\n";
  const sql2 = "-- migrate:up\nALTER TABLE demo ADD COLUMN note TEXT;\n";
  writeFileSync(join(lfDir, "000001_init.sql"), sql1, "utf8");
  writeFileSync(join(lfDir, "000004_note.sql"), sql2, "utf8");
  writeFileSync(
    join(crlfDir, "000001_init.sql"),
    sql1.replaceAll("\n", "\r\n"),
    "utf8",
  );
  writeFileSync(
    join(crlfDir, "000004_note.sql"),
    sql2.replaceAll("\n", "\r\n"),
    "utf8",
  );

  const lfManifest = collectMigrationsManifest(lfDir);
  const crlfManifest = collectMigrationsManifest(crlfDir);
  assert.deepEqual(crlfManifest, lfManifest);
  assert.equal(lfManifest.count, 2);
  assert.equal(lfManifest.latestVersion, "000004");
  assert.deepEqual(diffMigrationsManifests(lfManifest, crlfManifest), []);

  // Tampered digest / out-of-order / wrong count rejected
  const tamperedDigest = structuredClone(lfManifest);
  tamperedDigest.digest = "0".repeat(64);
  assert.throws(
    () => validateMigrationsManifest(tamperedDigest),
    /digest does not match/,
  );

  const reversed = structuredClone(lfManifest);
  reversed.files.reverse();
  assert.throws(() => validateMigrationsManifest(reversed), /strictly ordered/);

  // Empty dir & missing dir rejected
  const emptyDir = join(folder, "empty");
  mkdirSync(emptyDir);
  assert.throws(() => collectMigrationsManifest(emptyDir), /must not be empty/);
  assert.throws(() => collectMigrationsManifest(join(folder, "missing")));

  // Duplicate version prefix rejected
  const dupDir = join(folder, "dup");
  mkdirSync(dupDir);
  writeFileSync(join(dupDir, "000001_a.sql"), sql1, "utf8");
  writeFileSync(join(dupDir, "000001_b.sql"), sql2, "utf8");
  assert.throws(
    () => collectMigrationsManifest(dupDir),
    /Duplicate migration version/,
  );

  // Symlinked SQL entry rejected when link creation is permitted
  const linkDir = join(folder, "links");
  mkdirSync(linkDir);
  try {
    symlinkSync(
      join(lfDir, "000001_init.sql"),
      join(linkDir, "000001_init.sql"),
      "file",
    );
  } catch (error) {
    if (error.code === "EPERM" || error.code === "ENOTSUP") return;
    throw error;
  }
  assert.throws(() => collectMigrationsManifest(linkDir), /contains a link/);
});
