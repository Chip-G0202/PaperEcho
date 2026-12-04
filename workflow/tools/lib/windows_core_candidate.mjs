import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectCoreFiles, sameCorePath } from './active_core.mjs';
import { readBoundedBytes, readBoundedJson } from './atomic_json.mjs';
import { peIdentity } from './windows_pe_identity.mjs';

const fail = code => Object.assign(new Error(code), { code });
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hex = /^[0-9a-f]{64}$/;
const limit = 2 * 1024 ** 3;
const manifestName = 'release-manifest.json';
const shellFiles = ['main.mjs','shell.mjs','preload.cjs','headless.mjs','runtime.mjs'];

export function windowsCandidatePath(value) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/][^\\/]/i.test(value)) throw fail('CORE_PATH_INVALID');
  if (value.slice(3).split(/[\\/]/).filter(Boolean).some(part => /[. ]$|[:\x00-\x1f<>"|?*]|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw fail('CORE_PATH_INVALID');
  }
  return path.win32.normalize(value).replace(/[\\/]+$/, '');
}

// The GUID comes from the pinned NSIS builder's appId/namespace formula.
// Read only those keys. A historical record is evidence only for its own location.
const windowsEvidence = String.raw`
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7 -or $PSVersionTable.PSEdition -ne 'Core') { exit 2 }
$guid = '4007f670-7cf0-5ba4-a600-f22a3e7cbada'
$records = @()
$binary = $null
foreach ($view in @('Registry64','Registry32')) {
  foreach ($hive in @('CurrentUser','LocalMachine')) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
    try {
      $install = $base.OpenSubKey("Software\$guid")
      $uninstall = $base.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid")
      try {
        if ($install -or $uninstall) {
          $location = if ($install) { $install.GetValue('InstallLocation',$null,'DoNotExpandEnvironmentNames') }
          $version = if ($uninstall) { $uninstall.GetValue('DisplayVersion',$null,'DoNotExpandEnvironmentNames') }
          $records += @{ location = $location; version = $version }
        }
      } finally { if ($install) { $install.Dispose() }; if ($uninstall) { $uninstall.Dispose() } }
    } finally { $base.Dispose() }
  }
}
if ($env:PE_CORE_CANDIDATE) {
  if (-not (Test-Path -LiteralPath $env:PE_CORE_CANDIDATE -PathType Container)) { exit 4 }
  $root = Get-Item -LiteralPath $env:PE_CORE_CANDIDATE -Force
  if (-not $root.PSIsContainer -or ([IO.DriveInfo]::new($root.PSDrive.Root)).DriveFormat -ne 'NTFS') { exit 3 }
  for ($parent = $root; $parent; $parent = $parent.Parent) {
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 3 }
  }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $trusted = @($me,'S-1-5-18','S-1-5-32-544','S-1-3-0','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  # Write data/attributes, delete, write DACL/owner, or generic write/full control.
  $write = 0x500D0156
  foreach ($relative in @('', 'resources', 'resources\core', 'PaperEcho.exe', 'release-manifest.json', 'PaperEcho-headless.cmd', 'resources\app.asar', 'resources\powershell', 'resources\powershell\pwsh.exe', 'workflow')) {
    $target = if ($relative) { Join-Path $root.FullName $relative } else { $root.FullName }
    if (-not (Test-Path -LiteralPath $target)) { continue }
    $item = Get-Item -LiteralPath $target -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 3 }
    $acl = Get-Acl -LiteralPath $target
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { exit 3 }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $write) -ne 0 -and $rule.IdentityReference.Value -notin $trusted) { exit 3 }
    }
  }
  $exe = Join-Path $root.FullName 'PaperEcho.exe'
  if ((Test-Path -LiteralPath (Join-Path $root.FullName 'release-manifest.json')) -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
    $binary = @{ product = $version.ProductName; productVersion = $version.ProductVersion; fileVersion = $version.FileVersion }
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @{ records = @($records); binary = $binary } -Compress))
`;

export async function readWindowsCoreEvidence(root) {
  const env = Object.fromEntries(['SystemRoot','PATH','TEMP','TMP','USERPROFILE'].filter(key => process.env[key]).map(key => [key,process.env[key]]));
  if (root) env.PE_CORE_CANDIDATE = windowsCandidatePath(root);
  try {
    const { stdout } = await promisify(execFile)(process.env.PWSH_PATH || 'pwsh.exe',
      ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(windowsEvidence,'utf16le').toString('base64')],
      { env, windowsHide:true, timeout:15000, maxBuffer:8192 });
    const evidence = JSON.parse(stdout);
    if (!Array.isArray(evidence.records) || evidence.records.length > 4) throw fail('CORE_WINDOWS_RECORD_INVALID');
    return evidence;
  } catch (error) {
    if (error.code === 4) throw fail('CORE_WINDOWS_CANDIDATE_MISSING');
    throw fail(error.code === 3 ? 'CORE_WINDOWS_PATH_UNSAFE' : 'CORE_WINDOWS_EVIDENCE_UNAVAILABLE');
  }
}

