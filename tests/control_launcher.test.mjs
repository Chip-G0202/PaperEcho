import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { restoreTargetKey, restoreTransactionRoot } from '../workflow/tools/recovery/restore_transaction_status.mjs';
import { fileURLToPath } from 'node:url';
import { startControlCenter, resolveControlCenterStartup, controlCenterInstance, controlCenterWorkspace, controlCenterBuild, CONTROL_CENTER_HOST, CONTROL_CENTER_PORT } from '../workflow/tools/web/server.mjs';
import { launchControlCenter, probeControlCenter, inspectControlCenter, controlCenterPorts, discoverControlCenter, waitUntilReady, browserInvocation, requestLocal, LAUNCH_ERRORS } from '../workflow/tools/web/launcher.mjs';
const repo = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
  const base = path.join(repo, 'tests', 'runs', 'control-launcher'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'space 中文 '));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 40 }));
  return root;
}
const mockServices = { secrets: { redact: (text) => text } };
async function server(t, options) {
  const app = await startControlCenter({ port: 0, services: mockServices, ...options });
  t.after(async () => { app.server.closeAllConnections(); await new Promise((resolve) => app.server.close(resolve)); });
  return app;
}
test('shared bootstrap resolves official Local runtime/config from an explicit spaced Unicode root', async (t) => {
  const root = await fixture(t); await fs.mkdir(path.join(root, 'config'));
  await fs.writeFile(path.join(root, 'config', 'paperecho.config.json'), JSON.stringify({ schemaVersion: 6, mode: 'local', common: { projectRoot: root } }));
  const startup = await resolveControlCenterStartup({ root, env: {}, argv: ['--mode', 'local', '--output-root', 'local output 中文'] });
  assert.equal(startup.context.mode, 'local');
  assert.ok(startup.context.localRepository.root.startsWith(root));
  assert.equal(startup.context.localRepository.root, path.join(root, 'local output 中文'));
  assert.equal(CONTROL_CENTER_HOST, '127.0.0.1'); assert.equal(CONTROL_CENTER_PORT, 8765);
  const app = await server(t, startup);
  assert.equal(await probeControlCenter(app.url, controlCenterInstance(root, startup.context)), true);
  const ready = await requestLocal(`${app.url}/api/ready`);
  assert.equal(JSON.stringify(ready.json).includes(root), false); assert.equal(JSON.stringify(ready.json).includes('local output'), false);
});
test('already-running same instance opens once without spawn; another workspace is a legitimate other instance', async (t) => {
  const root = await fixture(t); const startup = { root, context: {} }; const app = await server(t, { root });
  let opened = 0;
  const result = await launchControlCenter({ root, port: app.server.address().port, resolveStartup: async () => startup, spawnImpl: () => assert.fail('duplicate child'), openBrowser: async (url) => { assert.equal(url, app.url); opened++; } });
  assert.equal(result.status, 'reused'); assert.equal(opened, 1);
  assert.equal(await inspectControlCenter(app.url, controlCenterInstance(`${root}-other`)), 'other');
});
test('a workbench admits one HTTP owner across ports and verifies the build before reuse', async t => {
  const root = await fixture(t);
  const results = await Promise.allSettled([0, 0].map(port =>
    startControlCenter({ root, port, services: mockServices })));
  const started = results.filter(result => result.status === 'fulfilled');
  try {
    assert.equal(started.length, 1);
    assert.match(results.find(result => result.status === 'rejected').reason.message, /WORKBENCH_ALREADY_RUNNING/);
    const [owner] = started.map(result => result.value);
    const build = await controlCenterBuild();
    const startup = { root, context: {} };
    const instance = controlCenterInstance(root);
    const workspace = controlCenterWorkspace(root);
    const expectedPort = owner.server.address().port === 8765 ? 8766 : 8765;
    const reused = await launchControlCenter({ root, port: expectedPort, resolveStartup: async () => startup,
      statusOnly: true, spawnImpl: () => assert.fail('duplicate child') });
    assert.deepEqual(reused, { status: 'ready', url: owner.url });
    assert.equal(await inspectControlCenter(owner.url, instance, undefined, workspace, build), 'same');
    for (const key of Object.keys(build)) {
      assert.equal(await inspectControlCenter(owner.url, instance, undefined, workspace, { ...build, [key]: 'different' }), 'changed');
    }
    const { status, json } = await requestLocal(owner.url + '/api/session',
      { headers: { 'X-PaperEcho-Resource-Build': '0'.repeat(64) } });
    assert.equal(status, 409);
    assert.equal(json.error, 'WORKBENCH_RESOURCE_CHANGED');
  } finally {
    await Promise.all(started.map(result => result.value.close()));
  }
  const fresh = await startControlCenter({ root, port: 0, services: mockServices });
  await fresh.close();
});

