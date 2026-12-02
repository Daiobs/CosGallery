import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PrivateFsAclError,
  hardenPrivateDirectory,
  hardenPrivateFile,
  parseWindowsUserSidFromWhoamiCsv,
  resetWindowsUserSidCacheForTest,
  resolveCurrentWindowsUserSid
} from '../src/utils/private-fs-acl.js';
import { LocalIngestPasswordStore } from '../src/services/local-ingest-password-store.js';

const tempRoots: string[] = [];

function makeTempRoot(prefix = 'cosgallery-private-acl-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

interface InspectedWindowsAcl {
  ownerSid: string;
  areAccessRulesProtected: boolean;
  rules: Array<{
    identitySid: string;
    rights: string;
    type: string;
    isInherited: boolean;
  }>;
}

function inspectWindowsAcl(targetPath: string, kind: 'dir' | 'file'): InspectedWindowsAcl {
  const targetBase64 = Buffer.from(path.resolve(targetPath), 'utf8').toString('base64');
  const getAclExpr = kind === 'dir'
    ? '[System.IO.Directory]::GetAccessControl($target)'
    : '[System.IO.File]::GetAccessControl($target)';
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    `$target=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetBase64}'))`,
    `$acl=${getAclExpr}`,
    '$ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    '$rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{ identitySid=$_.IdentityReference.Value; rights=$_.FileSystemRights.ToString(); type=$_.AccessControlType.ToString(); isInherited=[bool]$_.IsInherited } })',
    '[pscustomobject]@{ ownerSid=$ownerSid; areAccessRulesProtected=[bool]$acl.AreAccessRulesProtected; rules=$rules } | ConvertTo-Json -Depth 4 -Compress'
  ].join('; ');

  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`Failed to inspect Windows ACL: ${result.stderr || result.error?.message}`);
  }
  const parsed = JSON.parse(result.stdout.trim()) as InspectedWindowsAcl & { rules: InspectedWindowsAcl['rules'] | InspectedWindowsAcl['rules'][number] };
  return {
    ownerSid: parsed.ownerSid,
    areAccessRulesProtected: parsed.areAccessRulesProtected,
    rules: Array.isArray(parsed.rules) ? parsed.rules : parsed.rules ? [parsed.rules] : []
  };
}

function grantEveryoneReadOnWindows(targetPath: string, kind: 'dir' | 'file'): void {
  const targetBase64 = Buffer.from(path.resolve(targetPath), 'utf8').toString('base64');
  const getAclExpr = kind === 'dir'
    ? '[System.IO.Directory]::GetAccessControl($target)'
    : '[System.IO.File]::GetAccessControl($target)';
  const setAclExpr = kind === 'dir'
    ? '[System.IO.Directory]::SetAccessControl($target,$acl)'
    : '[System.IO.File]::SetAccessControl($target,$acl)';
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    `$target=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetBase64}'))`,
    `$acl=${getAclExpr}`,
    "$everyone=New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')",
    "$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($everyone,[System.Security.AccessControl.FileSystemRights]::Read,[System.Security.AccessControl.AccessControlType]::Allow)",
    '$acl.AddAccessRule($rule)',
    setAclExpr
  ].join('; ');

  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`Failed to add test Everyone ACE: ${result.stderr || result.error?.message}`);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  resetWindowsUserSidCacheForTest();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('Windows SID CSV parsing & resolution', () => {
  it('parses classic S-1-5 and Entra ID S-1-12 user SIDs including CSV-quoted usernames', () => {
    expect(
      parseWindowsUserSidFromWhoamiCsv('"WORKSTATION\\synthetic-user","S-1-5-21-123456789-234567890-345678901-1001"\r\n')
    ).toBe('S-1-5-21-123456789-234567890-345678901-1001');

    expect(
      parseWindowsUserSidFromWhoamiCsv('"AzureAD\\Last, ""Nick"" First","S-1-12-1-100000000-200000000-300000000-400000000"\r\n')
    ).toBe('S-1-12-1-100000000-200000000-300000000-400000000');
  });

  it('rejects malformed, Everyone, or injection-shaped SIDs and failing whoami results', () => {
    for (const invalid of [
      '',
      '"only-one-column"',
      '"HOST\\user","S-1-1-0"',
      '"HOST\\user","S-1-5-21-1\'; Start-Process calc #"',
      '"HOST\\user","not-a-sid"'
    ]) {
      expect(parseWindowsUserSidFromWhoamiCsv(invalid), invalid).toBeNull();
    }

    expect(() =>
      resolveCurrentWindowsUserSid({
        runWhoami: () => ({ status: 1, stdout: '' })
      })
    ).toThrow(PrivateFsAclError);

    expect(() =>
      resolveCurrentWindowsUserSid({
        runWhoami: () => ({ status: 0, stdout: '"HOST\\user","S-1-1-0"' })
      })
    ).toThrow(PrivateFsAclError);

    const parsed = resolveCurrentWindowsUserSid({
      runWhoami: () => ({ status: 0, stdout: '"AzureAD\\Synthetic","S-1-12-1-10-20-30-40"\r\n' })
    });
    expect(parsed).toBe('S-1-12-1-10-20-30-40');
  });
});

