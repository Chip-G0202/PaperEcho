import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isolatedFixture } from '../../tests/helpers/isolated_runtime_fixture.mjs';
import { inspectCoreFiles, readActiveCore, activeCoreRecordPath, coreTransitionPath } from '../tools/lib/active_core.mjs';
import { resolveApplicationRuntimeContext, resolveRuntimePaths, prepareRuntimePaths } from '../tools/lib/runtime_config.mjs';
import { acquireWorkflowLease, releaseRunLease } from '../tools/recovery/operation_ledger.mjs';
import { saveFirstRunLocation } from '../tools/lib/startup_location.mjs';
import { acquireCoreAdmission } from '../tools/lib/core_maintenance.mjs';
import { bindInitialCore, switchActiveCore } from '../tools/lib/core_binding_service.mjs';
import { startBrowserWorkbench } from '../../desktop/browser-workbench/start.mjs';

test('switching an unconfigured workspace requires completing setup', { skip: process.platform !== 'darwin' }, async t => {
  const fixture = isolatedFixture(t);
  const workspace = fixture.check(path.join(fixture.root, 'workspace'));
  const candidate = fixture.check(path.join(fixture.root, 'candidate'));
  await fs.mkdir(workspace);
  await fs.mkdir(candidate);
  const env = { ...fixture.env, PAPERECHO_LAYOUT:'installed', PAPERECHO_DATA_ROOT:workspace,
    PAPERECHO_APPLICATION_ROOT:candidate, PAPERECHO_RESOURCE_ROOT:candidate };
  await assert.rejects(switchActiveCore({ paths:resolveRuntimePaths({ env }), env, loadedRoot:candidate,
    expectedBuild:'0'.repeat(64), revision:1, confirmQuiescent:true }), { code:'CORE_WORKSPACE_CONFIG_REQUIRED' });
  assert.equal(await readActiveCore(workspace,env), null);
});