test('restore recovery can open the workbench while the protected workspace remains read-only', async t => {
  const base = await fixture(t), root = path.join(base,'protected');
  const transaction = restoreTransactionRoot(root);
  await fs.mkdir(root);
  await fs.mkdir(transaction);
  await fs.writeFile(path.join(transaction,'status.json'), JSON.stringify({
    owner:'paperecho-restore', schemaVersion:1, state:'PREPARED', operationId:randomUUID(),
    targetKey:restoreTargetKey(root),
  }));
  const app = await startControlCenter({ root, port:0, services:mockServices });
  try {
    assert.equal((await requestLocal(app.url+'/api/ready')).status,200);
    assert.deepEqual(await fs.readdir(root),[]);
    assert.deepEqual(await launchControlCenter({root,statusOnly:true,resolveStartup:async()=>({root,context:{}})}),
      {status:'ready',url:app.url});
    await assert.rejects(startControlCenter({root,port:0,services:mockServices}),/WORKBENCH_ALREADY_RUNNING/);
  } finally { await app.close(); }
  assert.deepEqual(await fs.readdir(root),[]);
});

test('startup opens browser only after readiness and spawns a detached shell-free shared bootstrap', async () => {
  const events = []; let attempts = 0; const child = new EventEmitter(); child.unref = () => events.push('unref');
  await launchControlCenter({ root: repo, argv: ['--mode', 'local'], resolveStartup: async () => ({ root: repo, context: {} }), probe: async () => events.includes('spawn') && ++attempts >= 3 ? 'same' : 'vacant',
    spawnImpl: (exe, args, options) => { assert.equal(exe, process.execPath); assert.match(args[0], /web[\\/]launcher\.mjs$/); assert.deepEqual(args.slice(1), ['--serve', '--port', '8765', '--mode', 'local']); assert.equal(options.detached, true); assert.equal(options.windowsHide, true); assert.equal(options.shell, false); assert.equal(options.cwd, repo); events.push('spawn'); queueMicrotask(() => child.emit('message', { ready: true })); return child; },
    openBrowser: async () => { assert.ok(attempts >= 3); events.push('open'); } });
  assert.deepEqual(events, ['spawn', 'unref', 'open']);
});
test('readiness timeout is bounded and does not open browser; only owned child is terminated', async () => {
  await assert.rejects(waitUntilReady(async () => false, { timeoutMs: 5, intervalMs: 1 }), /READY_TIMEOUT/);
  const child = new EventEmitter(); child.unref = () => {}; child.exitCode = null; let killed = 0; child.kill = () => killed++;
  await assert.rejects(launchControlCenter({ resolveStartup: async () => ({ root: repo, context: {} }), probe: async () => 'vacant', timeoutMs: 5, spawnImpl: () => child, openBrowser: () => assert.fail('not ready') }), /READY_TIMEOUT/);
  assert.equal(killed, 1);
});
test('wrong service, redirects, oversized response and unresponsive port are rejected', async (t) => {
  const wrong = http.createServer((req, res) => { if (req.url === '/hang') return; res.end('unrelated service'); });
  await new Promise((resolve) => wrong.listen(0, '127.0.0.1', resolve));
  t.after(async () => { wrong.closeAllConnections(); await new Promise((resolve) => wrong.close(resolve)); });
  const url = `http://127.0.0.1:${wrong.address().port}`;
  await assert.rejects(probeControlCenter(url, 'anything'), /PORT_OCCUPIED/);
  await assert.rejects(requestLocal(`${url}/hang`, { timeoutMs: 20 }), /LISTENER_TIMEOUT/);
  await assert.rejects(probeControlCenter(url, 'anything', async () => ({ status: 302, json: {} })), /PORT_OCCUPIED/);
  wrong.removeAllListeners('request'); wrong.on('request', (_req, res) => res.end('x'.repeat(5000)));
  await assert.rejects(requestLocal(url), /PORT_OCCUPIED/);
});

