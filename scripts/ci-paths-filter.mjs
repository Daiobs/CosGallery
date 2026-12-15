import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Strict C1 pure-docs path allowlist:
 * - Repository-root Markdown files only (e.g. README.md, AGENTS.md, SECURITY.md)
 * - Files under docs/** EXCEPT workspace/package manifests (docs/package.json, docs/.npmrc)
 *   which impact pnpm dependency/lockfile resolution across runtimes.
 *
 * Everything else (.github/**, scripts/**, server/**, client/**, package.json, pnpm-lock.yaml,
 * subdirectory *.md outside docs/, traversal segments, empty paths) fails closed -> false.
 */
export function isPureDocsPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return false;
  }
  const normalized = rawPath.replaceAll('\\', '/');
  if (
    normalized.length === 0 ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    normalized.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    return false;
  }

  if (!normalized.includes('/')) {
    return /^[^/]+\.md$/i.test(normalized);
  }

  if (normalized.startsWith('docs/')) {
    const lower = normalized.toLowerCase();
    if (lower === 'docs/package.json' || lower === 'docs/.npmrc') {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Classifies whether a CI run qualifies for the C1 pure-docs fast path.
 * Fail-closed invariants:
 * - ONLY `pull_request` events may qualify; `push` (e.g. main) and `workflow_dispatch` ALWAYS run full CI.
 * - Any error listing changed files or an empty file list ALWAYS runs full CI.
 * - 100% of changed files must satisfy `isPureDocsPath`.
 */
export function classifyCiRun({ eventName, changedFiles, listError = null }) {
  if (eventName !== 'pull_request') {
    return {
      docsOnly: false,
      reason: `Event "${eventName || 'unknown'}" always runs full verification.`,
      totalFiles: Array.isArray(changedFiles) ? changedFiles.length : 0,
      nonDocsFiles: [],
    };
  }

  if (listError) {
    return {
      docsOnly: false,
      reason: `Unable to determine PR changed files (${listError}); failing closed to full verification.`,
      totalFiles: 0,
      nonDocsFiles: [],
    };
  }

  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      docsOnly: false,
      reason: 'PR changed file list is empty; failing closed to full verification.',
      totalFiles: 0,
      nonDocsFiles: [],
    };
  }

  const nonDocsFiles = changedFiles.filter((filePath) => !isPureDocsPath(filePath));
  if (nonDocsFiles.length > 0) {
    return {
      docsOnly: false,
      reason: `Found ${nonDocsFiles.length} non-docs file(s) outside strict allowlist.`,
      totalFiles: changedFiles.length,
      nonDocsFiles: nonDocsFiles.slice(0, 20),
    };
  }

  return {
    docsOnly: true,
    reason: `All ${changedFiles.length} PR file(s) match strict docs-only allowlist (docs/** excluding manifests, or root *.md).`,
    totalFiles: changedFiles.length,
    nonDocsFiles: [],
  };
}

/**
 * Lists changed file paths between baseSha and headRef using `--no-renames` and `-z`
 * so both old and new paths of any rename are inspected and Unicode paths are never C-quoted.
 */
export function listChangedFilesFromGit({ baseSha, headRef = 'HEAD', cwd = process.cwd() }) {
  if (!baseSha || typeof baseSha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(baseSha.trim())) {
    throw new Error(`Invalid base SHA: "${baseSha ?? ''}"`);
  }
  const stdout = execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--no-renames', `${baseSha.trim()}...${headRef}`],
    {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return stdout.split('\0').filter((entry) => entry.length > 0);
}

function normalizePathForMainCheck(targetPath) {
  let resolved = path.resolve(targetPath);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Keep resolved path when unavailable.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function runCiPathsFilterCli(env = process.env, cwd = process.cwd()) {
  const eventName = (env.GITHUB_EVENT_NAME ?? '').trim();
  const baseSha = (env.CI_BASE_SHA ?? '').trim();
  const headRef = (env.CI_HEAD_REF ?? 'HEAD').trim() || 'HEAD';

  let changedFiles = [];
  let listError = null;
  if (eventName === 'pull_request') {
    try {
      changedFiles = listChangedFilesFromGit({ baseSha, headRef, cwd });
    } catch (error) {
      listError = error instanceof Error ? error.message : String(error);
    }
  }

  const classification = classifyCiRun({ eventName, changedFiles, listError });

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `docs_only=${classification.docsOnly ? 'true' : 'false'}\n`, 'utf8');
  }

  if (env.GITHUB_STEP_SUMMARY) {
    const lines = [
      '## Change Classification',
      `- Event: \`${eventName || 'unknown'}\``,
      `- Mode: \`${classification.docsOnly ? 'docs-only-fast-path' : 'full-verify'}\``,
      `- Reason: ${classification.reason}`,
      `- Changed files inspected: ${classification.totalFiles}`,
    ];
    if (classification.nonDocsFiles.length > 0) {
      lines.push(`- Sample non-docs paths: ${classification.nonDocsFiles.slice(0, 8).map((p) => `\`${p}\``).join(', ')}`);
    }
    lines.push('');
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
  }

  console.log(JSON.stringify(classification));
  return classification;
}

const invokedPath = process.argv[1] ? normalizePathForMainCheck(process.argv[1]) : '';
const currentPath = normalizePathForMainCheck(fileURLToPath(import.meta.url));
if (invokedPath === currentPath) {
  runCiPathsFilterCli();
}
