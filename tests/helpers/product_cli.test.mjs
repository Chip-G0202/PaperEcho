import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cliMain } from '../../workflow/tools/runner/cli.mjs';

const cli = path.resolve('workflow/tools/runner/cli.mjs');
const execute = promisify(execFile);
const sink = () => { let text = ''; return { write: value => { text += value; }, json: () => JSON.parse(text) }; };

test('the product CLI fixes all three modes and delegates only an explicit action', async () => {
  const calls = [];
  const stderr = sink();
  const options = { stderr, launch: async invocation => { calls.push(invocation); return 6; } };
  assert.equal(await cliMain(['check', '--mode', 'desktop'], options), 6);
  assert.equal(await cliMain(['run', '--profile', 'complete', '--mode=web'], options), 6);
  assert.equal(await cliMain(['resume', 'run-fixture', '--mode', 'local'], options), 6);
  assert.deepEqual(calls.map(({ mode, argv }) => ({ mode, argv })), [
    { mode: 'desktop', argv: ['--check'] },
    { mode: 'web', argv: ['--run', '--profile', 'complete'] },
    { mode: 'local', argv: ['--run', '--resume', 'run-fixture'] },
  ]);
  for (const args of [
    ['run'], ['check', '--mode', 'local', '--mode=web'], ['check', '--mode', 'local', '--run'],
    ['resume', '../untrusted', '--mode', 'local'], ['run', '--mode', 'web', '--upgrade-execute'],
  ]) assert.equal(await cliMain(args, options), 2);
  assert.equal(calls.length, 3);
});

test('version reports the software package version without preparing runtime data', async () => {
  const stdout = sink();
  const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
  assert.equal(await cliMain(['version'], { stdout }), 0);
  assert.deepEqual(stdout.json(), { schemaVersion: 1, type: 'version', version: pkg.version });
});

test('actual CLI stops on config mode conflict and the owned workbench survives CLI exit', async t => {
  const base = path.resolve('tests/runs/product-cli');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'fixture-'));
  const port = await new Promise((resolve, reject) => {
    const reservation = net.createServer();
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', () => {
      const { port } = reservation.address();
      reservation.close(() => resolve(port));
    });
  });
  const app = path.join(root, 'app');
  const data = path.join(root, 'data');
  const config = path.join(data, 'config/paperecho.config.json');
  await fs.mkdir(app);
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(path.join(data, 'input.json'), '[]');
  await fs.writeFile(config, JSON.stringify({
    schemaVersion: 6, mode: 'local', local: { enabled: true, input: '../input.json', outputRoot: '../local' },
    common: { projectRoot: '..', radar: { enabled: false }, email: { enabled: false } },
  }));
  const env = { ...process.env, PAPERECHO_APPLICATION_ROOT: app, PAPERECHO_LAYOUT: 'installed',
    PAPERECHO_DATA_ROOT: data, PAPERECHO_SKIP_DOTENV: '1' };
  const run = (...args) => execute(process.execPath, [cli, ...args], { env, timeout: 20000 });
  const serverArgs = ['--port', String(port)];
  t.after(async () => {
    const status = JSON.parse((await run('status', ...serverArgs)).stdout);
    if (status.status === 'ready') {
      await run('workbench', '--stop', ...serverArgs);
      for (let attempt = 0; ; attempt++) {
        const next = JSON.parse((await run('status', ...serverArgs)).stdout);
        if (next.status === 'not_running') break;
        assert.ok(attempt < 10, 'owned workbench did not exit');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    await fs.rm(root, { recursive: true });
  });
  const checked = await run('check', '--mode', 'local', '--config', config);
  assert.equal(checked.stdout.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).find(row => row.type === 'preflight').canRun, true);
  await assert.rejects(run('check', '--mode', 'web', '--config', config), error => error.code === 2 && /MODE_CONFLICT/.test(error.stderr));
  const status = await run('status', ...serverArgs);
  assert.equal(JSON.parse(status.stdout).status, 'not_running');
  const started = JSON.parse((await run('workbench', '--no-open', ...serverArgs)).stdout);
  assert.equal(started.status, 'started');
  const ready = JSON.parse((await run('status', ...serverArgs)).stdout);
  assert.deepEqual(ready, { schemaVersion: 1, type: 'workbench', status: 'ready', url: started.url });
  const reused = JSON.parse((await run('workbench', '--no-open', ...serverArgs)).stdout);
  assert.equal(reused.url, started.url);
  assert.equal(reused.status, 'reused');
  assert.equal((await fetch(started.url + '/api/ready')).status, 200);
});
