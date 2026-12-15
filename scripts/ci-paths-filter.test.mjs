import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fileURLToPath } from 'node:url';

import {
  classifyCiRun,
  isPureDocsPath,
  listChangedFilesFromGit,
} from './ci-paths-filter.mjs';
import { requiredChecks } from './release-preflight.mjs';

test('isPureDocsPath allows strictly root *.md and docs/** (excluding docs manifests) and rejects code/workflow/script paths', () => {
  const allowed = [
    'README.md',
    'AGENTS.md',
    'SECURITY.md',
    'CHANGELOG.MD',
    'docs/index.md',
    'docs/governance-runtime.md',
    'docs/en/guide/getting-started.md',
    'docs/中文文档/指南.md',
    'docs/.vitepress/config.mts',
  ];
  for (const p of allowed) {
    assert.equal(isPureDocsPath(p), true, `Expected docs-only allowlist match: ${p}`);
  }

  const rejected = [
    '',
    '/README.md',
    '../README.md',
    'docs/../server/src/index.ts',
    'docs/package.json',
    'docs/.npmrc',
    '.github/workflows/verify.yml',
    '.github/pull_request_template.md',
    '.github/dependabot.yml',
    'scripts/check-governance.mjs',
    'scripts/run-win-core-tests.mjs',
    'scripts/ci-paths-filter.mjs',
    'server/README.md',
    'server/src/index.ts',
    'server/test/smart-collections.test.ts',
    'client/README.md',
    'client/vite.config.ts',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.node-version',
    'docs/a.md\0evil',
  ];
  for (const p of rejected) {
    assert.equal(isPureDocsPath(p), false, `Expected full-CI rejection for: ${p}`);
  }
});

test('classifyCiRun enforces strict event, fail-closed diff error, empty list, pure-docs, and mixed PR rules', () => {
  // Pure docs PR -> docsOnly=true
  assert.deepEqual(
    classifyCiRun({
      eventName: 'pull_request',
      changedFiles: ['AGENTS.md', 'docs/governance-runtime.md', 'docs/architecture-decisions.md'],
    }).docsOnly,
    true,
  );

  // Mixed docs + workflow / scripts / code -> docsOnly=false
  for (const nonDoc of [
    '.github/workflows/verify.yml',
    'scripts/run-win-core-tests.mjs',
    'docs/package.json',
    'package.json',
    'pnpm-lock.yaml',
    'server/src/app.ts',
    'client/src/App.vue',
  ]) {
    const res = classifyCiRun({
      eventName: 'pull_request',
      changedFiles: ['docs/governance-runtime.md', nonDoc],
    });
    assert.equal(res.docsOnly, false, `Mixed PR with ${nonDoc} must run full CI`);
    assert.deepEqual(res.nonDocsFiles, [nonDoc]);
  }

  // push to main and workflow_dispatch ALWAYS run full CI even when only docs changed!
  for (const eventName of ['push', 'workflow_dispatch', 'schedule', '']) {
    const res = classifyCiRun({
      eventName,
      changedFiles: ['README.md', 'docs/governance-runtime.md'],
    });
    assert.equal(res.docsOnly, false, `Event ${eventName} must NEVER use docs-only fast path`);
  }

  // Fail-closed on empty diff or git diff error
  assert.equal(classifyCiRun({ eventName: 'pull_request', changedFiles: [] }).docsOnly, false);
  assert.equal(
    classifyCiRun({ eventName: 'pull_request', changedFiles: ['README.md'], listError: 'missing base sha' }).docsOnly,
    false,
  );
});

test('listChangedFilesFromGit handles Unicode paths and --no-renames (rename from code into docs forces full CI)', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosgallery-c1-filter-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd: tempDir, encoding: 'utf8', windowsHide: true }).trim();

  try {
    git('init', '-b', 'main');
    git('config', 'user.email', 'ci-test@example.invalid');
    git('config', 'user.name', 'CI Test');
    fs.mkdirSync(path.join(tempDir, 'server'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'server', 'notes.md'), 'initial content\n');
    fs.writeFileSync(path.join(tempDir, 'docs', 'guide.md'), 'guide\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    // Pure docs Unicode edit
    fs.writeFileSync(path.join(tempDir, 'docs', '中文说明.md'), 'hello\n');
    git('add', '.');
    git('commit', '-m', 'docs only');
    const docsFiles = listChangedFilesFromGit({ baseSha, headRef: 'HEAD', cwd: tempDir });
    assert.deepEqual(docsFiles, ['docs/中文说明.md']);
    assert.equal(classifyCiRun({ eventName: 'pull_request', changedFiles: docsFiles }).docsOnly, true);

    // Rename server/notes.md -> docs/notes.md: --no-renames MUST include server/notes.md -> forces full CI!
    git('mv', 'server/notes.md', 'docs/notes.md');
    git('commit', '-m', 'move server file into docs');
    const renamedFiles = listChangedFilesFromGit({ baseSha, headRef: 'HEAD', cwd: tempDir });
    assert.ok(renamedFiles.includes('server/notes.md'), 'Old non-docs path must appear in --no-renames diff');
    assert.equal(classifyCiRun({ eventName: 'pull_request', changedFiles: renamedFiles }).docsOnly, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('verify.yml preserves every exact required check name from release-preflight.mjs exactly once', () => {
  const verifyYmlPath = fileURLToPath(new URL('../.github/workflows/verify.yml', import.meta.url));
  const content = fs.readFileSync(verifyYmlPath, 'utf8');
  const jobNames = [...content.matchAll(/^ {4}name:\s*(.+?)\s*$/gm)].map((match) => match[1].trim());
  for (const required of requiredChecks) {
    const matches = jobNames.filter((name) => name === required);
    assert.equal(
      matches.length,
      1,
      `Expected verify.yml to define required check "${required}" exactly once, found ${matches.length} (all job names: ${jobNames.join(', ')})`,
    );
  }
});