export function registeredWindowsCore(records, explicitRoot) {
  const choices = [];
  for (const record of records) {
    if (!record.location && explicitRoot) continue;
    const root = windowsCandidatePath(record.location);
    if (explicitRoot && !sameCorePath(root,explicitRoot,path.win32)) continue;
    if (!/^\d+\.\d+\.\d+$/.test(record.version || '')) throw fail('CORE_WINDOWS_RECORD_INVALID');
    const existing = choices.find(choice => sameCorePath(choice.root,root,path.win32));
    if (existing?.version !== undefined && existing.version !== record.version) throw fail('CORE_WINDOWS_RECORD_CONFLICT');
    if (!existing) choices.push({ root, version:record.version });
  }
  if (explicitRoot) return choices[0];
  if (choices.length !== 1) throw fail(choices.length ? 'CORE_CANDIDATE_SELECTION_REQUIRED' : 'CORE_WINDOWS_INSTALL_NOT_REGISTERED');
  return choices[0];
}

function listedRelease(manifest) {
  const { artifactId, ...metadata } = manifest || {};
  if (!hex.test(artifactId || '') || sha256(JSON.stringify(metadata)) !== artifactId || metadata.schemaVersion !== 1
    || metadata.product !== 'PaperEcho' || metadata.platform !== 'win32' || metadata.arch !== 'x64'
    || !/^\d+\.\d+\.\d+$/.test(metadata.appVersion || '') || metadata.dirty !== false || !/^[0-9a-f]{40}$/.test(metadata.gitCommit || '')
    || metadata.entrypoints?.gui !== 'resources/app.asar' || metadata.entrypoints?.headless !== 'resources/core/desktop/electron/headless.mjs'
    || metadata.runtime?.powershell?.executable !== 'resources/powershell/pwsh.exe'
    || !Array.isArray(metadata.files) || metadata.files.length > 20000) throw fail('CORE_WINDOWS_RELEASE_INVALID');
  const files = new Map();
  let total = 0;
  for (const entry of metadata.files) {
    const name = entry?.path;
    if (typeof name !== 'string' || !name || name.length > 512 || name.includes('\\')
      || name.split('/').some(segment => !segment || /[. ]$/.test(segment))
      || !Number.isSafeInteger(entry.size) || entry.size < 0 || (total += entry.size) > limit || !hex.test(entry.sha256 || '')
      || files.has(name.toLowerCase()) || windowsCandidatePath('C:\\' + name).replaceAll('\\','/').slice(3) !== name) throw fail('CORE_WINDOWS_RELEASE_INVALID');
    if (/(^|\/)\.env($|\.)|(^|\/)(?:\.npmrc|\.pypirc|paperecho\.config\.json|.*\.(?:pfx|p12|pem|key|log|pebackup|zip))$/i.test(name)) {
      throw fail('CORE_WINDOWS_RELEASE_PRIVATE_CONTENT');
    }
    files.set(name.toLowerCase(),entry);
  }
  for (const file of ['PaperEcho.exe','PaperEcho-headless.cmd','resources/app.asar','resources/core/package.json',
    metadata.entrypoints.headless,'resources/core/desktop/electron/runtime.mjs','resources/powershell/pwsh.exe']) {
    if (files.get(file.toLowerCase())?.path !== file) throw fail('CORE_WINDOWS_RELEASE_INVALID');
  }
  return files;
}

