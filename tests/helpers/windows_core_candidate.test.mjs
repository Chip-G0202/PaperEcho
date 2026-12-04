import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isolatedFixture } from './isolated_runtime_fixture.mjs';
import {
  windowsCandidatePath, registeredWindowsCore, inspectWindowsCandidateFiles, assertWindowsProbeReference,
  verifyWindowsArtifactReceipt,
} from '../../workflow/tools/lib/windows_core_candidate.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const nsis = (location, version = '2.6.0') => ({ location, version });
const peFixture = () => {
  const bytes = Buffer.alloc(1024);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(128,0x3c);
  bytes.writeUInt32LE(0x4550,128);
  bytes.writeUInt16LE(0x8664,132);
  bytes.writeUInt16LE(240,148);
  bytes.writeUInt16LE(0x20b,152);
  bytes.writeUInt32LE(16,260);
  return bytes;
};

test('exact NSIS locations handle default, custom, and case-equivalent paths', () => {
  const locations = [nsis('C:\\Users\\Researcher\\AppData\\Local\\Programs\\PaperEcho'), nsis('D:\\科研工具\\My PaperEcho')];
  for (const record of locations) assert.deepEqual(registeredWindowsCore([record]),{ root:record.location,version:record.version });
  assert.deepEqual(registeredWindowsCore([locations[0],nsis(locations[0].location.toUpperCase())]),registeredWindowsCore([locations[0]]));
  assert.throws(()=>registeredWindowsCore(locations),/CORE_CANDIDATE_SELECTION_REQUIRED/);
  assert.equal(registeredWindowsCore(locations,'d:/科研工具/My PaperEcho').root,locations[1].location);
  assert.throws(()=>registeredWindowsCore([locations[1],nsis(locations[1].location,'2.6.1')]),/CORE_WINDOWS_RECORD_CONFLICT/);
  assert.throws(()=>registeredWindowsCore([nsis(locations[0].location,'unknown')]),/CORE_WINDOWS_RECORD_INVALID/);
});

test('Windows candidate locations reject relative, network, device, stream and ambiguous paths', () => {
  for (const invalid of ['C:PaperEcho','./PaperEcho','\\\\server\\share\\PaperEcho','\\\\?\\C:\\PaperEcho',
    'C:\\PaperEcho\\..\\Other','C:\\PaperEcho:alternate','C:\\PaperEcho.','C:\\NUL.txt','C:\\']) {
    assert.throws(()=>windowsCandidatePath(invalid),/CORE_PATH_INVALID/,invalid);
  }
  assert.equal(windowsCandidatePath('c:/科研工具/My PaperEcho/'),'c:\\科研工具\\My PaperEcho');
});

async function makeCore(root, installed) {
  await fs.mkdir(path.join(root,'workflow'),{recursive:true});
  await fs.cp('workflow/tools',path.join(root,'workflow/tools'),{recursive:true});
  await fs.mkdir(path.join(root,'config'));
  await fs.copyFile('config/paperecho.config.example.json',path.join(root,'config/paperecho.config.example.json'));
  await fs.writeFile(path.join(root,'package.json'),JSON.stringify({name:installed?'paperecho-core':'paperecho',version:'2.6.0',type:'module'}));
  for (const name of ['headless.mjs','runtime.mjs','main.mjs','shell.mjs','preload.cjs']) {
    await fs.mkdir(path.join(root,'desktop/electron'),{recursive:true});
    await fs.copyFile(path.join('desktop/electron',name),path.join(root,'desktop/electron',name));
  }
}

async function writeManifest(root) {
  const files = [];
  async function visit(directory, prefix = '') {
    for (const item of await fs.readdir(directory,{withFileTypes:true})) {
      if (item.name === 'release-manifest.json') continue;
      const name = prefix + item.name, file = path.join(directory,item.name);
      if (item.isDirectory()) await visit(file,name+'/');
      else {
        const bytes = await fs.readFile(file);
        files.push({path:name,size:bytes.length,sha256:digest(bytes)});
      }
    }
  }
  await visit(root);
  const manifest = {schemaVersion:1,product:'PaperEcho',platform:'win32',arch:'x64',appVersion:'2.6.0',dirty:false,gitCommit:'a'.repeat(40),
    entrypoints:{gui:'resources/app.asar',headless:'resources/core/desktop/electron/headless.mjs'},
    runtime:{powershell:{executable:'resources/powershell/pwsh.exe'}},files};
  const artifactId = digest(JSON.stringify(manifest));
  await fs.writeFile(path.join(root,'release-manifest.json'),JSON.stringify({...manifest,artifactId}));
  return artifactId;
}

