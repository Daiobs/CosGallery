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
  runCiPathsFilterCli,
} from './ci-paths-filter.mjs';
import { requiredChecks } from './release-preflight.mjs';

function extractWorkflowJobBlock(yamlContent, jobKey) {
  const lines = yamlContent.split(/\r?\n/);
  const startHeader = `  ${jobKey}:`;
  const startIdx = lines.findIndex((line) => line === startHeader);
  assert.notEqual(startIdx, -1, `Expected job "${jobKey}" in workflow YAML`);

  const collected = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join('\n');
}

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

test('runCiPathsFilterCli end-to-end covers pure-docs, mixed, unreadable base, empty diff, push, and workflow_dispatch', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosgallery-c1-cli-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd: tempDir, encoding: 'utf8', windowsHide: true }).trim();

  try {
    git('init', '-b', 'main');
    git('config', 'user.email', 'ci-test@example.invalid');
    git('config', 'user.name', 'CI Test');
    fs.mkdirSync(path.join(tempDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'docs', 'guide.md'), 'v1\n');
    fs.writeFileSync(path.join(tempDir, '.github', 'workflows', 'verify.yml'), 'name: Verify\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    // 1. Empty diff (baseSha === HEAD) -> fail-closed
    const emptyOut = path.join(tempDir, 'out-empty.txt');
    const emptyRes = runCiPathsFilterCli(
      { GITHUB_EVENT_NAME: 'pull_request', CI_BASE_SHA: baseSha, CI_HEAD_REF: 'HEAD', GITHUB_OUTPUT: emptyOut },
      tempDir,
    );
    assert.equal(emptyRes.docsOnly, false);
    assert.equal(emptyRes.totalFiles, 0);
    assert.match(fs.readFileSync(emptyOut, 'utf8'), /^docs_only=false$/m);

    // 2. Pure docs commit -> pull_request qualifies for docs fast path
    fs.writeFileSync(path.join(tempDir, 'docs', 'guide.md'), 'v2\n');
    git('add', 'docs/guide.md');
    git('commit', '-m', 'docs update');

    const docsOut = path.join(tempDir, 'out-docs.txt');
    const docsSummary = path.join(tempDir, 'summary-docs.md');
    const docsRes = runCiPathsFilterCli(
      {
        GITHUB_EVENT_NAME: 'pull_request',
        CI_BASE_SHA: baseSha,
        CI_HEAD_REF: 'HEAD',
        GITHUB_OUTPUT: docsOut,
        GITHUB_STEP_SUMMARY: docsSummary,
      },
      tempDir,
    );
    assert.equal(docsRes.docsOnly, true);
    assert.equal(docsRes.totalFiles, 1);
    assert.deepEqual(docsRes.nonDocsFiles, []);
    assert.match(fs.readFileSync(docsOut, 'utf8'), /^docs_only=true$/m);
    assert.match(fs.readFileSync(docsSummary, 'utf8'), /docs-only-fast-path/);

    // 3. Same pure-docs repo state under push / workflow_dispatch -> MUST fail closed to full CI
    for (const eventName of ['push', 'workflow_dispatch']) {
      const eventOut = path.join(tempDir, `out-${eventName}.txt`);
      const eventRes = runCiPathsFilterCli(
        { GITHUB_EVENT_NAME: eventName, CI_BASE_SHA: baseSha, CI_HEAD_REF: 'HEAD', GITHUB_OUTPUT: eventOut },
        tempDir,
      );
      assert.equal(eventRes.docsOnly, false, `${eventName} must never take docs fast path`);
      assert.match(fs.readFileSync(eventOut, 'utf8'), /^docs_only=false$/m);
    }

    // 4. Unreadable/missing base SHA (e.g. shallow clone or unknown commit) -> fail closed
    const badBaseOut = path.join(tempDir, 'out-bad-base.txt');
    const badBaseRes = runCiPathsFilterCli(
      {
        GITHUB_EVENT_NAME: 'pull_request',
        CI_BASE_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        CI_HEAD_REF: 'HEAD',
        GITHUB_OUTPUT: badBaseOut,
      },
      tempDir,
    );
    assert.equal(badBaseRes.docsOnly, false);
    assert.equal(badBaseRes.totalFiles, 0);
    assert.match(badBaseRes.reason, /Unable to determine PR changed files/);
    assert.match(fs.readFileSync(badBaseOut, 'utf8'), /^docs_only=false$/m);

    // 5. Mixed commit (docs + .github/workflows/verify.yml) -> full CI with exact nonDocsFiles
    fs.writeFileSync(path.join(tempDir, '.github', 'workflows', 'verify.yml'), 'name: Verify # updated\n');
    git('add', '.github/workflows/verify.yml');
    git('commit', '-m', 'touch workflow');

    const mixedOut = path.join(tempDir, 'out-mixed.txt');
    const mixedRes = runCiPathsFilterCli(
      { GITHUB_EVENT_NAME: 'pull_request', CI_BASE_SHA: baseSha, CI_HEAD_REF: 'HEAD', GITHUB_OUTPUT: mixedOut },
      tempDir,
    );
    assert.equal(mixedRes.docsOnly, false);
    assert.equal(mixedRes.totalFiles, 2);
    assert.deepEqual(mixedRes.nonDocsFiles, ['.github/workflows/verify.yml']);
    assert.match(fs.readFileSync(mixedOut, 'utf8'), /^docs_only=false$/m);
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

function extractWorkflowJobSteps(jobBlock) {
  const lines = jobBlock.split(/\r?\n/);
  const steps = [];
  let current = null;
  for (const line of lines) {
    if (/^ {6}-\s+/.test(line)) {
      if (current) {
        steps.push(current.join('\n'));
      }
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) {
    steps.push(current.join('\n'));
  }
  return steps;
}

test('all repository workflows avoid falsy GitHub Actions ternary traps (e.g. && 0 ||) and verify.yml guards classify + docs-fast-path', () => {
  const workflowsDir = fileURLToPath(new URL('../.github/workflows', import.meta.url));
  const workflowFiles = fs
    .readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/i.test(file))
    .sort();
  assert.ok(workflowFiles.includes('verify.yml'), 'Expected .github/workflows/verify.yml to exist');

  // Guard every ${{ ... }} expression across all workflows against the falsy-branch ternary trap:
  // In GitHub Actions expressions, 0, -0, 0.0, 0x0, false, '', "", null, and NaN are falsy, so
  // `<cond> && <falsy> || <fallback>` ALWAYS evaluates to `<fallback>`.
  const falsyTernaryPattern = /&&\s*(?:-?0(?:\.0+)?|0x0+|false|''|""|null|NaN)\s*\|\|/i;
  assert.equal(
    falsyTernaryPattern.test(" github.event_name == 'pull_request' && 0 || 1 "),
    true,
    'Guard regex itself must catch the C01 && 0 || 1 bug',
  );
  assert.equal(
    falsyTernaryPattern.test(" github.event_name == 'pull_request' && format('verify-pr-{0}', github.event.pull_request.number) || format('verify-run-{0}', github.run_id) "),
    false,
    'Guard regex must allow non-empty string truthy ternary branches',
  );

  for (const file of workflowFiles) {
    const fullPath = path.join(workflowsDir, file);
    const content = fs.readFileSync(fullPath, 'utf8');
    const expressions = [...content.matchAll(/\$\{\{([\s\S]*?)\}\}/g)];
    for (const match of expressions) {
      const expr = match[1];
      assert.equal(
        falsyTernaryPattern.test(expr),
        false,
        `Workflow ${file} contains falsy ternary trap in expression: \${{${expr}}}`,
      );
    }
  }

  const verifyYmlPath = path.join(workflowsDir, 'verify.yml');
  const verifyContent = fs.readFileSync(verifyYmlPath, 'utf8');

  // 1. classify job: pull_request checkout MUST be a dedicated step with literal fetch-depth: 0 (no ternary expression)
  const classifyBlock = extractWorkflowJobBlock(verifyContent, 'classify');
  assert.doesNotMatch(
    classifyBlock,
    /fetch-depth:\s*\$\{\{/,
    'classify job must not compute fetch-depth via GitHub Actions expression (risk of falsy 0 ternary bug)',
  );
  const classifySteps = extractWorkflowJobSteps(classifyBlock);
  const prCheckoutStep = classifySteps.find(
    (step) =>
      /if:\s*github\.event_name\s*==\s*'pull_request'(?:\s|$)/.test(step) &&
      /uses:\s*actions\/checkout@v\d+/.test(step),
  );
  assert.ok(prCheckoutStep, 'classify job must define a pull_request actions/checkout step');
  assert.match(prCheckoutStep, /fetch-depth:\s*0\b/, 'classify pull_request checkout step must use literal fetch-depth: 0');
  assert.doesNotMatch(prCheckoutStep, /fetch-depth:\s*1\b/, 'classify pull_request checkout step must not use fetch-depth: 1');

  // 2. docs-fast-path job: job-level and pr_diff step-level defensive pull_request guards + fetch-depth: 0
  const docsFastPathBlock = extractWorkflowJobBlock(verifyContent, 'docs-fast-path');
  assert.match(
    docsFastPathBlock,
    /if:\s*github\.event_name\s*==\s*'pull_request'\s*&&\s*needs\.classify\.outputs\.docs_only\s*==\s*'true'/,
    'docs-fast-path job must enforce both pull_request event and classify docs_only == true',
  );
  const docsFastPathSteps = extractWorkflowJobSteps(docsFastPathBlock);
  const docsCheckoutStep = docsFastPathSteps.find((step) => /uses:\s*actions\/checkout@v\d+/.test(step));
  assert.ok(docsCheckoutStep, 'docs-fast-path job must define an actions/checkout step');
  assert.match(docsCheckoutStep, /fetch-depth:\s*0\b/, 'docs-fast-path checkout must use fetch-depth: 0');

  const docsPrDiffStep = docsFastPathSteps.find((step) => /id:\s*pr_diff\b/.test(step));
  assert.ok(docsPrDiffStep, 'docs-fast-path job must define the pr_diff step');
  assert.match(
    docsPrDiffStep,
    /if:\s*github\.event_name\s*==\s*'pull_request'(?:\s|$)/,
    'docs-fast-path pr_diff step must guard pull_request.base.sha access with if: github.event_name == \'pull_request\'',
  );
  assert.match(docsPrDiffStep, /git diff --check/, 'docs-fast-path pr_diff step must execute git diff --check');
});
