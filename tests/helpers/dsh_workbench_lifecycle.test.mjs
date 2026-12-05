import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isolatedFixture } from './isolated_runtime_fixture.mjs';
import { startBrowserWorkbench } from '../../desktop/browser-workbench/start.mjs';
import { createEmbedOwner } from '../../workflow/tools/web/workbench_embed.mjs';
import { connectPairedWorkbench, createWorkbenchPairing, WORKBENCH_PAIR_ROUTE } from '../../workflow/tools/web/workbench_pairing.mjs';
import { controlCenterOwner, startControlCenter } from '../../workflow/tools/web/server.mjs';

test('a reused HTTP owner survives disposal and a dead owner can be replaced', async t => {
  const fixture = isolatedFixture(t);
  const data = path.join(fixture.root, 'workspace');
  const env = { ...fixture.env, PAPERECHO_LAYOUT:'installed', PAPERECHO_DATA_ROOT:data, PAPERECHO_APPLICATION_ROOT:path.join(fixture.root,'program') };
  const module = pathToFileURL(path.resolve('desktop/browser-workbench/start.mjs')).href;
  const origin = 'http://127.0.0.1:51879';
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startBrowserWorkbench } from ${JSON.stringify(module)};
    const app = await startBrowserWorkbench({ port:0,pairOrigin:${JSON.stringify(origin)} });
    console.log(JSON.stringify({ ...app.identity,code:app.invitePairing() }));
  `], { env });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic += chunk; });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exit; });
  const output = createInterface({ input:child.stdout });
  const first = await Promise.race([once(output, 'line').then(([line]) => JSON.parse(line)),
    exit.then(() => { throw new Error('isolated owner exited before readiness: ' + diagnostic); })]);
  output.close();
  const reused = await startBrowserWorkbench({ port:0, env });
  assert.equal(reused.owned, false);
  const actual = await fetch(reused.url + '/api/ready').then(r => r.json());
  assert.equal(actual.pid, child.pid);
  assert.equal(actual.generation, first.generation);
  assert.equal(actual.workspace, first.workspace);
  const pairing = { url:reused.url,generation:actual.generation,origin,code:first.code };
  const anonymous = await fetch(reused.url+WORKBENCH_PAIR_ROUTE,{method:'POST',
    headers:{'Content-Type':'application/json','X-PaperEcho-Owner-Bridge':'1',Origin:origin},body:'{}'});
  assert.equal(anonymous.status,403);
  await assert.rejects(connectPairedWorkbench({...pairing,code:'f'.repeat(64)}),/WORKBENCH_PAIR_REJECTED/);
  await assert.rejects(connectPairedWorkbench({...pairing,origin:'http://127.0.0.1:51880'}),/WORKBENCH_PAIR_REJECTED/);
  const paired=await connectPairedWorkbench(pairing);
  await assert.rejects(connectPairedWorkbench(pairing),/WORKBENCH_PAIR_REJECTED/);
  const ticket=await paired.issueEmbed(origin);
  const frame=await fetch(ticket.url,{headers:{'Sec-Fetch-Dest':'iframe',Referer:origin+'/' }});
  assert.equal(frame.status,200);
  assert.match(frame.headers.get('content-security-policy'), /frame-ancestors http:\/\/127\.0\.0\.1:51879/);
  const scope=(await frame.text()).match(/name="paperecho-embed-session" content="([a-f0-9]{64})"/)?.[1];
  assert.ok(scope);
  const query=()=>fetch(reused.url+'/api/session',{headers:{'X-PaperEcho-Embed-Session':scope}});
  assert.equal((await query()).status,200);
  await paired.closePair();
  assert.equal((await query()).status,403);
  await assert.rejects(paired.issueEmbed(origin),/WORKBENCH_PAIR_REJECTED/);
  await reused.close();
  assert.equal((await fetch(reused.url + '/api/ready').then(r => r.json())).generation, first.generation);
  child.kill('SIGKILL');
  await exit;
  await wait(3100); // The dead owner's lease must expire before safe takeover.
  const replacement = await startBrowserWorkbench({ port:0, env });
  try {
    assert.equal(replacement.owned, true);
    assert.notEqual(replacement.identity.generation, first.generation);
    assert.equal(replacement.identity.workspace, first.workspace);
  } finally { await replacement.finish(); }
  assert.equal(await controlCenterOwner(data), null);
});

test('closing owned HTTP drains an admitted Runner and background writes before releasing ownership', async t => {
  const fixture = isolatedFixture(t);
  const data = path.join(fixture.root, 'workspace');
  const runner = Promise.withResolvers();
  const writer = Promise.withResolvers();
  let accepted = false;
  const services = {
    secrets:{ redact:text=>text },
    manualRun:{ start() { accepted = true; this.job = runner.promise; return { status:'running' }; } },
    zoteroSync:{ active:true, request() {}, stop() { void writer.promise.then(() => { this.active = false; }); } },
  };
  const app = await startControlCenter({ root:data, port:0, services });
  t.after(async () => { runner.resolve(); writer.resolve(); await app.finish(); });
  const session = await fetch(app.url + '/api/session');
  const { token } = await session.json();
  const started = await fetch(app.url + '/api/run', { method:'POST', headers:{
    Cookie:session.headers.get('set-cookie').split(';')[0], Origin:app.url,
    'X-CSRF-Token':token, 'Content-Type':'application/json',
  }, body:'{}' });
  assert.equal(started.status, 202);
  assert.equal(accepted,true);
  let closed = false;
  const finished = app.finish().then(() => { closed = true; });
  assert.equal(app.server.listening,false);
  assert.equal((await controlCenterOwner(data)).generation, app.identity.generation);
  runner.resolve();
  assert.equal((await controlCenterOwner(data)).generation, app.identity.generation);
  assert.equal(closed,false);
  writer.resolve();
  await finished;
  assert.equal(await controlCenterOwner(data),null);
});


test('an abruptly disconnected host loses frame access when its heartbeat expires', () => {
  let now=0;
  const origin='http://127.0.0.1:51879', generation='a'.repeat(32), nonce='b'.repeat(64);
  const embed=createEmbedOwner([origin],()=>now);
  const pairing=createWorkbenchPairing({origin,generation,embed,clock:()=>now});
  const code=pairing.invite();
  const proof=createHmac('sha256', Buffer.from(code,'hex'))
    .update(JSON.stringify(['connect',generation,origin,nonce])).digest('hex');
  const {token}=pairing.request({action:'connect',origin,generation,nonce,proof});
  const {path:ticket}=pairing.request({action:'issue',origin,generation,token});
  const frame=embed.redeem(ticket.split('/').at(-1),{'sec-fetch-dest':'iframe',referer:origin+'/'});
  assert.ok(embed.session(frame.session));
  now+=40_000;
  assert.ok(pairing.request({action:'renew',origin,generation,token}));
  now+=44_000;
  pairing.prune();
  assert.ok(embed.session(frame.session));
  now+=1_001;
  pairing.prune();
  assert.equal(embed.session(frame.session),null);
  assert.equal(pairing.request({action:'issue',origin,generation,token}),null);
});