async function verifyReleaseFile(file, expected, { executable = false } = {}) {
  if (!sameCorePath(await fs.realpath(file),file) || (await fs.lstat(file)).isSymbolicLink()) throw fail('CORE_WINDOWS_RESOURCE_UNSAFE');
  const handle = await fs.open(file,'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== expected.size || before.nlink !== 1) throw fail('CORE_WINDOWS_RELEASE_CHANGED');
    if (executable) {
      const header = Buffer.alloc(Math.min(64*1024,before.size));
      const { bytesRead } = await handle.read(header,0,header.length,0);
      try { peIdentity(header.subarray(0,bytesRead),before.size); }
      catch { throw fail('CORE_WINDOWS_RELEASE_INVALID'); }
    }
    const hash = createHash('sha256');
    for await (const bytes of handle.createReadStream({ autoClose:false, start:0, end:expected.size })) hash.update(bytes);
    const after = await fs.lstat(file);
    if (hash.digest('hex') !== expected.sha256 || !after.isFile() || after.nlink !== 1 || before.ino !== after.ino
      || before.dev !== after.dev || before.size !== after.size || before.ctimeMs !== after.ctimeMs
      || before.mtimeMs !== after.mtimeMs) throw fail('CORE_WINDOWS_RELEASE_CHANGED');
  } finally { await handle.close(); }
}

async function verifiedReleaseFiles(root, files) {
  let count = 0;
  async function walk(directory, prefix = '') {
    for await (const entry of await fs.opendir(directory)) {
      if (++count > 40000 || entry.isSymbolicLink()) throw fail('CORE_WINDOWS_RESOURCE_UNSAFE');
      const relative = prefix + entry.name, file = path.join(directory,entry.name);
      if (!sameCorePath(await fs.realpath(file),file)) throw fail('CORE_WINDOWS_RESOURCE_UNSAFE');
      if (entry.isDirectory()) {
        await walk(file,relative+'/');
        continue;
      }
      // NSIS may add its own uninstaller. It is never used as a launch entry.
      if (!prefix && [manifestName,'Uninstall PaperEcho.exe'].includes(entry.name) && entry.isFile()) continue;
      const expected = files.get(relative.toLowerCase());
      if (!expected || !entry.isFile()) throw fail('CORE_WINDOWS_RELEASE_CHANGED');
      await verifyReleaseFile(file,expected,{ executable:relative === 'PaperEcho.exe' });
      files.delete(relative.toLowerCase());
    }
  }
  await walk(root);
  if (files.size) throw fail('CORE_WINDOWS_RELEASE_CHANGED');
}

export async function inspectWindowsCandidateFiles(applicationRoot, registered, nativeEvidence) {
  if (!sameCorePath(await fs.realpath(applicationRoot),applicationRoot)) throw fail('CORE_WINDOWS_PATH_UNSAFE');
  const manifest = await readBoundedJson(applicationRoot,path.join(applicationRoot,manifestName),{maxBytes:8*1024*1024});
  if (!manifest && registered) throw fail('CORE_WINDOWS_RELEASE_INVALID');
  if (manifest && registered && manifest.appVersion !== registered.version) throw fail('CORE_WINDOWS_RECORD_CONFLICT');
  const resourceRoot = manifest ? path.join(applicationRoot,'resources','core') : applicationRoot;
  const core = await inspectCoreFiles(resourceRoot);
  const pkg = await readBoundedJson(resourceRoot,path.join(resourceRoot,'package.json'));
  if (pkg?.type !== 'module' || core.kind !== (manifest ? 'installed' : 'source')
    || manifest && pkg.version !== manifest.appVersion) throw fail('CORE_WINDOWS_RELEASE_INVALID');
  if (manifest && nativeEvidence && (nativeEvidence.binary?.product !== 'PaperEcho'
    || nativeEvidence.binary.productVersion !== manifest.appVersion
    || nativeEvidence.binary.fileVersion !== manifest.appVersion)) throw fail('CORE_WINDOWS_RELEASE_INVALID');
  if (manifest) await verifiedReleaseFiles(applicationRoot,listedRelease(manifest));
  const artifactId = manifest?.artifactId || null;
  const runtimeFiles = await windowsRuntimeFiles(resourceRoot,pkg);
  return { ...core, ...runtimeFiles, applicationRoot, resourceRoot, artifactId,
    approvedBuild:artifactId ? sha256(core.build + ':' + artifactId) : core.build };
}

