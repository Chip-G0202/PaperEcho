import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {preflight} from './test_isolation_preflight.mjs';
import {fixtureBase,repositoryRoot} from './isolated_runtime_fixture.mjs';

// Curated verification only; never starts PaperEcho or runs the complete test suite.
if(process.argv.length!==2)throw new Error('ISOLATION_ARGUMENT_INVALID');
if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))throw new Error('REVIEWED_WRITE_SANDBOX_REQUIRED');
console.log('Read-only path preflight:',JSON.stringify(preflight()));
const policy=`(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(fixtureBase)}))(allow file-write* (literal "/dev/null"))`;
const env=Object.fromEntries(['PATH','LANG','LC_ALL','TZ','SystemRoot'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
env.PAPERECHO_SKIP_DOTENV='1';
const result=spawnSync('/usr/bin/sandbox-exec',['-p',policy,process.execPath,'--test','--test-concurrency=1','--test-reporter=spec',
  'tests/helpers/test_isolation.test.mjs','workflow/tests/runtime_paths.test.mjs','workflow/tests/startup_location.test.mjs'],
{cwd:path.resolve(repositoryRoot),env,stdio:'inherit',timeout:60000});
if(result.error)throw new Error('ISOLATION_TEST_PROCESS_FAILED');
process.exitCode=result.status??1;