test('explicit source association dispatches CLI and workbench, and fails closed on changed files', { skip: process.platform !== 'darwin' }, async t => {
  const fixture = isolatedFixture(t);
  const workspace = fixture.check(path.join(fixture.root, 'workspace'));
  const source = fixture.check(path.join(fixture.root, 'approved-source'));
  const installed = fixture.check(path.join(fixture.root, 'separate-launcher'));
  for (const candidate of [source, installed]) {
    await fs.mkdir(path.join(candidate,'workflow'), { recursive:true });
    await fs.cp(path.resolve('workflow/tools'), path.join(candidate,'workflow/tools'), { recursive:true });
    await fs.cp(path.resolve('node_modules'), path.join(candidate,'node_modules'), { recursive:true, filter:file=>path.basename(file)!=='.bin' });
    await fs.mkdir(path.join(candidate,'config'));
    await fs.copyFile(path.resolve('config/paperecho.config.example.json'), path.join(candidate,'config/paperecho.config.example.json'));
    await fs.writeFile(path.join(candidate,'package.json'), JSON.stringify({ name:'paperecho', type:'module', version:'2.6.0' }));
  }
  await fs.mkdir(path.join(workspace,'config'), { recursive:true });
  const original = JSON.stringify({ schemaVersion:6, mode:'local', local:{ input:'../input.json' } });
  await fs.writeFile(path.join(workspace,'config/paperecho.config.json'), original);
  await fs.writeFile(path.join(workspace,'input.json'), JSON.stringify([{ title:'Synthetic approved core fixture', doi:'10.1234/core-binding' }]));
  const env = { ...fixture.env, PATH:process.env.PATH, PAPERECHO_LAYOUT:'installed', PAPERECHO_DATA_ROOT:workspace,
    PAPERECHO_APPLICATION_ROOT:source, PAPERECHO_RESOURCE_ROOT:source };
  const launcherEnv = { ...env, PAPERECHO_APPLICATION_ROOT:installed, PAPERECHO_RESOURCE_ROOT:installed };
  const config = resolveRuntimePaths({ env });
  const gate = path.join(fixture.root, 'old-runner-before-admission');
  const maintenance = path.join(source, 'workflow/tools/lib/core_maintenance.mjs');
  const maintenanceSource = await fs.readFile(maintenance,'utf8');
  await fs.writeFile(maintenance, maintenanceSource.replace(
    'export function acquireCoreAdmission(paths, profile) {',
    `export async function acquireCoreAdmission(paths, profile) {
      if (profile === 'runner' && process.env.PAPERECHO_TEST_STALE_RUNNER === '1') {
        const fs = await import('node:fs/promises');
        const gate = ${JSON.stringify(gate)};
        await fs.writeFile(gate, 'waiting');
        const deadline = Date.now() + 16000;
        while (!(await fs.stat(gate + '.release').catch(() => null))) {
          if (Date.now() >= deadline) throw new Error('FIXTURE_GATE_TIMEOUT');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }`));
  const proof = await inspectCoreFiles(source);
  const run = async (core, args, variables = env) => promisify(execFile)(process.execPath,
    [path.join(core,'workflow/tools/runner/cli.mjs'), ...args], { env:variables, cwd:workspace });
  await assert.rejects(run(source,['core','bind','0'.repeat(64),'--confirm-quiescent']), error => error.stderr.includes('CORE_BUILD_CHANGED'));
  assert.equal(await readActiveCore(workspace, env), null);
  const context = await resolveApplicationRuntimeContext({ cwd:source, env, readOnly:true });
  const writer = await acquireWorkflowLease({ runRoot:context.runRoot, runId:'active-runner', profile:'standard' });
  try {
    await assert.rejects(bindInitialCore({ paths:config, env, loadedRoot:source, expectedBuild:proof.build, confirmQuiescent:true }), /CORE_WORKSPACE_BUSY/);
  } finally { await releaseRunLease(writer); }
  const binding = JSON.parse((await run(source,['core','bind',proof.build,'--confirm-quiescent'])).stdout);
  assert.equal(binding.build,proof.build);
  assert.equal((await readActiveCore(workspace,env)).resourceRoot, source);
  assert.equal((await fs.stat(activeCoreRecordPath(workspace,env))).mode & 0o077,0);
  await assert.rejects(run(source,['core','bind',proof.build,'--confirm-quiescent']), error => error.stderr.includes('CORE_BINDING_EXISTS'));
  const check = await run(installed,['check','--mode','local'],launcherEnv);
  assert.equal(check.stdout.split('\n').filter(x=>x.startsWith('{')).map(JSON.parse).find(x=>x.type==='preflight').canRun,true);

  const initialEnv = { ...fixture.env, PAPERECHO_APPLICATION_ROOT:installed, PAPERECHO_RESOURCE_ROOT:installed };
  const defaultPaths = prepareRuntimePaths(resolveRuntimePaths({ env:{ ...initialEnv, PAPERECHO_LAYOUT:'installed', PAPERECHO_WORKSPACE_ID:'default' }, homeDir:fixture.env.HOME }));
  assert.equal(await saveFirstRunLocation({ applicationRoot:installed, env:initialEnv, currentPaths:defaultPaths, target:workspace }),workspace);
  assert.deepEqual(JSON.parse((await run(source,['core','select',workspace])).stdout), { selected:true });
  const noDataRoot = { ...launcherEnv };
  delete noDataRoot.PAPERECHO_DATA_ROOT;
  const browser = await startBrowserWorkbench({ env:noDataRoot, port:0 });
  try {
    assert.equal(browser.paths.resourceRoot,source);
    assert.equal(browser.paths.userDataRoot,workspace);
    const result = await run(installed,['status','--port',new URL(browser.url).port],noDataRoot);
    assert.equal(JSON.parse(result.stdout).url,browser.url);
    const explicit = await run(installed,['status','--user-data-root',workspace,'--port',new URL(browser.url).port],fixture.env);
    assert.equal(JSON.parse(explicit.stdout).url,browser.url);
    const html = await fetch(browser.url).then(response=>response.text());
    assert.match(html,/PaperEcho/);
  } finally { await browser.close(); }
  const script = path.join(source,'workflow/tools/web/server.mjs');
  await fs.appendFile(script, '\nthrow Error("CHANGED_CORE_MUST_NOT_EXECUTE");\n');
  await assert.rejects(startBrowserWorkbench({ env:launcherEnv, port:0 }), /CORE_BUILD_CHANGED/);
  await assert.rejects(run(installed,['status'],launcherEnv), error => error.stderr.includes('CORE_BUILD_CHANGED') && !error.stderr.includes('CHANGED_CORE_MUST_NOT_EXECUTE'));
  assert.equal(await fs.readFile(config.configPath,'utf8'),original);
  const record = activeCoreRecordPath(workspace,env);
  assert.equal(JSON.parse(await fs.readFile(record,'utf8')).build,proof.build);

  // Repair the isolated fixture and try a candidate whose verified bytes fail at startup.
  const invalidSource = await fs.readFile(script,'utf8');
  await fs.writeFile(script,invalidSource.split('\nthrow Error("CHANGED_CORE_MUST_NOT_EXECUTE");')[0]);
  const targetFile = path.join(installed,'workflow/tools/web/server.mjs');
  const targetSource = await fs.readFile(targetFile,'utf8');
  await fs.appendFile(targetFile,'\nthrow Error("CANDIDATE_START_FAILED");\n');
  let candidate = await inspectCoreFiles(installed);
  const switchTo = (root, targetEnv, build, revision) => run(root,['core','switch',build,String(revision),'--confirm-quiescent'],targetEnv);
  await assert.rejects(switchTo(installed,launcherEnv,candidate.build,1), error => error.stderr.includes('CORE_CANDIDATE_NOT_READY'));
  assert.equal((await readActiveCore(workspace,env)).revision,1);

  await fs.writeFile(targetFile,targetSource);
  const contractPath = path.join(installed,'workflow/tools/runner/config_loader.mjs');
  const protocolBefore = await fs.readFile(contractPath);
  await fs.appendFile(contractPath,'\n// Distinct durable data contract\n');
  const incompatible = await inspectCoreFiles(installed);
  await assert.rejects(switchTo(installed,launcherEnv,incompatible.build,1), error => error.stderr.includes('CORE_DATA_MIGRATION_REQUIRED'));
  await fs.writeFile(contractPath,protocolBefore);
  const probeRelease = path.join(installed, 'test-release-candidate-probe');
  await fs.appendFile(targetFile,`\nwhile (!(await fs.stat(${JSON.stringify(probeRelease)}).catch(() => null))) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }\n`);
  candidate = await inspectCoreFiles(installed);
  const admission = await acquireCoreAdmission(config,'runner');
  try {
    const other = path.join(fixture.root,'independent-workspace');
    await fs.mkdir(other);
    const independent = await acquireCoreAdmission(resolveRuntimePaths({ env:{...env,PAPERECHO_DATA_ROOT:other} }),'runner');
    assert.equal(independent.acquired,true);
    await releaseRunLease(independent);
    await assert.rejects(switchTo(installed,launcherEnv,candidate.build,1), error => error.stderr.includes('CORE_WORKSPACE_BUSY'));
    const viewer = await startBrowserWorkbench({ env:launcherEnv, port:0 });
    try { assert.equal((await fetch(viewer.url + '/api/ready')).status,200); }
    finally { await viewer.close(); }
  } finally { await releaseRunLease(admission); }

  const stale = run(source,['run','--mode','local'],{...env,PAPERECHO_TEST_STALE_RUNNER:'1'})
    .then(result => result, error => error);
  t.after(() => fs.writeFile(gate + '.release','continue').catch(() => {}));
  for (let poll = 0; poll < 200 && !await fs.stat(gate).catch(() => null); poll++) {
    await new Promise(resolve => setTimeout(resolve,20));
  }
  assert.equal(await fs.readFile(gate,'utf8'),'waiting');
  const overlapping = [1,1].map(revision => switchTo(installed,launcherEnv,candidate.build,revision));
  const completion = Promise.allSettled(overlapping);
  const admissionFile = path.join(workspace,'.cache/core-admission/.workflow.lease.json');
  let observed = false;
  for (let poll = 0; poll < 200; poll++) {
    try {
      observed = JSON.parse(await fs.readFile(admissionFile,'utf8')).profile === 'maintenance';
      if (observed) break;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  let runnerResult;
  try {
    assert.ok(observed, 'handoff must acquire the workspace gate before its probe');
    runnerResult = await run(source,['run','--mode','local']).catch(error => error);
  } finally { await fs.writeFile(probeRelease, 'continue'); }
  const attempted = await completion;
  assert.match(runnerResult.stdout, /CORE_WORKSPACE_BUSY/,
    JSON.stringify({ stdout:runnerResult.stdout, candidate:attempted.map(x => x.reason?.stderr || 'activated') }));
  assert.doesNotMatch(runnerResult.stdout, /RUNNER_ADMITTED/);
  assert.notEqual(runnerResult.code,undefined);
  assert.equal(attempted.filter(result=>result.status==='fulfilled').length,1,attempted.map(row=>row.reason?.stderr).join('\n'));
  assert.match(attempted.find(result=>result.status==='rejected').reason.stderr,/CORE_REVISION_CONFLICT/);
  assert.equal((await readActiveCore(workspace,env)).resourceRoot,installed);

  await fs.writeFile(gate + '.release','continue');
  const staleResult = await stale;
  assert.match(staleResult.stderr, /CORE_ENTRY_MISMATCH/);
  assert.doesNotMatch(staleResult.stdout, /"ok":true/);
  // An old entry that bypasses routing still reaches the Runner's authority gate.
  const oldRunner = promisify(execFile)(process.execPath,[path.join(source,'workflow/tools/runner/main.mjs'),'--check','--mode','local'],{env,cwd:workspace});
  await assert.rejects(oldRunner,error=>error.stderr.includes('CORE_ENTRY_MISMATCH'));
  assert.equal((await readActiveCore(workspace,env)).kind,'source');
  await fs.writeFile(path.join(installed,'package.json'), JSON.stringify({ name:'paperecho-core', type:'module', version:'2.6.0' }));
  const packaged = await inspectCoreFiles(installed);
  await switchTo(installed,launcherEnv,packaged.build,2);
  assert.equal((await readActiveCore(workspace,env)).kind,'installed');
  await switchTo(source,env,proof.build,3);
  assert.equal((await readActiveCore(workspace,env)).resourceRoot,source);
  assert.equal((await readActiveCore(workspace,env)).revision,4);
  await fs.appendFile(path.join(source,'workflow/tools/web/static/app.js'),'\n// Updated source assets\n');
  const updated = await inspectCoreFiles(source);
  assert.notEqual(updated.build,proof.build);
  await switchTo(source,env,updated.build,4);
  assert.equal((await readActiveCore(workspace,env)).build,updated.build);
  assert.equal(await fs.readFile(config.configPath,'utf8'),original);

  // A killed maintenance process leaves only its lease; preserve that evidence
  // and retry after its owner is gone, without modifying the selected binding.
  const ownerEntry = pathToFileURL(path.join(source,'workflow/tools/lib/core_maintenance.mjs')).href;
  const command = `import { acquireCoreAdmission } from ${JSON.stringify(ownerEntry)};
    const lease = await acquireCoreAdmission(${JSON.stringify(config)},'maintenance');
    if (!lease.acquired) process.exit(2);
    process.kill(process.pid,'SIGKILL');`;
  await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',command],{env,cwd:workspace}),
    error=>error.signal==='SIGKILL');
  const abandoned = JSON.parse(await fs.readFile(admissionFile,'utf8'));
  assert.equal(abandoned.profile,'maintenance');
  assert.equal((await readActiveCore(workspace,env)).revision,5);
  await assert.rejects(switchTo(source,env,updated.build,5), error => error.stderr.includes('CORE_WORKSPACE_BUSY'));
  const remaining = Date.parse(abandoned.expiresAt) - Date.now();
  if (remaining > 0) await new Promise(resolve=>setTimeout(resolve,remaining+30));
  await switchTo(source,env,updated.build,5);
  assert.equal((await readActiveCore(workspace,env)).revision,6);
  const evidence = await fs.readdir(path.dirname(admissionFile));
  assert.ok(evidence.some(file=>file.startsWith('.workflow.lease.json.takeover.')));

  const journal = coreTransitionPath(record);
  const pin = rev => ({ revision:rev, build:updated.build });
  await fs.writeFile(journal, JSON.stringify({ schemaVersion:1, before:pin(6), after:pin(7) }), {mode:0o600});
  await assert.rejects(readActiveCore(workspace,env), /CORE_RECOVERY_REQUIRED/);
  await switchTo(source,env,updated.build,6);
  assert.equal((await readActiveCore(workspace,env)).revision,7);
  await fs.writeFile(journal, JSON.stringify({ schemaVersion:1, before:pin(6), after:pin(7) }), {mode:0o600});
  await assert.rejects(readActiveCore(workspace,env), /CORE_RECOVERY_REQUIRED/);
  await assert.rejects(switchTo(source,env,updated.build,6),error=>error.stderr.includes('CORE_REVISION_CONFLICT'));
  assert.equal((await readActiveCore(workspace,env)).revision,7);
  await assert.rejects(fs.access(journal));

  const moved = path.join(fixture.root,'relocated-source');
  await fs.rename(source,moved);
  const movedEnv = { ...env, PAPERECHO_APPLICATION_ROOT:moved, PAPERECHO_RESOURCE_ROOT:moved };
  await assert.rejects(readActiveCore(workspace,env), {code:'ENOENT'});
  await switchTo(moved,movedEnv,updated.build,7);
  assert.equal((await readActiveCore(workspace,env)).resourceRoot,moved);
  assert.equal(await fs.readFile(config.configPath,'utf8'),original);
});