test('probe distinguishes vacant, same, other, malformed and unresponsive listeners', async () => {
  const instance = 'a'.repeat(64);
  const ready = { product: 'PaperEcho Control Center', protocol: 1, ready: true, instance };
  assert.equal(await inspectControlCenter('http://127.0.0.1:8765', instance, async () => { throw Object.assign(new Error(), { code: 'ECONNREFUSED' }); }), 'vacant');
  assert.equal(await inspectControlCenter('http://127.0.0.1:8765', instance, async () => { throw new Error('LISTENER_TIMEOUT'); }), 'unresponsive');
  for (const [data, expected] of [[ready, 'same'], [{ ...ready, instance: 'b'.repeat(64) }, 'other'], [{ ...ready, instance: '' }, 'foreign'], [{ ...ready, instance: 'fake' }, 'foreign'], [{ ...ready, protocol: 2 }, 'foreign'], [{ ...ready, ready: false }, 'foreign'], [{ ...ready, product: 'foreign' }, 'foreign']]) {
    assert.equal(await inspectControlCenter('http://127.0.0.1:8765', instance, async () => ({ status: 200, json: data })), expected);
  }
});

test('both workspace launch orders coexist, reopen correctly, and rediscover alternate after base becomes vacant', async () => {
  for (const reverse of [false, true]) {
    const roots = [`${repo}/tests/runs/synthetic-dev`, `${repo}/tests/runs/synthetic-production`];
    if (reverse) roots.reverse();
    const listeners = new Map(); const opened = []; let spawned = 0;
    const launch = root => launchControlCenter({ root, resolveStartup: async () => ({ root, context: {} }),
      probe: async (url, instance) => !listeners.has(url) ? 'vacant' : listeners.get(url) === instance ? 'same' : 'other',
      spawnImpl: (exe, args) => { spawned++; assert.equal(exe, process.execPath); const url = `http://127.0.0.1:${args[3]}`; listeners.set(url, controlCenterInstance(root)); const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('message', { ready: true })); return child; },
      openBrowser: async url => opened.push({ root, url, instance: listeners.get(url) }) });
    const first = await launch(roots[0]); const second = await launch(roots[1]);
    assert.equal(first.url, 'http://127.0.0.1:8765'); assert.notEqual(first.url, second.url);
    assert.equal(second.url, `http://127.0.0.1:${controlCenterPorts(controlCenterInstance(roots[1]))[1]}`);
    for (const root of roots) assert.equal((await launch(root)).status, 'reused');
    assert.equal(spawned, 2);
    assert.ok(opened.every(item => item.instance === controlCenterInstance(item.root)));
    listeners.delete(first.url);
    assert.equal((await launch(roots[1])).url, second.url);
    assert.equal(spawned, 2);
  }
});

test('deterministic discovery skips legitimate others and never skips foreign or ambiguous listeners', async () => {
  const root = repo; const ports = controlCenterPorts(controlCenterInstance(root));
  assert.equal(ports.length, 9); assert.deepEqual(ports, controlCenterPorts(controlCenterInstance(root)));
  assert.ok(ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535));
  let spawned = 0;
  const result = await launchControlCenter({ resolveStartup: async () => ({ root, context: {} }),
    probe: async url => [ports[0], ports[1]].some(port => url.endsWith(`:${port}`)) ? 'other' : spawned && url.endsWith(`:${ports[2]}`) ? 'same' : 'vacant',
    spawnImpl: (_exe, args) => { assert.equal(args[3], String(ports[2])); spawned++; const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('message', { ready: true })); return child; }, openBrowser: async () => {} });
  assert.equal(result.url, `http://127.0.0.1:${ports[2]}`);
  for (const blocked of ['foreign', 'unresponsive']) await assert.rejects(launchControlCenter({ resolveStartup: async () => ({ root, context: {} }), probe: async url => url.endsWith(':8765') ? 'other' : blocked, spawnImpl: () => assert.fail('foreign must not spawn'), openBrowser: () => assert.fail('foreign must not open') }), /PORT_OCCUPIED/);
  await assert.rejects(launchControlCenter({ resolveStartup: async () => ({ root, context: {} }), probe: async () => 'other', spawnImpl: () => assert.fail('exhausted') }), /PORT_OCCUPIED/);
});

