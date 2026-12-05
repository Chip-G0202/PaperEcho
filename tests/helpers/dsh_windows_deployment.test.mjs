import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { dshCoreDirectory, assertWindowsDshCorePath } from '../../workflow/tools/lib/dsh_core_location.mjs';
import { assertWindowsProgramDirectory } from '../../workflow/tools/lib/restore_filesystem.mjs';
import { resolveRuntimePaths } from '../../workflow/tools/lib/runtime_config.mjs';

const env = Object.freeze({ HOME:'C:\\Users\\Fixture', LOCALAPPDATA:'C:\\Users\\Fixture\\AppData\\Local' });
const archive = 'a'.repeat(64);
test('Windows package layout shares formal workspace and startup authority without nested writable Core', () => {
  const directory = dshCoreDirectory(env,'win32');
  const program = path.win32.join(directory,archive);
  const paths = resolveRuntimePaths({ applicationRoot:program, platform:'win32',homeDir:env.HOME,
    env:{ ...env,PAPERECHO_LAYOUT:'installed',PAPERECHO_WORKSPACE_ID:'default' } });
  assert.equal(paths.userDataRoot,path.win32.join(env.LOCALAPPDATA,'PaperEcho','workspaces','default'));
  assert.equal(assertWindowsDshCorePath(program,program,archive,env),directory);
  assert.throws(() => assertWindowsDshCorePath(paths.userDataRoot,paths.userDataRoot,archive,env),/CORE_WINDOWS_DSH_PATH_INVALID/);
  assert.throws(() => assertWindowsDshCorePath(program,path.win32.join(program,'nested'),archive,env),/CORE_WINDOWS_DSH_PATH_INVALID/);
  assert.throws(() => assertWindowsDshCorePath(program,program,'b'.repeat(64),env),/CORE_WINDOWS_DSH_PATH_INVALID/);
  for (const hostile of ['C:relative','\\\\server\\share','C:\\Users\\Fixture\\..\\other','C:\\Users\\NUL\\Local','C:\\Users\\Fixture:stream']) {
    assert.throws(() => dshCoreDirectory({LOCALAPPDATA:hostile},'win32'),/CORE_DSH_PLATFORM_PATH_UNAVAILABLE/);
  }
});
test('Windows directory proof requires PowerShell Core, canonical NTFS, and only trusted principals', async () => {
  const directory = dshCoreDirectory(env,'win32');
  const program = path.win32.join(directory,archive);
  await assertWindowsProgramDirectory(program,{ancestor:directory,env:{PATH:'fixture',FAKE_SECRET:'must not reach child'},
    execute:async (file,args,options) => {
      assert.equal(file,'pwsh.exe');
      assert.deepEqual(args.slice(0,4),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand']);
      const script = Buffer.from(args[4],'base64').toString('utf16le');
      for (const guard of ['PSEdition','NTFS','ReparsePoint','GetOwner','GetAccessRules','-notin $trusted']) assert.ok(script.includes(guard));
      assert.deepEqual(options.env,{PATH:'fixture',PAPERECHO_PROGRAM_DIRECTORY:program,PAPERECHO_PROGRAM_ANCESTOR:directory});
      return {stdout:'protected'};
    }});
  await assert.rejects(assertWindowsProgramDirectory(program,{env:{},execute:async () => ({stdout:'inherited'})}),
    /CORE_WINDOWS_DSH_DIRECTORY_UNVERIFIED/);
});
