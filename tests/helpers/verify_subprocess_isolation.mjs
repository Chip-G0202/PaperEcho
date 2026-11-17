import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {preflight} from './test_isolation_preflight.mjs';
import {fixtureBase,repositoryRoot,homeEnvironment,assertIsolatedPath} from './isolated_runtime_fixture.mjs';

if(process.argv.length!==2)throw new Error('ISOLATION_ARGUMENT_INVALID');
if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))throw new Error('REVIEWED_WRITE_SANDBOX_REQUIRED');
console.log('Read-only path preflight:',JSON.stringify(preflight()));
// Children inherit this OS boundary even if their explicit env drops Node options.
// No TCP fixtures run here: all networking is denied until the separate network gate is solved.
const policy=`(version 1)(allow default)(deny file-write*)
(allow file-write* (subpath ${JSON.stringify(fixtureBase)}))(allow file-write* (literal "/dev/null"))
(deny network*)(deny mach-lookup)(deny appleevent-send)`;
const env=Object.fromEntries(['PATH','LANG','LC_ALL','TZ','SystemRoot'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
assertIsolatedPath(repositoryRoot,fixtureBase);
const root=fs.mkdtempSync(path.join(fixtureBase,'subprocess-gate-')),identity=fs.lstatSync(root);
Object.assign(env,homeEnvironment(root),{PAPERECHO_TEST_WRITE_SANDBOX:'1'});
const result=spawnSync('/usr/bin/sandbox-exec',['-p',policy,process.execPath,'--test','--test-concurrency=1','--test-reporter=spec',
  'tests/helpers/subprocess_isolation.test.mjs','tests/helpers/test_isolation.test.mjs'],{cwd:repositoryRoot,env,stdio:'inherit',timeout:60000});
assertIsolatedPath(fixtureBase,root);
const now=fs.lstatSync(root);
if(now.dev!==identity.dev||now.ino!==identity.ino)throw new Error('TEST_GATE_CLEANUP_IDENTITY');
fs.rmSync(root,{recursive:true,force:false});
if(result.error)throw new Error('SUBPROCESS_ISOLATION_PROCESS_FAILED');
process.exitCode=result.status??1;