test('synthetic installed files bind approval to manifest and byte-compatible trusted code without executing candidate', async t => {
  const fixture = isolatedFixture(t);
  const application = path.join(fixture.root,'科研工具 PaperEcho');
  const core = path.join(application,'resources/core');
  const source = path.join(fixture.root,'source');
  await makeCore(source,false);
  await makeCore(core,true);
  await fs.writeFile(path.join(application,'PaperEcho.exe'),peFixture());
  await fs.writeFile(path.join(application,'PaperEcho-headless.cmd'),'fixture');
  await fs.writeFile(path.join(application,'resources/app.asar'),'fixture');
  await fs.mkdir(path.join(application,'resources/powershell'));
  await fs.writeFile(path.join(application,'resources/powershell/pwsh.exe'),'fixture');
  await assert.rejects(inspectWindowsCandidateFiles(application,nsis(application)),/CORE_WINDOWS_RELEASE_INVALID/);

  const artifactId = await writeManifest(application);
  const sourceProof = await inspectWindowsCandidateFiles(source);
  const nativeEvidence = { binary:{ product:'PaperEcho',productVersion:'2.6.0',fileVersion:'2.6.0' } };
  const installed = await inspectWindowsCandidateFiles(application,nsis(application),nativeEvidence);
  assert.equal(installed.kind,'installed');
  assert.equal(installed.artifactId,artifactId);
  assert.notEqual(installed.approvedBuild,installed.build);
  assert.doesNotThrow(()=>assertWindowsProbeReference(installed,sourceProof));
  assert.doesNotThrow(()=>assertWindowsProbeReference(sourceProof,installed));
  await verifyWindowsArtifactReceipt(application,core,artifactId,{ launch:true });
  await assert.rejects(inspectWindowsCandidateFiles(application,nsis(application,'2.5.0')),/CORE_WINDOWS_RECORD_CONFLICT/);
  await assert.rejects(inspectWindowsCandidateFiles(application,nsis(application),
    { binary:{ ...nativeEvidence.binary,fileVersion:'2.6.1' } }),/CORE_WINDOWS_RELEASE_INVALID/);
  await assert.rejects(inspectWindowsCandidateFiles(path.join(fixture.root,'moved')),{code:'ENOENT'});

  const binary = path.join(application,'PaperEcho.exe');
  const different = peFixture();
  different[900] = 4;
  await fs.writeFile(binary,different);
  await assert.rejects(inspectWindowsCandidateFiles(application),/CORE_WINDOWS_RELEASE_CHANGED/);
  await assert.rejects(verifyWindowsArtifactReceipt(application,core,artifactId,{ launch:true }),/CORE_WINDOWS_RELEASE_CHANGED/);
  await writeManifest(application);
  const replacement = await inspectWindowsCandidateFiles(application);
  assert.equal(replacement.build,installed.build);
  assert.notEqual(replacement.approvedBuild,installed.approvedBuild);
  await assert.rejects(verifyWindowsArtifactReceipt(application,core,artifactId),/CORE_WINDOWS_RELEASE_CHANGED/);

  // A different API with the same data contract and display version needs its own trusted reference.
  await fs.appendFile(path.join(source,'workflow/tools/web/server.mjs'),'\nthrow Error("CANDIDATE_MUST_NOT_RUN");\n');
  const changed = await inspectWindowsCandidateFiles(source);
  assert.equal(changed.dataContract,installed.dataContract);
  assert.throws(()=>assertWindowsProbeReference(changed,installed),/CORE_WINDOWS_COMPATIBILITY_UNVERIFIED/);
  await fs.symlink(source,path.join(fixture.root,'unsafe'));
  await assert.rejects(inspectWindowsCandidateFiles(path.join(fixture.root,'unsafe')),/CORE_WINDOWS_PATH_UNSAFE/);
});
