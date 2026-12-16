import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  formatSlowTestMarkdown,
  normalizeRelativeTestFile,
  parseSlowTestCliArgs,
  runSlowTestSummaryCli,
  summarizeVitestJsonReport,
} from './ci-slow-test-summary.mjs';

test('normalizeRelativeTestFile strips host prefixes and keeps only test-relative paths', () => {
  assert.equal(
    normalizeRelativeTestFile('/home/runner/work/CosGallery/CosGallery/server/test/work-removal.test.ts'),
    'test/work-removal.test.ts',
  );
  assert.equal(
    normalizeRelativeTestFile('C:\\workspace\\server\\test\\nested\\foo.test.ts'),
    'test/nested/foo.test.ts',
  );
  assert.equal(normalizeRelativeTestFile('/tmp/standalone.test.ts'), 'standalone.test.ts');
  assert.equal(normalizeRelativeTestFile(''), '(unknown)');
});

test('summarizeVitestJsonReport identifies slow tests >= threshold and ranks slowest files/tests', () => {
  const report = {
    testResults: [
      {
        name: '/runner/repo/server/test/fast.test.ts',
        startTime: 1000,
        endTime: 1120,
        assertionResults: [
          { fullName: 'fast > quick case', status: 'passed', duration: 42 },
        ],
      },
      {
        name: '/runner/repo/server/test/slow-suite.test.ts',
        startTime: 2000,
        endTime: 15500,
        assertionResults: [
          { fullName: 'slow > medium case', status: 'passed', duration: 2400 },
          { fullName: 'slow > heavy | pipe\ncase', status: 'passed', duration: 6450 },
          { fullName: 'slow > threshold exact', status: 'passed', duration: 5000 },
        ],
      },
    ],
  };

  const summary = summarizeVitestJsonReport(report, { thresholdMs: 5000 });
  assert.equal(summary.totalFiles, 2);
  assert.equal(summary.totalTests, 4);
  assert.equal(summary.slowTestCount, 2);
  assert.deepEqual(
    summary.slowTests.map((item) => [item.file, item.durationMs]),
    [
      ['test/slow-suite.test.ts', 6450],
      ['test/slow-suite.test.ts', 5000],
    ],
  );
  assert.equal(summary.topSlowestFiles[0].file, 'test/slow-suite.test.ts');
  assert.equal(summary.topSlowestFiles[0].durationMs, 13500);

  const md = formatSlowTestMarkdown(summary, 'Verify server tests (Node 24, shard 1/2)');
  assert.match(md, /Tests >= 5\.00 s: \*\*2\*\*/);
  assert.match(md, /slow > heavy \\\| pipe case/);
  assert.doesNotMatch(md, /\/runner\/repo/);
});

test('runSlowTestSummaryCli writes GITHUB_STEP_SUMMARY and fails open when report is missing or invalid', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosgallery-slow-summary-'));
  try {
    const missing = runSlowTestSummaryCli(
      ['--report', path.join(tempDir, 'does-not-exist.json'), '--label', 'Shard 1'],
      {},
    );
    assert.equal(missing, null);

    const corruptPath = path.join(tempDir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not-json', 'utf8');
    const corrupt = runSlowTestSummaryCli(['--report', corruptPath, '--label', 'Shard 1'], {});
    assert.equal(corrupt, null);

    const validPath = path.join(tempDir, 'valid.json');
    const summaryPath = path.join(tempDir, 'summary.md');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        testResults: [
          {
            name: '/workspace/server/test/alpha.test.ts',
            startTime: 0,
            endTime: 7200,
            assertionResults: [
              { fullName: 'alpha > slow op', status: 'passed', duration: 7100 },
            ],
          },
        ],
      }),
      'utf8',
    );
    const parsedArgs = parseSlowTestCliArgs([
      `--report=${validPath}`,
      '--label=Node 24 shard 1/2',
      '--threshold-ms=5000',
    ]);
    assert.equal(parsedArgs.thresholdMs, 5000);

    const result = runSlowTestSummaryCli(
      ['--report', validPath, '--label', 'Node 24 shard 1/2', '--threshold-ms', '5000'],
      { GITHUB_STEP_SUMMARY: summaryPath, GITHUB_ACTIONS: 'true' },
    );
    assert.equal(result?.slowTestCount, 1);
    const written = fs.readFileSync(summaryPath, 'utf8');
    assert.match(written, /Slow Test Signal — Node 24 shard 1\/2/);
    assert.match(written, /test\/alpha\.test\.ts/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
