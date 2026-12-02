import fs from 'node:fs';
import path from 'node:path';

export type BinaryToolName = '7z' | 'ffmpeg' | 'ffprobe';

export type BinaryDiscoverySource = 'env' | 'path' | 'standard' | 'missing';

export interface BinaryDiscoveryResult {
  tool: BinaryToolName;
  path: string | null;
  source: BinaryDiscoverySource;
  envVar?: string;
  reason?: string;
}

export interface BinaryDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  standardPaths?: Partial<Record<BinaryToolName, readonly string[]>>;
}

export interface DiscoveredTestBinaries {
  sevenZip: BinaryDiscoveryResult;
  ffmpeg: BinaryDiscoveryResult;
  ffprobe: BinaryDiscoveryResult;
}

export interface WinCoreToolGateOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  skippedVideoTestNames?: readonly string[];
}

export interface WinCoreToolGateResult {
  strictCore: boolean;
  strictMedia: boolean;
  warnings: string[];
}

export const TEST_BINARY_ENV_VARS: Readonly<Record<BinaryToolName, readonly string[]>> = {
  '7z': ['COSGALLERY_TEST_SEVEN_ZIP_PATH', 'SEVEN_ZIP_PATH'],
  ffmpeg: ['COSGALLERY_TEST_FFMPEG_PATH', 'FFMPEG_PATH'],
  ffprobe: ['COSGALLERY_TEST_FFPROBE_PATH', 'FFPROBE_PATH']
};

export const DEFAULT_STANDARD_WINDOWS_PATHS: Readonly<Record<BinaryToolName, readonly string[]>> = {
  '7z': [
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe'
  ],
  ffmpeg: [],
  ffprobe: []
};

function candidateNamesForTool(tool: BinaryToolName, platform: NodeJS.Platform): readonly string[] {
  if (platform === 'win32') {
    return [`${tool}.exe`, tool];
  }
  return [tool];
}

function getEnvValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, key)) {
    return env[key];
  }
  if (platform === 'win32') {
    const lower = key.toLowerCase();
    const matchedKey = Object.keys(env).find((entry) => entry.toLowerCase() === lower);
    if (matchedKey !== undefined) {
      return env[matchedKey];
    }
  }
  return undefined;
}

function validateFilePath(candidatePath: string): { valid: true; resolved: string } | { valid: false; reason: string } {
  if (candidatePath.includes('\0')) {
    return { valid: false, reason: 'path contains NUL byte' };
  }
  const resolved = path.resolve(candidatePath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return { valid: false, reason: `path is not a regular file: ${resolved}` };
    }
    return { valid: true, resolved };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return {
      valid: false,
      reason: code ? `file unavailable (${code}): ${resolved}` : `file unavailable: ${resolved}`
    };
  }
}