test('browser failure reports the actual workspace URL after opening an alternate port', async () => {
  const root = repo;
  const ports = controlCenterPorts(controlCenterInstance(root, {}));
  const url = `http://127.0.0.1:${ports[1]}`;
  await assert.rejects(launchControlCenter({
    root,
    resolveStartup: async () => ({ root, context: {} }),
    probe: async candidate => candidate === url ? 'same' : 'other',
    openBrowser: async candidate => {
      assert.equal(candidate, url);
      throw new Error('BROWSER_FAILED');
    },
  }), { message: 'BROWSER_FAILED', workspaceUrl: url });
});

test('a bind race with another legitimate workspace rediscoveries the next candidate', async () => {
  let spawned = 0; let occupied = false;
  const ports = controlCenterPorts(controlCenterInstance(repo));
  const result = await launchControlCenter({ resolveStartup: async () => ({ root: repo, context: {} }),
    probe: async url => url.endsWith(':8765') && occupied ? 'other' : spawned === 2 && url.endsWith(`:${ports[1]}`) ? 'same' : 'vacant',
    spawnImpl: () => { spawned++; const child = new EventEmitter(); child.unref = () => {}; child.exitCode = spawned === 1 ? 5 : null; queueMicrotask(() => { if (spawned === 1) { occupied = true; child.emit('message', { error: 'EADDRINUSE' }); } else child.emit('message', { ready: true }); }); return child; }, openBrowser: async () => {} });
  assert.equal(spawned, 2); assert.equal(result.url, `http://127.0.0.1:${ports[1]}`);
});

