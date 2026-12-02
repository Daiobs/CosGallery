import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ACL_COMMAND_TIMEOUT_MS = 30_000;
const ACL_COMMAND_MAX_BUFFER_BYTES = 1024 * 1024;
const WINDOWS_USER_SID_PATTERN = /^S-1-(?:5|12)-[0-9-]+$/;

let cachedWindowsUserSid: string | null = null;

export class PrivateFsAclError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'PrivateFsAclError';
  }
}

export interface WhoamiCommandResult {
  stdout?: string | null;
  status: number | null;
  error?: Error;
}

export interface ResolveWindowsUserSidOptions {
  bypassCache?: boolean;
  runWhoami?: () => WhoamiCommandResult;
}

function parseCsvFields(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }

  fields.push(current);
  return fields;
}

export function parseWindowsUserSidFromWhoamiCsv(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const fields = parseCsvFields(firstLine);
  if (fields.length < 2) return null;

  const candidate = fields[1]!.trim();
  return WINDOWS_USER_SID_PATTERN.test(candidate) ? candidate : null;
}

export function resetWindowsUserSidCacheForTest(): void {
  cachedWindowsUserSid = null;
}

export function resolveCurrentWindowsUserSid(options: ResolveWindowsUserSidOptions = {}): string {
  const useCache = !options.bypassCache && !options.runWhoami;
  if (useCache && cachedWindowsUserSid) {
    return cachedWindowsUserSid;
  }

  const result: WhoamiCommandResult = options.runWhoami
    ? options.runWhoami()
    : spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: ACL_COMMAND_TIMEOUT_MS,
        maxBuffer: ACL_COMMAND_MAX_BUFFER_BYTES,
        stdio: ['ignore', 'pipe', 'pipe']
      });

  if (result.error || result.status !== 0) {
    throw new PrivateFsAclError('Unable to resolve current Windows user SID.', result.error);
  }

  const sid = parseWindowsUserSidFromWhoamiCsv(result.stdout ?? '');
  if (!sid) {
    throw new PrivateFsAclError('Unable to parse current Windows user SID.');
  }

  if (useCache) {
    cachedWindowsUserSid = sid;
  }
  return sid;
}

function runWindowsAclScript(script: string, failureMessage: string): void {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')
    ],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: ACL_COMMAND_TIMEOUT_MS,
      maxBuffer: ACL_COMMAND_MAX_BUFFER_BYTES,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  if (result.error || result.status !== 0) {
    throw new PrivateFsAclError(failureMessage, result.error ?? result.stderr);
  }
}

function assertSafeTargetPath(targetPath: string): string {
  if (!targetPath || targetPath.includes('\0')) {
    throw new PrivateFsAclError('Target private path is invalid.');
  }
  return path.resolve(targetPath);
}

export function hardenPrivateDirectory(dirPath: string): void {
  const resolved = assertSafeTargetPath(dirPath);

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw new PrivateFsAclError('Target private directory is unavailable.', error);
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PrivateFsAclError('Target private directory must be a real directory.');
  }

  if (process.platform === 'win32') {
    const sid = resolveCurrentWindowsUserSid();
    const targetBase64 = Buffer.from(resolved, 'utf8').toString('base64');
    // Replace rather than append ACLs so inherited or stray explicit grants
    // (such as Users or Everyone) do not survive on the private directory.
    const script = [
      "$ProgressPreference='SilentlyContinue'",
      "$ErrorActionPreference='Stop'",
      `$target=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetBase64}'))`,
      '$item=New-Object System.IO.DirectoryInfo($target)',
      "if (-not $item.Exists -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Target is not a real directory.' }",
      `$sid=New-Object System.Security.Principal.SecurityIdentifier('${sid}')`,
      '$acl=New-Object System.Security.AccessControl.DirectorySecurity',
      '$acl.SetAccessRuleProtection($true,$false)',
      '$acl.SetOwner($sid)',
      "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit',[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)",
      '$acl.AddAccessRule($rule)',
      '[System.IO.Directory]::SetAccessControl($target,$acl)'
    ].join('; ');
    runWindowsAclScript(script, 'Unable to apply owner-only Windows ACL on private directory.');
    return;
  }

  try {
    fs.chmodSync(resolved, 0o700);
  } catch (error) {
    throw new PrivateFsAclError('Unable to apply restrictive permissions on private directory.', error);
  }
}

export function hardenPrivateFile(filePath: string): void {
  const resolved = assertSafeTargetPath(filePath);

  let parentStat: fs.Stats;
  let stat: fs.Stats;
  try {
    parentStat = fs.lstatSync(path.dirname(resolved));
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw new PrivateFsAclError('Target private file is unavailable.', error);
  }

  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new PrivateFsAclError('Target private file parent must be a real directory.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PrivateFsAclError('Target private file must be a real regular file.');
  }

  if (process.platform === 'win32') {
    const sid = resolveCurrentWindowsUserSid();
    const targetBase64 = Buffer.from(resolved, 'utf8').toString('base64');
    // Replace rather than append ACLs so inherited or stray explicit grants
    // (such as Users or Everyone) do not survive on the private key file.
    const script = [
      "$ProgressPreference='SilentlyContinue'",
      "$ErrorActionPreference='Stop'",
      `$target=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetBase64}'))`,
      '$item=New-Object System.IO.FileInfo($target)',
      "if (-not $item.Exists -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Target is not a real file.' }",
      `$sid=New-Object System.Security.Principal.SecurityIdentifier('${sid}')`,
      '$acl=New-Object System.Security.AccessControl.FileSecurity',
      '$acl.SetAccessRuleProtection($true,$false)',
      '$acl.SetOwner($sid)',
      '$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,[System.Security.AccessControl.InheritanceFlags]::None,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)',
      '$acl.AddAccessRule($rule)',
      '[System.IO.File]::SetAccessControl($target,$acl)'
    ].join('; ');
    runWindowsAclScript(script, 'Unable to apply owner-only Windows ACL on private file.');
    return;
  }

  try {
    fs.chmodSync(resolved, 0o600);
  } catch (error) {
    throw new PrivateFsAclError('Unable to apply restrictive permissions on private file.', error);
  }
}