export async function inspectWindowsCandidate(root) {
  const requested = root && windowsCandidatePath(root);
  let evidence = await readWindowsCoreEvidence(requested);
  const applicationRoot = requested || registeredWindowsCore(evidence.records).root;
  if (!requested) evidence = await readWindowsCoreEvidence(applicationRoot);
  const registration = registeredWindowsCore(evidence.records,applicationRoot);
  if (!requested && !registration) throw fail('CORE_WINDOWS_RECORD_CONFLICT');
  try { return await inspectWindowsCandidateFiles(applicationRoot,registration,evidence); }
  catch (error) { if (error.code === 'ENOENT') throw fail('CORE_WINDOWS_CANDIDATE_MISSING'); throw error; }
}

export function assertWindowsProbeReference(candidate, reference) {
  if (candidate.runtimeBuild !== reference.runtimeBuild || candidate.protocol !== reference.protocol
    || !candidate.shellBuild || candidate.shellBuild !== reference.shellBuild
    || !candidate.dependencyBuild || candidate.dependencyBuild !== reference.dependencyBuild) throw fail('CORE_WINDOWS_COMPATIBILITY_UNVERIFIED');
}

export async function windowsRuntimeFiles(root, pkg = undefined) {
  const shell = createHash('sha256');
  for (const name of shellFiles) {
    const bytes = await readBoundedBytes(root,path.join(root,'desktop','electron',name),{ maxBytes:4*1024*1024 });
    if (bytes === null) throw fail('CORE_WINDOWS_COMPATIBILITY_UNVERIFIED');
    shell.update(name).update(sha256(bytes));
  }
  const config = pkg || await readBoundedJson(root,path.join(root,'package.json'));
  const dependencies = Object.entries(config?.dependencies || {}).sort(([a],[b])=>a.localeCompare(b));
  const require = createRequire(path.join(root,'package.json'));
  const dependency = createHash('sha256');
  for (const [name, range] of dependencies) {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name) || typeof range !== 'string') throw fail('CORE_WINDOWS_DEPENDENCY_UNVERIFIED');
    let entry;
    try { entry = require.resolve(name); }
    catch { throw fail('CORE_WINDOWS_DEPENDENCY_UNVERIFIED'); }
    const relative = path.relative(root,entry);
    if (!relative.startsWith('node_modules' + path.sep)) throw fail('CORE_WINDOWS_DEPENDENCY_UNVERIFIED');
    const bytes = await readBoundedBytes(root,entry,{maxBytes:4*1024*1024});
    if (!bytes) throw fail('CORE_WINDOWS_DEPENDENCY_UNVERIFIED');
    dependency.update(JSON.stringify([name,range,relative.split(path.sep).join('/'),sha256(bytes)]));
  }
  return { shellBuild:shell.digest('hex'), dependencyBuild:dependency.digest('hex') };
}

export async function verifyWindowsArtifactReceipt(root, resourceRoot, artifactId, { launch = false } = {}) {
  const manifest = await readBoundedJson(root,path.join(root,manifestName),{maxBytes:8*1024*1024});
  if (!sameCorePath(resourceRoot,path.join(root,'resources','core')) || manifest?.artifactId !== artifactId) throw fail('CORE_WINDOWS_RELEASE_CHANGED');
  if (launch) {
    const entries = listedRelease(manifest);
    for (const key of ['paperecho.exe','resources/app.asar','resources/powershell/pwsh.exe']) {
      const entry = entries.get(key);
      await verifyReleaseFile(path.join(root,entry.path),entry);
    }
  }
}
