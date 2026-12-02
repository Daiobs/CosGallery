import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  assertWinCoreToolsAvailable,
  DEFAULT_STANDARD_WINDOWS_PATHS,
  discoverAllTestBinaries,
  discoverTestBinary,
  type BinaryDiscoveryResult
} from './helpers/binary-discovery.js';

const tempRoots: string[] = [];

function createTempDir(prefix = 'cosgallery-binary-discovery-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createFakeBinary(dir: string, filename: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, 'synthetic-binary-placeholder');
  return filePath;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('test binary discovery', () => {
  it('contains only standard public 7-Zip Windows paths and zero vendor-specific defaults', () => {
    expect(DEFAULT_STANDARD_WINDOWS_PATHS['7z']).toEqual([
      'C:\\Program Files\\7-Zip\\7z.exe',
      'C:\\Program Files (x86)\\7-Zip\\7z.exe'
    ]);
    expect(DEFAULT_STANDARD_WINDOWS_PATHS.ffmpeg).toEqual([]);
    expect(DEFAULT_STANDARD_WINDOWS_PATHS.ffprobe).toEqual([]);
  });

  it('prefers explicit test-only env vars in deterministic order and ignores LOCAL_INGEST_SEVEN_ZIP_PATH', () => {
    const root = createTempDir();
    const testEnv7z = createFakeBinary(path.join(root, 'test-env'), '7z.exe');
    const genericEnv7z = createFakeBinary(path.join(root, 'generic-env'), '7z.exe');
    const appEnv7z = createFakeBinary(path.join(root, 'app-env'), '7z.exe');
    const pathDir = path.join(root, 'bin');
    createFakeBinary(pathDir, '7z.exe');
    const standard7z = createFakeBinary(path.join(root, 'standard'), '7z.exe');

    const fromTestEnv = discoverTestBinary('7z', {
      platform: 'win32',
      env: {
        COSGALLERY_TEST_SEVEN_ZIP_PATH: testEnv7z,
        SEVEN_ZIP_PATH: genericEnv7z,
        LOCAL_INGEST_SEVEN_ZIP_PATH: appEnv7z,
        PATH: pathDir
      },
      standardPaths: { '7z': [standard7z] }
    });
    expect(fromTestEnv).toEqual({
      tool: '7z',
      path: path.resolve(testEnv7z),
      source: 'env',
      envVar: 'COSGALLERY_TEST_SEVEN_ZIP_PATH'
    });

    const fromGenericEnv = discoverTestBinary('7z', {
      platform: 'win32',
      env: {
        COSGALLERY_TEST_SEVEN_ZIP_PATH: '   ',
        SEVEN_ZIP_PATH: genericEnv7z,
        LOCAL_INGEST_SEVEN_ZIP_PATH: appEnv7z,
        PATH: pathDir
      },
      standardPaths: { '7z': [standard7z] }
    });
    expect(fromGenericEnv).toEqual({
      tool: '7z',
      path: path.resolve(genericEnv7z),
      source: 'env',
      envVar: 'SEVEN_ZIP_PATH'
    });

    const ignoresLocalIngestEnv = discoverTestBinary('7z', {
      platform: 'win32',
      env: {
        LOCAL_INGEST_SEVEN_ZIP_PATH: appEnv7z,
        PATH: ''
      },
      standardPaths: { '7z': [] }
    });
    expect(ignoresLocalIngestEnv.path).toBeNull();
    expect(ignoresLocalIngestEnv.source).toBe('missing');
  });

  it('resolves explicit ffmpeg and ffprobe env vars with COSGALLERY_TEST_* precedence', () => {
    const root = createTempDir();
    const testFfmpeg = createFakeBinary(path.join(root, 'test'), 'ffmpeg.exe');
    const envFfmpeg = createFakeBinary(path.join(root, 'env'), 'ffmpeg.exe');
    const envFfprobe = createFakeBinary(path.join(root, 'env'), 'ffprobe.exe');

    expect(
      discoverTestBinary('ffmpeg', {
        platform: 'win32',
        env: {
          COSGALLERY_TEST_FFMPEG_PATH: testFfmpeg,
          FFMPEG_PATH: envFfmpeg
        }
      })
    ).toEqual({
      tool: 'ffmpeg',
      path: path.resolve(testFfmpeg),
      source: 'env',
      envVar: 'COSGALLERY_TEST_FFMPEG_PATH'
    });

    expect(
      discoverTestBinary('ffprobe', {
        platform: 'win32',
        env: {
          FFPROBE_PATH: envFfprobe
        }
      })
    ).toEqual({
      tool: 'ffprobe',
      path: path.resolve(envFfprobe),
      source: 'env',
      envVar: 'FFPROBE_PATH'
    });
  });

  it('fails explicit invalid env vars without silent fallback to secondary env, PATH, or standard paths', () => {
    const root = createTempDir();
    const validSecondary = createFakeBinary(path.join(root, 'secondary'), '7z.exe');
    const pathDir = path.join(root, 'path-bin');
    createFakeBinary(pathDir, '7z.exe');
    const standard7z = createFakeBinary(path.join(root, 'standard'), '7z.exe');
    const missingPath = path.join(root, 'does-not-exist', '7z.exe');

    const nonexistentResult = discoverTestBinary('7z', {
      platform: 'win32',
      env: {
        COSGALLERY_TEST_SEVEN_ZIP_PATH: missingPath,
        SEVEN_ZIP_PATH: validSecondary,
        PATH: pathDir
      },
      standardPaths: { '7z': [standard7z] }
    });
    expect(nonexistentResult.path).toBeNull();
    expect(nonexistentResult.source).toBe('missing');
    expect(nonexistentResult.envVar).toBe('COSGALLERY_TEST_SEVEN_ZIP_PATH');
    expect(nonexistentResult.reason).toMatch(/COSGALLERY_TEST_SEVEN_ZIP_PATH/i);
    expect(nonexistentResult.reason).toMatch(/refusing silent fallback/i);

    // Passing a directory rather than a regular file must also fail without fallback.
    const directoryResult = discoverTestBinary('ffmpeg', {
      platform: 'win32',
      env: {
        FFMPEG_PATH: pathDir,
        PATH: pathDir
      }
    });
    expect(directoryResult.path).toBeNull();
    expect(directoryResult.source).toBe('missing');
    expect(directoryResult.envVar).toBe('FFMPEG_PATH');
    expect(directoryResult.reason).toMatch(/not a regular file/i);
  });

  it('discovers tools from controlled PATH entries (including quoted Windows entries and case-insensitive Path)', () => {
    const root = createTempDir();
    const emptyDir = path.join(root, 'empty');
    const decoyDir = path.join(root, 'decoy');
    // Directory named ffmpeg.exe must not be treated as a valid executable file.
    fs.mkdirSync(path.join(decoyDir, 'ffmpeg.exe'), { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    const binDir = path.join(root, 'tool dir with spaces');
    const sevenZip = createFakeBinary(binDir, '7z.exe');
    const ffmpeg = createFakeBinary(binDir, 'ffmpeg.exe');
    const ffprobe = createFakeBinary(binDir, 'ffprobe.exe');

    const discovered = discoverAllTestBinaries({
      platform: 'win32',
      env: {
        Path: `${emptyDir};${decoyDir};"${binDir}"`
      },
      standardPaths: { '7z': [] }
    });

    expect(discovered.sevenZip).toEqual({
      tool: '7z',
      path: path.resolve(sevenZip),
      source: 'path'
    });
    expect(discovered.ffmpeg).toEqual({
      tool: 'ffmpeg',
      path: path.resolve(ffmpeg),
      source: 'path'
    });
    expect(discovered.ffprobe).toEqual({
      tool: 'ffprobe',
      path: path.resolve(ffprobe),
      source: 'path'
    });
  });

  it('discovers extensionless tools on POSIX PATH and ignores .exe-only entries', () => {
    const root = createTempDir();
    const exeOnlyDir = path.join(root, 'exe-only');
    createFakeBinary(exeOnlyDir, '7z.exe');
    const posixBinDir = path.join(root, 'posix-bin');
    const posix7z = createFakeBinary(posixBinDir, '7z');

    // On Windows hosts, absolute temp paths contain a drive colon (`C:`) that collides with POSIX `:` splitting.
    const relExeOnly = path.relative(process.cwd(), exeOnlyDir);
    const relPosixBin = path.relative(process.cwd(), posixBinDir);
    if (relExeOnly.includes(':') || relPosixBin.includes(':')) {
      return;
    }

    const found = discoverTestBinary('7z', {
      platform: 'linux',
      env: {
        PATH: `${relExeOnly}:${relPosixBin}`
      },
      standardPaths: { '7z': [] }
    });
    expect(found).toEqual({
      tool: '7z',
      path: path.resolve(posix7z),
      source: 'path'
    });

    const wrongCase = discoverTestBinary('7z', {
      platform: 'linux',
      env: {
        Path: relPosixBin
      },
      standardPaths: { '7z': [] }
    });
    expect(wrongCase.path).toBeNull();
    expect(wrongCase.source).toBe('missing');
  });

  it('falls back to standard Windows install locations only for 7z on win32', () => {
    const root = createTempDir();
    const missingFirst = path.join(root, 'Program Files', '7-Zip', '7z.exe');
    const secondStandard = createFakeBinary(path.join(root, 'Program Files (x86)', '7-Zip'), '7z.exe');

    const winResult = discoverTestBinary('7z', {
      platform: 'win32',
      env: { PATH: '' },
      standardPaths: { '7z': [missingFirst, secondStandard] }
    });
    expect(winResult).toEqual({
      tool: '7z',
      path: path.resolve(secondStandard),
      source: 'standard'
    });

    const linuxResult = discoverTestBinary('7z', {
      platform: 'linux',
      env: { PATH: '' },
      standardPaths: { '7z': [secondStandard] }
    });
    expect(linuxResult.path).toBeNull();
    expect(linuxResult.source).toBe('missing');
  });

  it('enforces strict fail-closed gate when COSGALLERY_REQUIRE_WIN_CORE_TOOLS=1 on win32', () => {
    const missing7z: BinaryDiscoveryResult = {
      tool: '7z',
      path: null,
      source: 'missing',
      reason: '7z executable not found'
    };
    const found7z: BinaryDiscoveryResult = {
      tool: '7z',
      path: 'C:\\Program Files\\7-Zip\\7z.exe',
      source: 'standard'
    };
    const missingFfmpeg: BinaryDiscoveryResult = {
      tool: 'ffmpeg',
      path: null,
      source: 'missing',
      reason: 'ffmpeg executable not found'
    };
    const missingFfprobe: BinaryDiscoveryResult = {
      tool: 'ffprobe',
      path: null,
      source: 'missing',
      reason: 'ffprobe executable not found'
    };

    // Strict mode on Windows fails closed when 7z is missing.
    expect(() =>
      assertWinCoreToolsAvailable(
        { sevenZip: missing7z, ffmpeg: missingFfmpeg, ffprobe: missingFfprobe },
        { platform: 'win32', env: { COSGALLERY_REQUIRE_WIN_CORE_TOOLS: '1' } }
      )
    ).toThrow(/core Windows test tool 7z is missing.*COSGALLERY_TEST_SEVEN_ZIP_PATH.*C:\\Program Files\\7-Zip\\7z\.exe/i);

    // Non-strict mode on Windows allows graceful skip.
    expect(
      assertWinCoreToolsAvailable(
        { sevenZip: missing7z, ffmpeg: missingFfmpeg, ffprobe: missingFfprobe },
        { platform: 'win32', env: {} }
      )
    ).toEqual({ strictCore: false, strictMedia: false, warnings: [] });

    // Non-Windows platform does not fail the Windows-only gate.
    expect(
      assertWinCoreToolsAvailable(
        { sevenZip: missing7z, ffmpeg: missingFfmpeg, ffprobe: missingFfprobe },
        { platform: 'linux', env: { COSGALLERY_REQUIRE_WIN_CORE_TOOLS: '1' } }
      )
    ).toEqual({ strictCore: true, strictMedia: false, warnings: [] });

    // Strict core mode with 7z present but ffmpeg/ffprobe missing reports explicit skipped video cases.
    const mediaWarningGate = assertWinCoreToolsAvailable(
      { sevenZip: found7z, ffmpeg: missingFfmpeg, ffprobe: missingFfprobe },
      {
        platform: 'win32',
        env: { COSGALLERY_REQUIRE_WIN_CORE_TOOLS: '1' },
        skippedVideoTestNames: ['mixed work video test', 'video-only work test']
      }
    );
    expect(mediaWarningGate.strictCore).toBe(true);
    expect(mediaWarningGate.strictMedia).toBe(false);
    expect(mediaWarningGate.warnings).toHaveLength(1);
    expect(mediaWarningGate.warnings[0]).toContain('mixed work video test');
    expect(mediaWarningGate.warnings[0]).toContain('video-only work test');

    // Strict media mode fails closed when ffmpeg or ffprobe is missing.
    expect(() =>
      assertWinCoreToolsAvailable(
        { sevenZip: found7z, ffmpeg: missingFfmpeg, ffprobe: missingFfprobe },
        {
          platform: 'win32',
          env: {
            COSGALLERY_REQUIRE_WIN_CORE_TOOLS: '1',
            COSGALLERY_REQUIRE_WIN_CORE_MEDIA_TOOLS: '1'
          }
        }
      )
    ).toThrow(/core Windows media test tools are missing/i);
  });
});
