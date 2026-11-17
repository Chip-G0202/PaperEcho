import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { trustedFirstRunFrame, selectFirstRunDirectory } from '../../desktop/electron-poc/shell.mjs';
import * as owner from '../../workflow/tools/lib/startup_location.mjs';
import { resolveRuntimePaths, prepareRuntimePaths } from '../../workflow/tools/lib/runtime_config.mjs';
import vm from 'node:vm';

async function fixture(t) {
  const base = path.resolve('tests/runs/first-run-directory'); await fs.mkdir(base, { recursive: true });
  assert.equal(await fs.realpath(base), base, 'test base must not redirect outside the workspace');
  const root = await fs.mkdtemp(path.join(base, '选择 空间-'));
  const assertOwned = value => {
    const relative = path.relative(root, value);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'fixture path must stay inside its own directory');
  };
  t.after(async () => {
    assert.equal(await fs.realpath(root), root, 'cleanup must not follow a redirected fixture');
    assert.equal(path.dirname(root), base);
    await fs.rm(root, { recursive: true, force: true });
  });
  const applicationRoot = path.join(root, 'program'), target = path.join(root, '中文 数据');
  await fs.mkdir(applicationRoot); await fs.mkdir(target);
  const env = { LOCALAPPDATA: path.join(root, 'profile') };
  // LOCALAPPDATA alone does not isolate macOS: its installed layout uses homeDir.
  const preparePaths = env => {
    const paths = resolveRuntimePaths({ applicationRoot, env, homeDir: path.join(root, 'home'), platform: process.platform === 'win32' ? 'win32' : 'darwin' });
    for (const value of Object.values(paths)) if (typeof value === 'string' && path.isAbsolute(value)) assertOwned(value);
    return prepareRuntimePaths(paths);
  };
  const paths = preparePaths({ ...env, PAPERECHO_LAYOUT: 'installed', PAPERECHO_WORKSPACE_ID: 'default' });
  assertOwned(owner.startupLocationFile(env));
  let restarts = 0, dialogs = 0;
  const options = { paths, env, owner, choose: async () => { dialogs++; return { canceled: false, filePaths: [target] }; }, confirm: async () => true, restart: async () => { restarts++; } };
  return { ...options, target, preparePaths, run: overrides => selectFirstRunDirectory({ ...options, ...overrides }), count: () => ({ restarts, dialogs }), record: owner.startupLocationFile(env) };
}
test('native bridge accepts only the actual main frame at its authenticated setup document', () => {
  const frame = { url: 'http://127.0.0.1:8765/#setup' }, contents = { mainFrame: frame };
  assert.equal(trustedFirstRunFrame({ sender: contents, senderFrame: frame }, contents, 'http://127.0.0.1:8765'), true);
  for (const url of ['http://elsewhere/#setup', 'http://127.0.0.1:8765/?x=1#setup', 'http://127.0.0.1:8765/#settings']) {
    frame.url = url; assert.equal(trustedFirstRunFrame({ sender: contents, senderFrame: frame }, contents, 'http://127.0.0.1:8765'), false);
  }
  frame.url = 'http://127.0.0.1:8765/#setup';
  assert.equal(trustedFirstRunFrame({ sender: contents, senderFrame: { ...frame } }, contents, 'http://127.0.0.1:8765'), false);
});
test('native picker cancel and confirmation cancel never save or restart', async t => {
  const f = await fixture(t);
  assert.equal((await f.run({ choose: async () => ({ canceled: true, filePaths: [] }) })).status, 'cancelled');
  assert.equal((await f.run({ confirm: async () => false })).status, 'cancelled');
  await assert.rejects(fs.access(f.record)); assert.equal(f.count().restarts, 0);
  assert.deepEqual(await fs.readdir(f.target), []);
});
test('only persisted Phase A selection permits restart; cold resolution uses the selected directory', async t => {
  const f = await fixture(t);
  const result = await f.run({ restart: async () => {
    const env = await owner.resolveStartupEnvironment({ applicationRoot: f.paths.applicationRoot, env: f.env, platform: 'win32' });
    assert.equal(env.PAPERECHO_DATA_ROOT, f.target);
  } });
  assert.equal(result.status, 'restarting'); assert.notEqual(result.status, 'ready');
  const fresh = await owner.resolveStartupEnvironment({ applicationRoot: f.paths.applicationRoot, env: f.env, platform: 'win32' });
  const active = f.preparePaths({ ...fresh, PAPERECHO_LAYOUT: 'installed' });
  assert.equal(active.userDataRoot, f.target); await fs.writeFile(active.configPath, '{}');
  await assert.rejects(fs.access(f.paths.configPath));
});
test('existing business state and explicit Portable never reach the native picker', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.paths.userDataRoot, '.env'), 'DUMMY=preserved', { flag: 'wx' });
  await assert.rejects(f.run(), /STARTUP_DATA_PRESENT/);
  await assert.rejects(f.run({ env: { ...f.env, PAPERECHO_LAYOUT: 'portable' } }), /STARTUP_SELECTION_UNAVAILABLE/);
  assert.deepEqual(f.count(), { restarts: 0, dialogs: 0 });
  assert.equal(await fs.readFile(path.join(f.paths.userDataRoot, '.env'), 'utf8'), 'DUMMY=preserved');
});
test('nonempty and invalid selected targets retain data and never restart', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.target, 'research'), 'preserved');
  for (const target of [f.target, 'relative', f.paths.applicationRoot]) {
    await assert.rejects(f.run({ choose: async () => ({ canceled: false, filePaths: [target] }) }));
  }
  assert.equal(f.count().restarts, 0); await assert.rejects(fs.access(f.record));
  assert.equal(await fs.readFile(path.join(f.target, 'research'), 'utf8'), 'preserved');
});
test('save permission failure never restarts or activates a partial record', async t => {
  const f = await fixture(t);
  const failingOwner = { ...owner, saveFirstRunLocation: options => owner.saveFirstRunLocation({ ...options, atomicOptions: { renameImpl: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }, renameAttempts: 1 } }) };
  await assert.rejects(f.run({ owner: failingOwner }), /denied/);
  assert.equal(f.count().restarts, 0); await assert.rejects(fs.access(f.record));
  assert.deepEqual(await fs.readdir(f.target), []);
});
test('restart failure reports restart-required, retains record and old root, and never reports Ready', async t => {
  const f = await fixture(t);
  const before = await fs.readdir(f.paths.userDataRoot);
  const result = await f.run({ restart: async () => { throw new Error('cannot restart'); } });
  assert.deepEqual(result, { status: 'restart-required', error: 'STARTUP_RESTART_REQUIRED' });
  assert.deepEqual(await fs.readdir(f.paths.userDataRoot), before);
  assert.equal(JSON.parse(await fs.readFile(f.record, 'utf8')).dataRoot, f.target);
});
test('preload exposes no caller-chosen paths, generic IPC or Node API and packaged integrity covers it', async () => {
  const preload = await fs.readFile('desktop/electron-poc/preload.cjs', 'utf8');
  assert.match(preload, /status: \(\) => ipcRenderer.invoke\('first-run-directory', 'status'\)/);
  assert.match(preload, /choose: \(\) => ipcRenderer.invoke\('first-run-directory', 'choose'\)/);
  assert.equal(preload.includes('node:fs'), false);
  for (const file of ['package-win.mjs', 'release.mjs', 'package-policy.mjs']) assert.match(await fs.readFile(path.join('desktop/electron-poc', file), 'utf8'), /preload.cjs/);
});
test('Wizard blocks competing edits while selecting, restores cancel/error state and never unlocks after save', async () => {
  const script = await fs.readFile('workflow/tools/web/static/app.js', 'utf8');
  const start = script.indexOf("const choose = button('选择数据目录…'");
  const end = script.indexOf('section.append(choose, notice);', start);
  const messagesStart = script.indexOf('const errorMessages = '), messagesEnd = script.indexOf(';\n', messagesStart);
  assert.ok(start >= 0 && end > start && messagesStart >= 0 && messagesEnd > messagesStart);
  const handler = script.slice(messagesStart, messagesEnd + 1) + '\n' + script.slice(start, end) + '\nchoose;';
  for (const result of [{ status: 'cancelled' }, { error: 'STARTUP_TARGET_NOT_EMPTY' }, { status: 'restarting' }, { status: 'restart-required' }, { rejected: true }]) {
    let finish, reject; const next = { disabled: false }, protectedButton = { disabled: true }, notice = { textContent: '' };
    const controls = [next, protectedButton], anchor = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
    const section = { children: [], replaceChildren(...nodes) { this.children = [...nodes]; } };
    const choose = vm.runInNewContext(handler, { document: { querySelectorAll: selector => {
      assert.ok(['button,input,select,textarea', 'button,input,select,textarea,a'].includes(selector));
      return selector.endsWith(',a') ? [...controls, anchor] : controls;
    } }, notice, section,
      window: { paperEchoFirstRun: { choose: () => new Promise((resolve, fail) => { finish = resolve; reject = fail; }) } },
      button: (_name, run) => ({ run, disabled: false }), el: (tag, text) => ({ tagName: tag.toUpperCase(), textContent: text }) });
    controls.push(choose); section.children.push(choose, notice);
    const operation = choose.run();
    assert.equal(next.disabled, true); assert.equal(choose.disabled, true);
    if (result.rejected) reject(new Error('fixture picker failure')); else finish(result);
    await operation;
    const saved = ['restarting', 'restart-required'].includes(result.status), locked = saved || Boolean(result.rejected);
    assert.equal(next.disabled, locked); assert.equal(choose.disabled, locked);
    assert.equal(protectedButton.disabled, true);
    assert.equal(anchor.attributes['aria-disabled'], saved ? 'true' : undefined);
    if (result.rejected) {
      assert.deepEqual(section.children.map(node => node.tagName), ['H2', 'P']);
      assert.equal(section.children[0].textContent, '需要重新启动');
      assert.match(section.children[1].textContent, /不要重复保存/);
    } else {
      assert.deepEqual(section.children, [choose, notice]);
      assert.match(notice.textContent, result.status === 'cancelled' ? /已取消/ : saved ? /位置已保存/ : /目录未切换/);
    }
    assert.equal(String(notice.textContent).includes('Ready'), false);
  }
});
