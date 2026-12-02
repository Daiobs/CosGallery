import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  ProcessTimeoutError,
  runProcessWithTimeout,
  type ProcessRunResult,
  type RunProcessOptions
} from '../utils/run-process.js';

export const RECYCLE_BIN_TIMEOUT_MS = 60_000;
export const RECYCLE_BIN_MAX_STDOUT_BYTES = 64 * 1024;
export const RECYCLE_BIN_MAX_STDERR_BYTES = 256 * 1024;

export const RECYCLE_BIN_SAFE_ENV_KEYS = [
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PATH',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PSModulePath'
] as const;

const SAFE_ENV_KEY_LOOKUP = new Map<string, string>(
  RECYCLE_BIN_SAFE_ENV_KEYS.map((key) => [key.toLowerCase(), key])
);

/**
 * Non-interactive Windows Recycle Bin transfer using Win32 SHFileOperationW
 * with FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI so
 * headless service sessions can never block on Explorer/VisualBasic UI dialogs.
 */
const RECYCLE_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$target = [Environment]::GetEnvironmentVariable('FOLDERGRAM_RECYCLE_TARGET', 'Process')
if ([string]::IsNullOrWhiteSpace($target)) { throw 'Recycle target is missing' }
if (-not ([System.IO.File]::Exists($target) -or [System.IO.Directory]::Exists($target))) {
  throw 'Recycle target does not exist'
}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class CosGalleryRecycleBin {
  private const uint FO_DELETE = 0x0003;
  private const ushort FOF_SILENT = 0x0004;
  private const ushort FOF_NOCONFIRMATION = 0x0010;
  private const ushort FOF_ALLOWUNDO = 0x0040;
  private const ushort FOF_NOERRORUI = 0x0400;
  private const ushort FLAGS = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct SHFILEOPSTRUCT64 {
    public IntPtr hwnd;
    public uint wFunc;
    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 1)]
  private struct SHFILEOPSTRUCT32 {
    public IntPtr hwnd;
    public uint wFunc;
    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "SHFileOperationW")]
  private static extern int SHFileOperation64(ref SHFILEOPSTRUCT64 lpFileOp);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "SHFileOperationW")]
  private static extern int SHFileOperation32(ref SHFILEOPSTRUCT32 lpFileOp);

  public static int Recycle(string path) {
    string doubleNullPath = path + "\\0\\0";
    if (IntPtr.Size == 8) {
      var op = new SHFILEOPSTRUCT64 { wFunc = FO_DELETE, pFrom = doubleNullPath, fFlags = FLAGS };
      int code = SHFileOperation64(ref op);
      if (code == 0 && op.fAnyOperationsAborted) return -1;
      return code;
    } else {
      var op = new SHFILEOPSTRUCT32 { wFunc = FO_DELETE, pFrom = doubleNullPath, fFlags = FLAGS };
      int code = SHFileOperation32(ref op);
      if (code == 0 && op.fAnyOperationsAborted) return -1;
      return code;
    }
  }
}
"@
$code = [CosGalleryRecycleBin]::Recycle($target)
if ($code -ne 0) {
  throw "Recycle operation failed with Shell error code $code"
}
`;

export function buildSafeRecycleEnv(
  targetPath: string,
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const canonicalKey = SAFE_ENV_KEY_LOOKUP.get(key.toLowerCase());
    if (canonicalKey && safeEnv[canonicalKey] === undefined) {
      safeEnv[canonicalKey] = value;
    }
  }
  safeEnv.FOLDERGRAM_RECYCLE_TARGET = targetPath;
  return safeEnv;
}

function exists(targetPath: string): Promise<boolean> {
  return fs.access(targetPath).then(() => true, () => false);
}

export interface RecycleBinAdapterOptions {
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  command?: string;
  argsBuilder?: (targetPath: string) => string[];
  envSource?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  processRunner?: (
    command: string,
    args: string[],
    timeoutMs: number,
    options: RunProcessOptions
  ) => Promise<ProcessRunResult>;
}

function defaultRecycleArgs(): string[] {
  const encoded = Buffer.from(RECYCLE_SCRIPT, 'utf16le').toString('base64');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
}

export type RecycleBinResult = {
  targetPath: string;
  recycled: boolean;
};

export class RecycleBinAdapter {
  private readonly timeoutMs: number;
  private readonly maxStdoutBytes: number;
  private readonly maxStderrBytes: number;
  private readonly command: string;
  private readonly argsBuilder: (targetPath: string) => string[];
  private readonly envSource: NodeJS.ProcessEnv | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly processRunner: (
    command: string,
    args: string[],
    timeoutMs: number,
    options: RunProcessOptions
  ) => Promise<ProcessRunResult>;

  constructor(options: RecycleBinAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? RECYCLE_BIN_TIMEOUT_MS;
    this.maxStdoutBytes = options.maxStdoutBytes ?? RECYCLE_BIN_MAX_STDOUT_BYTES;
    this.maxStderrBytes = options.maxStderrBytes ?? RECYCLE_BIN_MAX_STDERR_BYTES;
    this.command = options.command ?? 'powershell.exe';
    this.argsBuilder = options.argsBuilder ?? defaultRecycleArgs;
    this.envSource = options.envSource;
    this.platform = options.platform ?? process.platform;
    this.processRunner = options.processRunner ?? runProcessWithTimeout;
  }

  private async runRecycleCommand(targetPath: string): Promise<void> {
    if (targetPath.includes('\0')) {
      throw new Error('Recycle target path contains invalid NUL byte');
    }
    const env = buildSafeRecycleEnv(targetPath, this.envSource ?? process.env);
    let result: ProcessRunResult;
    try {
      result = await this.processRunner(
        this.command,
        this.argsBuilder(targetPath),
        this.timeoutMs,
        {
          windowsHide: true,
          shell: false,
          env,
          maxStdoutBytes: this.maxStdoutBytes,
          maxStderrBytes: this.maxStderrBytes,
          overflowBehavior: 'truncate'
        }
      );
    } catch (error) {
      if (error instanceof ProcessTimeoutError) {
        throw new Error(`Recycle operation timed out after ${this.timeoutMs}ms and was terminated`);
      }
      throw error;
    }

    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || `Recycle operation exited with code ${result.code ?? 'unknown'}`);
    }
  }

  async recycle(targetPath: string): Promise<RecycleBinResult> {
    const absolutePath = path.resolve(targetPath);
    if (!(await exists(absolutePath))) {
      throw new Error('Recycle target does not exist');
    }
    if (this.platform !== 'win32') {
      throw new Error('Windows Recycle Bin is unavailable on this platform');
    }
    await this.runRecycleCommand(absolutePath);
    if (await exists(absolutePath)) {
      throw new Error('Recycle operation returned without removing the original path');
    }
    return { targetPath: absolutePath, recycled: true };
  }

  async smokeTest(processingRoot: string): Promise<RecycleBinResult> {
    await fs.mkdir(processingRoot, { recursive: true });
    const sentinel = path.join(processingRoot, `recycle-bin-smoke-test-${randomUUID()}.txt`);
    await fs.writeFile(sentinel, 'Foldergram recycle-bin smoke test\n', { flag: 'wx' });
    return this.recycle(sentinel);
  }
}

export const recycleBinAdapter = new RecycleBinAdapter();
