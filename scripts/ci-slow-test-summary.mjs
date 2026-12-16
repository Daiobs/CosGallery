import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function normalizeRelativeTestFile(rawFilePath) {
  if (typeof rawFilePath !== 'string' || rawFilePath.trim().length === 0) {
    return '(unknown)';
  }
  const normalized = rawFilePath.replaceAll('\\', '/').trim();
  const testSegmentMatch = /(?:^|\/)(test\/.+)$/i.exec(normalized);
  if (testSegmentMatch) {
    return testSegmentMatch[1];
  }
  return path.posix.basename(normalized) || '(unknown)';
}

function escapeMarkdownCell(rawText) {
  return String(rawText ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', "'")
    .trim();
}

function formatDurationMs(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return '0 ms';
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(2)} s`;
  }
  return `${Math.round(durationMs)} ms`;
}

export function summarizeVitestJsonReport(
  report,
  { thresholdMs = 5000, topTests = 10, topFiles = 5 } = {},
) {
  const safeThreshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : 5000;
  const suites = Array.isArray(report?.testResults) ? report.testResults : [];

  const allTests = [];
  const allFiles = [];

  for (const suite of suites) {
    const file = normalizeRelativeTestFile(suite?.name);
    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : [];
    let summedDurationMs = 0;

    for (const assertion of assertions) {
      const durationMs =
        typeof assertion?.duration === 'number' && Number.isFinite(assertion.duration) && assertion.duration >= 0
          ? assertion.duration
          : 0;
      summedDurationMs += durationMs;
      allTests.push({
        file,
        name: String(assertion?.fullName || assertion?.title || '(unnamed test)'),
        status: String(assertion?.status || 'unknown'),
        durationMs,
      });
    }

    const startTime = typeof suite?.startTime === 'number' ? suite.startTime : Number.NaN;
    const endTime = typeof suite?.endTime === 'number' ? suite.endTime : Number.NaN;
    const wallDurationMs =
      Number.isFinite(startTime) && Number.isFinite(endTime) && endTime >= startTime
        ? endTime - startTime
        : summedDurationMs;

    allFiles.push({
      file,
      testCount: assertions.length,
      durationMs: wallDurationMs,
    });
  }

  const byDurationDesc = (a, b) =>
    b.durationMs !== a.durationMs
      ? b.durationMs - a.durationMs
      : a.file.localeCompare(b.file) || String(a.name ?? '').localeCompare(String(b.name ?? ''));

  const sortedTests = [...allTests].sort(byDurationDesc);
  const sortedFiles = [...allFiles].sort(byDurationDesc);
  const slowTests = sortedTests.filter((item) => item.durationMs >= safeThreshold);

  return {
    thresholdMs: safeThreshold,
    totalFiles: allFiles.length,
    totalTests: allTests.length,
    slowTestCount: slowTests.length,
    slowTests,
    topSlowestTests: sortedTests.slice(0, topTests),
    topSlowestFiles: sortedFiles.slice(0, topFiles),
  };
}

export function formatSlowTestMarkdown(summary, label = 'Server tests') {
  const lines = [
    `### Slow Test Signal — ${escapeMarkdownCell(label)}`,
    '',
    `- Files inspected: ${summary.totalFiles} | Tests inspected: ${summary.totalTests} | Tests >= ${formatDurationMs(summary.thresholdMs)}: **${summary.slowTestCount}**`,
    '',
  ];

  if (summary.slowTests.length > 0) {
    lines.push(`#### Tests >= ${formatDurationMs(summary.thresholdMs)} (top ${Math.min(summary.slowTests.length, 20)})`);
    lines.push('');
    lines.push('| Duration | Status | File | Test |');
    lines.push('| ---: | --- | --- | --- |');
    for (const item of summary.slowTests.slice(0, 20)) {
      lines.push(
        `| ${formatDurationMs(item.durationMs)} | \`${escapeMarkdownCell(item.status)}\` | \`${escapeMarkdownCell(item.file)}\` | ${escapeMarkdownCell(item.name)} |`,
      );
    }
    lines.push('');
  }

  if (summary.topSlowestFiles.length > 0) {
    lines.push(`#### Top ${summary.topSlowestFiles.length} Slowest Test Files`);
    lines.push('');
    lines.push('| Duration | Tests | File |');
    lines.push('| ---: | ---: | --- |');
    for (const item of summary.topSlowestFiles) {
      lines.push(`| ${formatDurationMs(item.durationMs)} | ${item.testCount} | \`${escapeMarkdownCell(item.file)}\` |`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function parseSlowTestCliArgs(argv) {
  let reportPath = '';
  let label = 'Server tests';
  let thresholdMs = 5000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report' && i + 1 < argv.length) {
      reportPath = argv[++i];
    } else if (arg.startsWith('--report=')) {
      reportPath = arg.slice('--report='.length);
    } else if (arg === '--label' && i + 1 < argv.length) {
      label = argv[++i];
    } else if (arg.startsWith('--label=')) {
      label = arg.slice('--label='.length);
    } else if (arg === '--threshold-ms' && i + 1 < argv.length) {
      thresholdMs = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--threshold-ms=')) {
      thresholdMs = Number.parseInt(arg.slice('--threshold-ms='.length), 10);
    }
  }

  return {
    reportPath: reportPath.trim(),
    label: label.replace(/[\r\n]+/g, ' ').trim() || 'Server tests',
    thresholdMs: Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : 5000,
  };
}

export function runSlowTestSummaryCli(argv = process.argv.slice(2), env = process.env) {
  const { reportPath, label, thresholdMs } = parseSlowTestCliArgs(argv);
  if (!reportPath || !existsSync(reportPath)) {
    console.log(`[slow-test-summary] Report not found for "${label}"; skipping non-blocking timing summary.`);
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[slow-test-summary] Could not parse report for "${label}" (${message}); skipping.`);
    return null;
  }

  const summary = summarizeVitestJsonReport(parsed, { thresholdMs });
  const slowest = summary.topSlowestTests[0];
  const slowestText = slowest ? `${slowest.file} (${formatDurationMs(slowest.durationMs)})` : 'none';
  console.log(
    `[slow-test-summary] ${label}: ${summary.totalTests} tests across ${summary.totalFiles} files; ${summary.slowTestCount} test(s) >= ${thresholdMs}ms; slowest test: ${slowestText}`,
  );

  if (summary.slowTestCount > 0 && env.GITHUB_ACTIONS === 'true') {
    const sample = summary.slowTests
      .slice(0, 3)
      .map((item) => `${item.file} (${formatDurationMs(item.durationMs)})`)
      .join(', ');
    console.log(
      `::notice::${label}: ${summary.slowTestCount} test(s) exceeded ${formatDurationMs(thresholdMs)} (top: ${sample})`,
    );
  }

  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, formatSlowTestMarkdown(summary, label), 'utf8');
  }

  return summary;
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

const invokedPath = process.argv[1] ? normalizePathForMainCheck(process.argv[1]) : '';
const currentPath = normalizePathForMainCheck(fileURLToPath(import.meta.url));
if (invokedPath === currentPath) {
  runSlowTestSummaryCli();
}