test('real concurrent launchers bind one server and stop discovery affects only their own workspace', async (t) => {
  const roots = [await fixture(t), await fixture(t)];
  const env = { ...process.env, PAPERECHO_SKIP_DOTENV: '1' };
  for (const root of roots) {
    await fs.mkdir(path.join(root, 'config'));
    await fs.writeFile(path.join(root, 'config', 'paperecho.config.json'), JSON.stringify({ schemaVersion: 6, mode: 'local', common: { projectRoot: root } }));
  }
  const listener = http.createServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const options = root => ({ root, env, port, openBrowser: async () => {}, timeoutMs: 10000 });
  t.after(async () => { for (const root of roots) await launchControlCenter({ ...options(root), stop: true }).catch(() => {}); });
  const results = await Promise.all([launchControlCenter(options(roots[0])), launchControlCenter(options(roots[0]))]);
  assert.equal(results[0].url, results[1].url);
  assert.deepEqual(results.map(item => item.status).sort(), ['reused', 'started']);
  const other = await launchControlCenter(options(roots[1]));
  assert.notEqual(other.url, results[0].url);
  const instances = await Promise.all(roots.map(async root => { const startup = await resolveControlCenterStartup({ root, env }); return controlCenterInstance(root, startup.context); }));
  assert.equal(await inspectControlCenter(results[0].url, instances[0]), 'same');
  assert.equal(await inspectControlCenter(other.url, instances[1]), 'same');
  assert.equal((await launchControlCenter(options(roots[0]))).url, results[0].url);
  assert.equal((await launchControlCenter(options(roots[1]))).url, other.url);
  assert.equal((await launchControlCenter({ ...options(roots[0]), stop: true })).status, 'stopping');
  await waitUntilReady(async () => await inspectControlCenter(results[0].url, instances[0]) === 'vacant', { timeoutMs: 2000, intervalMs: 10 });
  assert.equal(await inspectControlCenter(other.url, instances[1]), 'same');
  assert.equal((await launchControlCenter(options(roots[1]))).url, other.url);
  assert.equal((await launchControlCenter({ ...options(roots[1]), stop: true })).status, 'stopping');
  await waitUntilReady(async () => await inspectControlCenter(other.url, instances[1]) === 'vacant', { timeoutMs: 2000, intervalMs: 10 });
  const source = await fs.readFile(new URL('../workflow/tools/web/launcher.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /taskkill|process\.kill|Stop-Process|killall/);
  assert.doesNotMatch(LAUNCH_ERRORS.BROWSER_FAILED[1], /8765/);
});
test('readiness retains Host/CORS boundary; shutdown requires existing session, Origin and CSRF', async (t) => {
  const root = await fixture(t); const app = await server(t, { root });
  assert.equal((await requestLocal(`${app.url}/api/ready`, { headers: { Host: 'evil.test' } })).status, 403);
  assert.equal((await requestLocal(`${app.url}/api/ready`)).headers['access-control-allow-origin'], undefined);
  assert.equal((await requestLocal(`${app.url}/api/shutdown`, { method: 'POST', body: '{}' })).status, 403);
  const session = await requestLocal(`${app.url}/api/session`); const cookie = session.headers['set-cookie'][0].split(';')[0];
  const headers = { Cookie: cookie, 'Content-Type': 'application/json', Origin: app.url, 'X-CSRF-Token': session.json.token };
  assert.equal((await requestLocal(`${app.url}/api/shutdown`, { method: 'POST', headers: { ...headers, Origin: 'http://evil.test' }, body: '{}' })).status, 403);
  assert.equal((await requestLocal(`${app.url}/api/shutdown`, { method: 'POST', headers: { ...headers, 'X-CSRF-Token': 'wrong' }, body: '{}' })).status, 403);
  const result = await launchControlCenter({ root, stop: true, port: app.server.address().port, resolveStartup: async () => ({ root, context: {} }), openBrowser: () => assert.fail('stop must not open') });
  assert.equal(result.status, 'stopping');
  await waitUntilReady(async () => !(await probeControlCenter(app.url, controlCenterInstance(root))), { timeoutMs: 1000, intervalMs: 10 });
});
test('default-browser commands are fixed argv, never a browser-controlled shell or URL scheme', () => {
  assert.deepEqual(browserInvocation('http://127.0.0.1:8765', 'darwin'), { command: '/usr/bin/open', args: ['http://127.0.0.1:8765'] });
  const win = browserInvocation('http://127.0.0.1:8765', 'win32', { SystemRoot: 'C:\\Windows' });
  assert.match(win.command, /rundll32\.exe$/); assert.deepEqual(win.args, ['url.dll,FileProtocolHandler', 'http://127.0.0.1:8765']);
  for (const url of ['file:///tmp', 'http://evil.test', 'http://127.0.0.1:8765/?exec=x', 'http://user:pass@127.0.0.1:8765', 'javascript:alert(1)']) assert.throws(() => browserInvocation(url), /BROWSER_FAILED/);
});
test('Windows and macOS wrappers use their own path, fixed arguments and shared owner; no bundled runtime', async () => {
  const read = (file) => fs.readFile(path.join(repo, file), 'utf8');
  const source = await read('workflow/tools/web/launcher-windows/PaperEchoLauncher.cs'); const cmd = await read('PaperEcho.cmd'); const mac = await read('PaperEcho.app/Contents/MacOS/PaperEcho'); const plist = await read('PaperEcho.app/Contents/Info.plist');
  const ico = await fs.readFile(path.join(repo, 'workflow/tools/branding/PaperEcho.ico')); const icns = await fs.readFile(path.join(repo, 'workflow/tools/branding/PaperEcho.icns')); const bundledIcns = await fs.readFile(path.join(repo, 'PaperEcho.app/Contents/Resources/PaperEcho.icns'));
  // Historical EXE migration invariant: the retired VBS entry must not return.
  await assert.rejects(fs.access(path.join(repo, 'PaperEcho.vbs')), { code: 'ENOENT' });
  assert.ok((await fs.stat(path.join(repo, 'PaperEcho.exe'))).size > 0);
  assert.match(source, /AppDomain.CurrentDomain.BaseDirectory/);
  assert.match(source, /Path.Combine\(root, "workflow", "tools", "web", "launcher.mjs"\)/);
  assert.match(source, /args.Length != 0/); assert.match(source, /UseShellExecute = false/);
  assert.match(source, /CreateNoWindow = true/); assert.match(source, /WorkingDirectory = root/);
  assert.match(source, /child.WaitForExit\(\)/); assert.match(source, /MessageBox.Show/);
  assert.match(source, /Path.IsPathRooted/); assert.match(source, /Environment.GetEnvironmentVariable\("PATH"\)/);
  assert.doesNotMatch(source, /powershell\.exe|cmd\.exe|wscript|cscript|mshta|8765|HttpClient|Process.Start\("/i);
  const build = await read('workflow/tools/web/launcher-windows/build.ps1');
  assert.match(build, /\/target:winexe/); assert.match(build, /csc\.exe/);
  assert.match(build, /\/win32icon:\$icon/); assert.match(build, /workflow\/tools\/branding\/PaperEcho\.ico/);
  assert.match(build, /LASTEXITCODE -ne 0/); assert.match(build, /finally/);
  assert.doesNotMatch(build, /Invoke-WebRequest|ExecutionPolicy|Start-BitsTransfer|winget/i);
  assert.match(cmd, /%~dp0/); assert.doesNotMatch(cmd, /%\*/); assert.match(cmd, /--stop/);
  assert.ok(mac.startsWith('#!/bin/sh\n')); assert.doesNotMatch(mac, /\r|C:\\|GaoChen/); assert.match(mac, /launcher\.mjs/); assert.match(mac, /command -v node/); assert.match(mac, /osascript/);
  assert.doesNotMatch(mac, /8765/);
  assert.match(plist, /CFBundleExecutable<\/key><string>PaperEcho<\/string>/); assert.match(plist, /CFBundleIconFile<\/key><string>PaperEcho\.icns<\/string>/); assert.match(plist, /LSUIElement<\/key><true\/>/);
  assert.equal(ico.readUInt16LE(0), 0); assert.equal(ico.readUInt16LE(2), 1); assert.equal(ico.readUInt16LE(4), 7); assert.deepEqual([...Array(7)].map((_, index) => ico[6 + index * 16] || 256), [16, 24, 32, 48, 64, 128, 256]);
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns'); assert.equal(icns.readUInt32BE(4), icns.length); assert.deepEqual(icns, bundledIcns); for (const type of ['icp4', 'icp5', 'icp6', 'ic07', 'ic08', 'ic09', 'ic10']) assert.ok(icns.includes(Buffer.from(type)));
  const iconBuilder = await read('workflow/tools/branding/build-desktop-icons.mjs'); assert.match(iconBuilder, /paperecho-mark\.svg/); assert.match(iconBuilder, /\[16, 24, 32, 48, 64, 128, 256, 512, 1024\]/);
  assert.match(await read('PaperEcho.command'), /exec "\$repo_root\/PaperEcho\.app\/Contents\/MacOS\/PaperEcho"/);
  assert.match(LAUNCH_ERRORS.RUNTIME_REQUIRED[1], /Node\.js 24 或 26 LTS/);
});

test('listener is starting until initialization completes and failed initialization releases the port', async t => {
  const root = await fixture(t);
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let release, entered;
  const initialized = new Promise(resolve => entered = resolve);
  const latch = new Promise(resolve => release = resolve);
  const services = { secrets: { redact: text => text }, automation: { async reconcile() { entered(); await latch; } } };
  const pending = startControlCenter({ root, port, services });
  t.after(async () => { release(); const running = await pending; if (running.server.listening) await new Promise(resolve => running.server.close(resolve)); });
  await initialized;
  const url = `http://127.0.0.1:${port}`, instance = controlCenterInstance(root);
  assert.equal((await requestLocal(url + '/api/session')).status, 503);
  assert.equal(await inspectControlCenter(url, instance), 'starting');
  assert.equal((await discoverControlCenter([port], instance, inspectControlCenter, { wait: false })).status, 'starting');
  release();
  const running = await pending;
  assert.equal((await discoverControlCenter([port], instance)).status, 'same');
  await new Promise(resolve => running.server.close(resolve));
  const failing = startControlCenter({ root, port, services: { ...services, automation: {
    async reconcile() { throw new Error('INITIALIZATION_FAILED'); },
  } } });
  await assert.rejects(failing, /INITIALIZATION_FAILED/);
  assert.equal(await inspectControlCenter(url, instance), "vacant");
});

test('owned detached launcher may stop its workspace after a runtime configuration change', async t => {
  const root = await fixture(t);
  const previous = { mode:'local', userDataRoot:root };
  const app = await server(t, { root, context:previous });
  const port = app.server.address().port;
  const options = { root, port, resolveStartup: async () => ({ root, context:{ ...previous, mode:'web' } }) };
  await assert.rejects(launchControlCenter({ ...options, openBrowser: () => assert.fail('outdated runtime') }), /WORKBENCH_RESTART_REQUIRED/);
  assert.equal((await launchControlCenter({ ...options, stop:true })).status, 'stopping');
  await waitUntilReady(async () => (await inspectControlCenter(app.url, controlCenterInstance(root, previous))) === 'vacant',
    { timeoutMs:1000, intervalMs:10 });
});