describe('private directory and file ACL hardening', () => {
  it('fails closed on symlinks/junctions, missing targets, and mismatched file types', () => {
    const root = makeTempRoot();
    const realDir = path.join(root, 'real-dir');
    const realFile = path.join(realDir, 'secret.key');
    fs.mkdirSync(realDir);
    fs.writeFileSync(realFile, 'synthetic-32-byte-key-0123456789');

    const linkedDir = path.join(root, 'linked-dir');
    fs.symlinkSync(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => hardenPrivateDirectory(linkedDir)).toThrow(PrivateFsAclError);
    expect(() => hardenPrivateDirectory(realFile)).toThrow(PrivateFsAclError);
    expect(() => hardenPrivateDirectory(path.join(root, 'missing-dir'))).toThrow(PrivateFsAclError);

    expect(() => hardenPrivateFile(realDir)).toThrow(PrivateFsAclError);
    expect(() => hardenPrivateFile(path.join(linkedDir, 'secret.key'))).toThrow(PrivateFsAclError);
    expect(() => hardenPrivateFile(path.join(root, 'missing.key'))).toThrow(PrivateFsAclError);
  });

  it('hardens DATA_ROOT/private and local-ingest-archive-password.key on save and leaves decrypt fast', () => {
    const root = makeTempRoot();
    const privateRoot = path.join(root, "private 测试'dir with spaces");
    const keyFile = path.join(privateRoot, 'local-ingest-archive-password.key');
    const store = new LocalIngestPasswordStore(privateRoot);

    // ensurePrivatePermissions is a no-op before private dir exists
    store.ensurePrivatePermissions();
    expect(fs.existsSync(privateRoot)).toBe(false);

    // Pre-create private dir with permissive ACE on Windows to verify full DACL replacement
    fs.mkdirSync(privateRoot, { recursive: true });
    if (process.platform === 'win32') {
      grantEveryoneReadOnWindows(privateRoot, 'dir');
      const beforeAcl = inspectWindowsAcl(privateRoot, 'dir');
      expect(beforeAcl.rules.some((rule) => rule.identitySid === 'S-1-1-0')).toBe(true);
    }

    const ciphertext = store.encrypt('synthetic-archive-password');
    expect(store.decrypt(ciphertext)).toBe('synthetic-archive-password');

    if (process.platform === 'win32') {
      const currentSid = resolveCurrentWindowsUserSid();
      const forbiddenSids = new Set(['S-1-1-0', 'S-1-5-32-545', 'S-1-5-11']);

      const dirAcl = inspectWindowsAcl(privateRoot, 'dir');
      expect(dirAcl.areAccessRulesProtected).toBe(true);
      expect(dirAcl.ownerSid).toBe(currentSid);
      expect(dirAcl.rules).toHaveLength(1);
      expect(dirAcl.rules[0]).toEqual({
        identitySid: currentSid,
        rights: 'FullControl',
        type: 'Allow',
        isInherited: false
      });
      expect(dirAcl.rules.some((rule) => forbiddenSids.has(rule.identitySid))).toBe(false);

      const fileAcl = inspectWindowsAcl(keyFile, 'file');
      expect(fileAcl.areAccessRulesProtected).toBe(true);
      expect(fileAcl.ownerSid).toBe(currentSid);
      expect(fileAcl.rules).toHaveLength(1);
      expect(fileAcl.rules[0]).toEqual({
        identitySid: currentSid,
        rights: 'FullControl',
        type: 'Allow',
        isInherited: false
      });
      expect(fileAcl.rules.some((rule) => forbiddenSids.has(rule.identitySid))).toBe(false);

      // Simulate external drift (stray Everyone ACE on key file): decrypt does NOT touch ACLs,
      // while explicit ensurePrivatePermissions() re-hardens cleanly!
      grantEveryoneReadOnWindows(keyFile, 'file');
      expect(inspectWindowsAcl(keyFile, 'file').rules.some((rule) => rule.identitySid === 'S-1-1-0')).toBe(true);
      expect(store.decrypt(ciphertext)).toBe('synthetic-archive-password');
      expect(inspectWindowsAcl(keyFile, 'file').rules.some((rule) => rule.identitySid === 'S-1-1-0')).toBe(true);

      store.ensurePrivatePermissions();
      const rehardenedAcl = inspectWindowsAcl(keyFile, 'file');
      expect(rehardenedAcl.areAccessRulesProtected).toBe(true);
      expect(rehardenedAcl.rules).toEqual([
        {
          identitySid: currentSid,
          rights: 'FullControl',
          type: 'Allow',
          isInherited: false
        }
      ]);
    } else {
      expect(fs.statSync(privateRoot).mode & 0o777).toBe(0o700);
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    }
  });
});