function resolveFromPath(
  tool: BinaryToolName,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string | null {
  const pathValue = getEnvValue(env, 'PATH', platform);
  if (!pathValue) {
    return null;
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const candidates = candidateNamesForTool(tool, platform);

  for (const rawEntry of pathValue.split(delimiter)) {
    const trimmed = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!trimmed) {
      continue;
    }
    for (const candidateName of candidates) {
      // Use the host path module because validateFilePath probes the local filesystem via path.resolve/fs.statSync.
      const candidatePath = path.join(trimmed, candidateName);
      const check = validateFilePath(candidatePath);
      if (check.valid) {
        return check.resolved;
      }
    }
  }

  return null;
}

export function discoverTestBinary(
  tool: BinaryToolName,
  options: BinaryDiscoveryOptions = {}
): BinaryDiscoveryResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const envVars = TEST_BINARY_ENV_VARS[tool];

  // 1. Explicit test-only environment variables (never read LOCAL_INGEST_SEVEN_ZIP_PATH).
  //    If an explicit variable is set to an invalid path, fail immediately without fallback.
  for (const envVar of envVars) {
    const rawValue = getEnvValue(env, envVar, platform);
    if (rawValue === undefined) {
      continue;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const check = validateFilePath(trimmed);
    if (check.valid) {
      return {
        tool,
        path: check.resolved,
        source: 'env',
        envVar
      };
    }
    return {
      tool,
      path: null,
      source: 'missing',
      envVar,
      reason: `explicit env ${envVar} is invalid (${check.reason}); refusing silent fallback`
    };
  }

  // 2. Controlled PATH lookup.
  const fromPath = resolveFromPath(tool, env, platform);
  if (fromPath !== null) {
    return {
      tool,
      path: fromPath,
      source: 'path'
    };
  }

  // 3. Standard public Windows install locations (only for 7z on win32).
  if (platform === 'win32') {
    const standardCandidates = options.standardPaths?.[tool] ?? DEFAULT_STANDARD_WINDOWS_PATHS[tool];
    for (const standardCandidate of standardCandidates) {
      const check = validateFilePath(standardCandidate);
      if (check.valid) {
        return {
          tool,
          path: check.resolved,
          source: 'standard'
        };
      }
    }
  }

  const searched = [
    ...envVars,
    'PATH',
    ...(platform === 'win32' && (options.standardPaths?.[tool] ?? DEFAULT_STANDARD_WINDOWS_PATHS[tool]).length > 0
      ? [`standard Windows locations (${(options.standardPaths?.[tool] ?? DEFAULT_STANDARD_WINDOWS_PATHS[tool]).join(', ')})`]
      : [])
  ];

  return {
    tool,
    path: null,
    source: 'missing',
    reason: `${tool} executable not found via ${searched.join(', ')}`
  };
}

export function discoverAllTestBinaries(options: BinaryDiscoveryOptions = {}): DiscoveredTestBinaries {
  return {
    sevenZip: discoverTestBinary('7z', options),
    ffmpeg: discoverTestBinary('ffmpeg', options),
    ffprobe: discoverTestBinary('ffprobe', options)
  };
}

export function assertWinCoreToolsAvailable(
  discovered: DiscoveredTestBinaries,
  options: WinCoreToolGateOptions = {}
): WinCoreToolGateResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const strictCore = getEnvValue(env, 'COSGALLERY_REQUIRE_WIN_CORE_TOOLS', platform) === '1';
  const strictMedia = getEnvValue(env, 'COSGALLERY_REQUIRE_WIN_CORE_MEDIA_TOOLS', platform) === '1';
  const warnings: string[] = [];

  if (platform !== 'win32') {
    return { strictCore, strictMedia, warnings };
  }

  if (strictCore && !discovered.sevenZip.path) {
    const detail = discovered.sevenZip.reason ? ` (${discovered.sevenZip.reason})` : '';
    throw new Error(
      `core Windows test tool 7z is missing${detail}; set COSGALLERY_TEST_SEVEN_ZIP_PATH or install 7-Zip at standard PATH / C:\\Program Files\\7-Zip\\7z.exe`
    );
  }

  const missingMedia: BinaryDiscoveryResult[] = [];
  if (!discovered.ffmpeg.path) {
    missingMedia.push(discovered.ffmpeg);
  }
  if (!discovered.ffprobe.path) {
    missingMedia.push(discovered.ffprobe);
  }

  if (missingMedia.length > 0) {
    const detail = missingMedia
      .map((entry) => `${entry.tool}: ${entry.reason ?? 'not found'}`)
      .join('; ');

    if (strictMedia) {
      throw new Error(
        `core Windows media test tools are missing (${detail}); set COSGALLERY_TEST_FFMPEG_PATH and COSGALLERY_TEST_FFPROBE_PATH or add ffmpeg/ffprobe to PATH`
      );
    }

    if (strictCore) {
      const skippedNames = options.skippedVideoTestNames?.length
        ? ` Skipped video cases: ${options.skippedVideoTestNames.join(' | ')}.`
        : '';
      warnings.push(
        `Optional Windows video test tools unavailable (${detail}).${skippedNames} Set COSGALLERY_TEST_FFMPEG_PATH / COSGALLERY_TEST_FFPROBE_PATH (or PATH) to run video ingest cases, or set COSGALLERY_REQUIRE_WIN_CORE_MEDIA_TOOLS=1 to require them.`
      );
    }
  }

  return { strictCore, strictMedia, warnings };
}
