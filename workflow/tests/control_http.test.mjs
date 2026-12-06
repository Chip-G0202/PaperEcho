import test from 'node:test';
import '../../tests/control_launcher.test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startControlCenter, MAX_BODY_BYTES, safeLink } from '../tools/web/server.mjs';
import { readUpdateBuild } from '../tools/web/update_check.mjs';
import { createControlServices } from '../tools/lib/control_application_services.mjs';
import { createRunRecoveryCoordinator } from '../tools/recovery/run_recovery.mjs';
import { finalizePendingPaperReview } from '../tools/lib/pending_paper_review.mjs';
import { ruleSuggestionsLogPath } from '../tools/lib/screening_standards_paths.mjs';
import { RuleSuggestionService } from '../tools/lib/control_rule_suggestion_service.mjs';
const base = process.env.PAPERECHO_CONTROL_TEST_TMP || fileURLToPath(new URL('./.control-test-tmp/', import.meta.url));
const mockLlm = async () => ({ rules_added: ['优先关注中文机制研究'], rules_deleted: [], rules_changed: [], keywords_added: { required: [], optional: [], negative: [] }, keywords_removed: [], negative_keywords_added: [], unmapped_feedback: [] });
async function setup(t, count = 0, options = {}) {
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'http-'));
  const reviewRoot = path.join(root, 'review_results', '文献评价');
  const pipeline = path.join(root, 'review_results', 'pipeline', 'fixture');
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  await write(path.join(root, 'config', 'paperecho.config.json'), { schemaVersion: 6, mode: 'desktop',
    pubmed: { keyword_groups: { required: ['test'], optional: [], negative: [] } },
    translation: { model: 'mock', temperature: 0 }, rss: { sources: [] } });
  await write(path.join(reviewRoot, 'screening_standards.md'), '# 标准\n\n## 优先关注\n\n* 基线\n\n## 相对降权\n');
  await write(path.join(reviewRoot, 'runs', 'weekly-1', 'run_group.json'), { schemaVersion: 1, runId: 'weekly-1', pipelineMode: 'desktop', feedbackContractVersion: 1, startedAt: '2026-09-12T05:00:00Z', status: 'completed', artifacts: [{ kind: 'pipeline', rootKey: 'research', path: 'pipeline/fixture' }, { kind: 'weekly_export', rootKey: 'review', path: 'week/day' }] });
  const items = Array.from({ length: count }, (_, i) => ({ title: `${i}: 中文 <img src=x onerror=alert(1)> ${'长标题'.repeat(i === 0 ? 1000 : 1)}`, doi: i % 2 ? '' : `10.1234/item-${i}`, pmid: String(12345 + i), grade: 'B', rule_grade:'B', semantic_grade:'B', source_channel: 'RSS', authors: ['作者 <script>'], journal: '期刊', needs_human_review: i === 0 }));
  await write(path.join(pipeline, 'run_report.json'), { steps: { med_weekly_synthesis: { completed: true } } });
  await write(path.join(pipeline, 'desktop_daily_review_source.json'), { triaged: items });
  await write(path.join(pipeline, 'zotero_writeback_summary.json'), { writeback_items: items.map((item, i) => ({ ...item, itemKey: `KEY${i}` })) });
  let llmCalls = 0;
  const services = createControlServices({ root, reviewRoot, env: { SMTP_PASS: 'fixture-private-key' }, llmClient: async (...args) => { llmCalls++; return mockLlm(...args); } });
  const running = await startControlCenter({ root, port: 0, services, ...options });
  t.after(async () => { running.server.closeAllConnections(); await new Promise((resolve) => running.server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
  const url = new URL(running.url);
  const request = (route, { method = 'GET', headers = {}, data } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: route, method, headers }, (res) => { let text = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { text += chunk; }); res.on('end', () => { let json; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); }); });
    req.on('error', reject); if (data !== undefined) req.write(data); req.end();
  });
  const session = await request('/api/session');
  const auth = { cookie: session.headers['set-cookie'][0].split(';')[0], origin: running.url, 'x-csrf-token': session.json.token, 'content-type': 'application/json' };
  const get = (route) => request(route, { headers: auth });
  const post = (route, value, headers = {}) => request(route, { method: 'POST', headers: { ...auth, ...headers }, data: JSON.stringify(value) });
  return { ...running, root, reviewRoot, pipeline, request, auth, get, post, write, services, llmCalls: () => llmCalls };
}

test('read-only history shows proven runs through damaged manifests and keeps feedback and recovery strict', async t => {
  const app = await setup(t, 60);
  const runRoot = path.join(app.reviewRoot, 'runs');
  const healthy = path.join(runRoot, 'weekly-1', 'run_group.json');
  const original = await fs.readFile(healthy, 'utf8');
  const earlier = { schemaVersion: 1, runId: 'earlier', startedAt: '2026-09-10T05:00:00Z', status: 'completed' };
  await app.write(path.join(runRoot, 'earlier', 'run_group.json'), earlier);
  const summaryUrl = '/api/weekly?view=summary&limit=10&offset=10';
  const before = await app.get(summaryUrl);
  assert.equal(before.status, 200);
  assert.equal(before.json.items.length, 10);
  assert.equal(before.json.historyUnavailable, undefined);
  const broken = path.join(runRoot, 'between', 'run_group.json');
  await app.write(broken, '{"schemaVersion":');
  await app.write(path.join(runRoot, 'invalid', 'run_group.json'), { schemaVersion: 99 });
  await fs.mkdir(path.join(runRoot, 'missing'));
  const history = await app.services.review.scanRuns({ readOnlyHistory: true });
  assert.deepEqual(history.runs.map(run => run.runId), ['weekly-1', 'earlier']);
  assert.deepEqual(history.issues.map(issue => issue.code).sort(), [
    'RUN_MANIFEST_INVALID', 'RUN_MANIFEST_MALFORMED', 'RUN_MANIFEST_MISSING',
  ]);
  const after = await app.get(summaryUrl);
  assert.equal(after.status, 200);
  assert.deepEqual(after.json, { ...before.json, historyUnavailable: 3 });
  const status = await app.get('/api/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.lastRun.at, '2026-09-12T05:00:00Z');
  assert.equal(status.json.historyUnavailable, 3);
  assert.equal(status.json.needsReview, null);
  await assert.rejects(app.services.review.health());
  await assert.rejects(app.services.review.resolvePaper('weekly-1', before.json.items[0].id), SyntaxError);
  const feedback = await app.get('/api/weekly?view=all');
  assert.equal(feedback.status, 400);
  assert.deepEqual(feedback.json, { error: 'REQUEST_FAILED' });
  assert.equal(await fs.readFile(broken, 'utf8'), '{"schemaVersion":');
  assert.equal(await fs.readFile(healthy, 'utf8'), original);
  await assert.rejects(fs.access(path.join(app.reviewRoot, 'paper_feedback.json')), { code:'ENOENT' });
  assert.equal(app.llmCalls(), 0);
  await app.write(healthy, '{');
  await app.write(path.join(runRoot, 'earlier', 'run_group.json'), '{');
  const unavailable = await app.get('/api/status');
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.json.lastRun, null);
  assert.equal(unavailable.json.historyUnavailable, 5);
  const noResults = await app.get(summaryUrl);
  assert.equal(noResults.status, 200);
  assert.equal(noResults.json.historyUnavailable, 5);
});

test('a root-level history I/O error does not appear as empty history', async t => {
  const app = await setup(t);
  const runRoot = app.services.review.runRoot;
  await fs.rename(runRoot, runRoot + '-saved');
  await fs.writeFile(runRoot, 'fixture, not a directory');
  await assert.rejects(app.services.review.scanRuns({ readOnlyHistory: true }), { code: 'ENOTDIR' });
  const response = await app.get('/api/status');
  assert.equal(response.status, 400);
  assert.deepEqual(response.json, { error: 'ENOTDIR' });
});

test('Literature summary pages current visible grades with search facets and leaves the feedback view separate', async t => {
  const app = await setup(t, 60);
  const reference = (await app.get('/api/weekly?limit=200')).json;
  const expected = reference.items.filter(paper => !paper.pendingReview && !['blocked','excluded'].includes(paper.reviewBucket) && paper.effectiveGrade === 'B');
  assert.ok(expected.length > 50);
  const first = (await app.get('/api/weekly?view=summary&limit=50')).json;
  assert.equal(first.total, expected.length);
  assert.deepEqual(first.counts, { A: 0, B: expected.length, C: 0 });
  assert.deepEqual(first.items.map(paper => paper.id), expected.slice(0, 50).map(paper => paper.id));
  const next = (await app.get('/api/weekly?view=summary&limit=50&offset=50')).json;
  assert.deepEqual(next.items.map(paper => paper.id), expected.slice(50).map(paper => paper.id));
  const query = encodeURIComponent('期刊 １０．１２３４/item-２２');
  const matching = (await app.get('/api/weekly?view=summary&query=' + query)).json;
  assert.equal(matching.total, 1);
  assert.equal(matching.items[0].doi, '10.1234/item-22');
  const filtered = (await app.get('/api/weekly?view=summary&grade=A&query=' + query)).json;
  assert.equal(filtered.total, 0);
  assert.deepEqual(filtered.counts, matching.counts);
  assert.equal((await app.get('/api/weekly?view=summary&grade=D')).status, 400);
});
test('Zotero sync status and retry require current paper scope, same origin and CSRF', async t => {
  const app = await setup(t, 2);
  const page = (await app.get('/api/weekly')).json;
  const paperId = page.items[0].id;
  const calls = [];
  app.services.zoteroSync = { status:async (paper, retry) => {
    calls.push({ paper, retry });
    return { zoteroSync:{ status:'pending' }, decisionRevision:1 };
  } };
  const route = '/api/feedback/zotero';
  const payload = { action:'retry', runId:page.runId, paperId, itemKey:'FORGED01', libraryId:'untrusted' };
  assert.equal((await app.post(route, payload, {origin:'http://wrong.invalid'})).status, 403);
  assert.equal((await app.post(route, payload, {'x-csrf-token':'wrong'})).status, 403);
  assert.equal((await app.post(route, {...payload,paperId:'forged'})).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await app.post(route, payload)).json.zoteroSync.status, 'pending');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].retry, true);
  assert.notEqual(calls[0].paper.itemKey, 'FORGED01');
  assert.equal(calls[0].paper.libraryId, undefined);
});

test('one-page Zotero statuses resolve only authenticated current-scope paper IDs', async t => {
  const app = await setup(t, 2);
  const page = (await app.get('/api/weekly')).json;
  const paperIds = page.items.map(item => item.id).reverse();
  const route = '/api/feedback/zotero';
  const payload = {action:'statuses',runId:page.runId,paperIds};
  const calls = [];
  app.services.zoteroSync = { statuses:async papers => {
    calls.push(papers.map(paper => paper.pmid));
    return papers.map((_, index) => ({decisionRevision:index + 1,zoteroSync:{status:'synced'}}));
  } };
  assert.equal((await app.request(route, {method:'POST',data:JSON.stringify(payload)})).status, 403);
  assert.equal((await app.post(route, payload, {origin:'http://wrong.invalid'})).status, 403);
  assert.equal((await app.post(route, payload, {'x-csrf-token':'wrong'})).status, 403);
  for (const bad of [
    {runId:'another-run'}, {paperIds:[paperIds[0],'f'.repeat(64)]},
    {paperIds:[paperIds[0],paperIds[0]]}, {paperIds:[]}, {paperIds:['forged']},
    {paperIds:Array.from({length:26}, (_, i) => i.toString(16).padStart(64, '0'))}, {libraryId:'forged'},
  ]) assert.equal((await app.post(route, {...payload,...bad})).status, 400);
  assert.equal(calls.length, 0);
  const result = await app.post(route, payload);
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [['12346','12345']]);
  assert.deepEqual(result.json.items, paperIds.map((paperId, index) => ({
    paperId,decisionRevision:index + 1,zoteroSync:{status:'synced'},
  })));
});

test('batch Zotero refresh is scoped to the server workspace and requires an empty authenticated write', async t => {
  const app = await setup(t);
  const route = '/api/feedback/zotero/batch';
  assert.deepEqual((await app.get(route)).json, {available:false});
  let started = 0;
  app.services.zoteroSync = {
    batchStatus:async () => ({ available:true, outstanding:30, pending:0 }),
    startBatch:async () => { started++; return { available:true, batch:{ total:30, running:true } }; },
  };
  assert.equal((await app.get(route)).json.outstanding, 30);
  assert.equal((await app.request(route)).status, 403);
  assert.equal((await app.post(route, {}, {'x-csrf-token':'bad'})).status, 403);
  assert.equal((await app.post(route, {libraryId:'forged'})).status, 400);
  assert.equal((await app.post(route+'?offset=25', {})).status, 400);
  assert.equal(started, 0);
  assert.equal((await app.post(route, {})).json.batch.total, 30);
  assert.equal(started, 1);
});

test('System application version reads packaged code metadata, never workspace or compatibility versions', async (t) => {
  const app = await setup(t);
  const metadata = path.join(app.root, 'package.json');
  const root = pathToFileURL(app.root + path.sep);
  const commit = 'a'.repeat(40);
  await app.write(metadata, { name: 'paperecho-core', version: '2.6.0' });
  await app.write(path.join(app.root, 'build-identity.json'), { version: '2.6.0', gitCommit: commit, dirty: true });
  assert.deepEqual(await readUpdateBuild({ root, platform: 'darwin', arch: 'arm64' }),
    { version: '2.6.0', commit: commit.slice(0, 8), development: true, platform: 'darwin', arch: 'arm64' });
  await app.write(metadata, { name: 'paperecho-core', version: '2.6.0', license: 'AGPL-3.0-or-later' });
  assert.equal((await readUpdateBuild({ root })).sourceUrl, undefined);
  await app.write(path.join(app.root, 'build-identity.json'), { version: '2.6.0', gitCommit: commit, dirty: false });
  assert.equal((await readUpdateBuild({ root })).sourceUrl, 'https://github.com/Chip-G0202/PaperEcho/tree/' + commit);
  await app.write(metadata, { name: 'paperecho-core', version: '2.6.0', license: 'AGPL-3.0-or-later', correspondingSource: 'https://example.org/source/v3.tar.gz' });
  assert.equal((await readUpdateBuild({ root })).sourceUrl, 'https://example.org/source/v3.tar.gz');
  await app.write(metadata, { name: 'paperecho-core', version: '2.6.0', license: 'AGPL-3.0-or-later', correspondingSource: 'javascript:alert(1)' });
  assert.equal((await readUpdateBuild({ root })).sourceUrl, 'https://github.com/Chip-G0202/PaperEcho/tree/' + commit);
  const { version, development, license } = (await app.get('/api/version')).json;
  assert.equal(license, 'AGPL-3.0-or-later');
  assert.equal(version, '3.0.0');
  assert.equal(development, true);
  assert.equal((await app.request('/api/version')).status, 403);
  for (const value of [{ name: 'paperecho-compat', version: '2.5.0' }, { name: 'paperecho-core', version: 'invalid' }, {}, '{']) {
    await app.write(metadata, value);
    assert.equal((await readUpdateBuild({ root })).version, null);
  }
});

test('only a manual authenticated update action calls GitHub', async (t) => {
  let requests = 0;
  const app = await setup(t, 0, { updateFetchImpl: async () => { requests++; return new Response(null, { status: 404 }); } });
  assert.equal((await app.get('/api/version')).status, 200);
  assert.notEqual((await app.get('/api/update-check')).status, 200);
  assert.equal((await app.post('/api/update-check', {}, { origin: 'https://other.example' })).status, 403);
  assert.equal((await app.post('/api/update-check', {}, { 'x-csrf-token': 'wrong' })).status, 403);
  assert.equal((await app.post('/api/update-check', { url: 'https://other.example/' })).status, 400);
  assert.equal(requests, 0);
  assert.equal((await app.post('/api/update-check', {})).json.status, 'none');
  assert.equal((await app.post('/api/update-check', {})).json.status, 'none');
  assert.equal(requests, 1);
});

test('suggestions API and all counters expose only active rules while durable history stays complete', async (t) => {
  const app = await setup(t);
  const history = ['accepted', 'rejected', 'revised'].flatMap((status, group) => Array.from({ length: [20, 10, 3][group] }, (_, i) => ({ id: `${status}-${i}`, status, rule_text: '历史合成建议', processed_at: 'preserved', decision_history: [{ decision: status }] })));
  const active = ['pending', 'pending', 'candidate'].map((status, i) => ({ id: `active-${i}`, status, rule_text: `优先关注合成研究方向${i}`, target: 'screening_standards.md', change_type: 'add_rule', risk_level: i ? 'low' : 'high' }));
  await app.write(ruleSuggestionsLogPath(app.reviewRoot), { suggestions: [...history, ...active] });
  assert.equal((await app.services.rules.list()).length, 36);
  assert.deepEqual((await app.get('/api/suggestions')).json.map(item => item.id), active.map(item => item.id));
  assert.equal((await app.get('/api/pending-summary')).json.rules, 3);
  assert.equal((await app.get('/api/status')).json.pendingSuggestions, 3);
  for (const [i, decision] of ['accepted', 'rejected', 'revised'].entries()) {
    const input = { id: active[i].id, decision, revisedRule: decision === 'revised' ? '修订后的合成研究方向' : '', humanApproval: true };
    assert.equal((await app.post('/api/decision', input)).status, 200);
    assert.equal((await app.post('/api/decision', input)).json.duplicate, true);
    assert.deepEqual((await app.get('/api/suggestions')).json.map(item => item.id), active.slice(i + 1).map(item => item.id));
    assert.equal((await app.get('/api/pending-summary')).json.rules, 2 - i);
    assert.equal((await app.get('/api/status')).json.pendingSuggestions, 2 - i);
  }
  assert.equal((await app.services.rules.list()).length, 36);
  assert.deepEqual((await app.services.rules.readLog()).suggestions.slice(0, history.length), history);
});
test('suggestions HTTP response preserves revision operands for the editor', async (t) => {
  const root = await fs.mkdtemp(fileURLToPath(new URL('../../tests/runs/http-rule-revision-', import.meta.url)));
  const rules = new RuleSuggestionService({ reviewRoot: root });
  const before = '旧规则“观察”';
  const after = '新规则 "验证" <样本> & 证据';
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions: [
    { id: 'revision', status: 'pending', change_type: 'revise_rule', rule_text: `将“${before}”修改为“${after}”` },
    { id: 'incomplete', status: 'pending', change_type: 'revise_rule', rule_text: '将“”修改为“”' },
  ] }));
  const running = await startControlCenter({ root, port: 0, services: { rules, secrets: { redact: text => text } } });
  t.after(async () => {
    running.server.closeAllConnections();
    await new Promise(resolve => running.server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const session = await fetch(running.url + '/api/session');
  await session.json();
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const response = await fetch(running.url + '/api/suggestions', { headers: { cookie } });
  assert.equal(response.status, 200);
  const [complete, incomplete] = await response.json();
  assert.deepEqual(complete.revision, { before, after });
  assert.equal(incomplete.content_issue, 'missing_rule_before_and_after');
  assert.equal(incomplete.can_apply, false);
});

test('loopback default, Host/Origin/CSRF/session rejection, traversal, CSP and size limit', async (t) => {
  await assert.rejects(startControlCenter({ host: '0.0.0.0' }), /LOOPBACK/);
  const app = await setup(t);
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.equal((await app.request('/api/settings')).status, 403);
  assert.equal((await app.request('/api/schedule-status')).status, 403);
  const schedule = await app.get('/api/schedule-status');
  assert.equal(schedule.status, 200);
  assert.equal(schedule.json.timezone, 'Asia/Shanghai');
  assert.equal(Object.hasOwn(schedule.json, 'runtimeState'), false);
  assert.equal((await app.post('/api/settings', {}, { host: 'evil.example' })).status, 403);
  assert.equal((await app.post('/api/settings', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await app.post('/api/settings', {}, { 'x-csrf-token': '' })).status, 403);
  for (const route of ['/%2e%2e/.env', '/..%5c.env', '/.env']) assert.equal((await app.get(route)).status, 404);
  assert.equal((await app.post('/api/research', { text: 'x'.repeat(MAX_BODY_BYTES), requestId: 'big' })).status, 413);
  const home = await app.get('/');
  assert.match(home.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(home.headers['access-control-allow-origin'], undefined);
  assert.equal(safeLink('javascript:alert(1)'), null);
  assert.equal(safeLink('https://example.com'), 'https://example.com/');
  const script = await app.get('/app.js');
  assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(script.text), false);
  assert.match(script.text, /textContent/);
  for (const route of ['/paperecho-mark.svg', '/paperecho-mark.svg?v=2.4']) {
    const logo = await app.get(route);
    assert.equal(logo.status, 200); assert.match(logo.headers['content-type'], /image\/svg\+xml/); assert.match(logo.text, /linearGradient/);
  }
});
test('latest Weekly: zero, 1000 items, long title, Chinese, missing DOI, pagination and feedback', async (t) => {
  const empty = await setup(t);
  assert.equal((await empty.get('/api/weekly')).json.total, 0);
  const app = await setup(t, 1000);
  const weekly = (await app.get('/api/weekly')).json;
  assert.equal(weekly.total, 1000);
  assert.equal(weekly.items.length, 50);
  assert.ok(weekly.items[0].title.length > 2000);
  assert.equal(weekly.items[1].doi, '');
  assert.equal(weekly.items[1].feedbackAllowed, true);
  assert.equal((await app.get('/api/weekly?offset=950')).json.items.length, 50);
  assert.equal((await app.get('/api/weekly?offset=1000')).json.items.length, 0);
  assert.equal((await app.get('/api/weekly?limit=1000')).status, 400);
  const focused = (await app.get('/api/weekly?view=all&limit=25&focus=manual')).json;
  assert.equal(focused.offset, 0);
  assert.equal(focused.focusPaperId, null);
  assert.equal(focused.items.length, 25);
  assert.equal((await app.get('/api/weekly?focus=manual')).status, 400);
  const sequential = (await app.get('/api/weekly?view=all&offset=27&limit=25&orderAt=latest&focus=unrated')).json;
  assert.equal(sequential.orderAt, 0);
  assert.equal(sequential.offset, 25);
  assert.equal(sequential.items.length, 25);
  assert.equal(sequential.focusPaperId, sequential.items[2].id);
  assert.equal(sequential.unratedTotal, 1000);
  // The B/B article belongs to feedback despite its historical review flag.
  assert.deepEqual((await app.get('/api/pending-summary')).json, { normal: 1000, manual: 0, rules: 0 });
  const submit = { runId: weekly.runId, paperId: weekly.items[0].id, manualGrade: 'A', expectedRevision: null, requestId: 'http-feedback' };
  assert.equal((await app.post('/api/feedback', submit)).status, 200);
  assert.equal((await app.post('/api/feedback', submit)).json.duplicate, true);
  assert.equal((await app.get('/api/weekly')).json.items[0].manualGrade, 'A');
  assert.deepEqual((await app.get('/api/pending-summary')).json, { normal: 999, manual: 0, rules: 0 });
  assert.equal((await app.post('/api/feedback', { ...submit, paperId: 'unknown' })).status, 400);
  const status = (await app.get('/api/status')).json;
  assert.equal(status.needsReview, 0);
  assert.equal(status.lastWeekly, '2026-09-12T05:00:00Z');
});
test('current held D disagreement reaches completed Manual through its durable review identity', async (t) => {
  const app = await setup(t);
  const item = { title: '罕见疾病机制研究与临床证据', grade: 'D', rule_grade: 'D', llm_review_grade: 'C', final_grade: 'D', review_required: true };
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items: [item] });
  await app.write(path.join(app.pipeline, 'triaged_items.json'), [item]);
  const page = (await app.get('/api/weekly')).json;
  assert.equal(page.total, 1);
  assert.equal(page.items[0].zotero, 'not_written');
  assert.deepEqual((await app.get('/api/pending-summary')).json, { normal: 0, manual: 1, rules: 0 });
  assert.equal((await app.get('/api/status')).json.needsReview, 1);
  const decision={runId:page.runId,paperId:page.items[0].id,manualGrade:'B',expectedRevision:null,requestId:'held-rescue-b'};
  assert.equal((await app.post('/api/feedback',decision)).status,200);
  assert.equal((await app.post('/api/feedback',decision)).json.duplicate,true);
  assert.equal((await app.get('/api/pending-summary')).json.manual,0);
});
test('held paper remains reviewable when no Weekly export completed', async (t) => {
  const app = await setup(t);
  await fs.rm(path.join(app.reviewRoot, 'runs', 'weekly-1', 'run_group.json'));
  const items = [
    { title: '中文标题与跨次待审文献', doi: '10.1234/no-weekly', grade: 'C', rule_grade: 'C', llm_review_grade: 'B', final_grade: 'C', needs_human_review: true },
  ];
  await finalizePendingPaperReview({ reviewRoot: app.reviewRoot, items });
  await app.write(path.join(app.reviewRoot, 'runs/held-1/run_group.json'), { schemaVersion: 1, runId: 'held-1', pipelineMode: 'desktop', feedbackContractVersion: 1, startedAt: '2026-09-13T05:00:00Z', artifacts: [{ kind: 'pipeline', rootKey: 'research', path: 'pipeline/fixture' }] });
  await app.write(path.join(app.pipeline, 'run_report.json'), { run_id: 'held-1' });
  await app.write(path.join(app.pipeline, 'triaged_items.json'), items);
  const page = (await app.get('/api/weekly')).json;
  assert.equal(page.runId, 'held-1');
  assert.equal(page.total, 1);
  assert.equal((await app.get('/api/pending-summary')).json.manual, 1);
  const decision = { runId: page.runId, paperId: page.items[0].id, manualGrade: 'D', expectedRevision: null, requestId: 'no-weekly-d' };
  assert.equal((await app.post('/api/feedback', decision)).status, 200);
  assert.equal((await app.post('/api/feedback', decision)).json.duplicate, true);
  assert.equal((await app.get('/api/pending-summary')).json.manual, 0);
});
test('research POST only saves; successful workflow publishes for existing accept/replay; no secrets', async (t) => {
  const app = await setup(t);
  const result = await app.post('/api/research', { text: '需要更多机制研究', requestId: 'research-test' });
  assert.equal(result.status, 200);
  assert.equal(result.json.status, 'pending'); assert.equal(result.json.saved, true);
  assert.equal(result.json.suggestions, 0); assert.equal(app.llmCalls(), 0);
  assert.deepEqual((await app.get('/api/suggestions')).json, []);
  assert.equal((await app.post('/api/research', { text: '需要更多机制研究', requestId: 'research-test' })).json.duplicate, true);
  assert.equal((await app.post('/api/research', { text: '不同的反馈', requestId: 'research-test' })).status, 400);
  const { store } = await createRunRecoveryCoordinator({ runRoot: path.join(app.reviewRoot, 'runs'), runId: 'research-publish', mode: 'desktop', profile: 'standard', launcherId: 'fixture', configHash: 'a'.repeat(64), inputHash: 'b'.repeat(64) });
  await app.services.research.prepare({ store }); assert.equal(app.llmCalls(), 1);
  assert.deepEqual((await app.get('/api/suggestions')).json, []);
  for (const name of ['stage1', 'stage2_writeback', 'stage3_translation', 'stage4_exports']) await store.setStage(name, 'verified');
  await app.services.research.publish({ store });
  const suggestions = (await app.get('/api/suggestions')).json;
  const decision = { id: suggestions[0].id, decision: 'accepted', humanApproval: true };
  assert.equal((await app.post('/api/decision', decision)).json.status, 'accepted');
  assert.equal((await app.post('/api/decision', decision)).json.duplicate, true);
  const saveSetting = async value => app.post('/api/settings',value,{'if-match':(await app.get('/api/settings')).headers.etag});
  assert.equal((await saveSetting({ id: 'translation.model', value: 'new-model' })).status, 200);
  assert.equal((await saveSetting({ updates: [{ id: 'translation.model', value: 'batch-model' }, { id: 'translation.temperature', value: 0.4 }] })).status, 200);
  assert.equal(JSON.parse(await fs.readFile(path.join(app.root, 'config', 'paperecho.config.json'))).translation.model, 'batch-model');
  assert.equal((await saveSetting({ id: 'translation.temperature', value: 20 })).status, 400);
  assert.equal((await saveSetting({ id: 'rss.sources', value: [{ name: '中文 RSS', url: 'https://example.com/rss', enabled: false }] })).status, 200);
  assert.equal((await saveSetting({ id: 'rss.sources', value: [{ name: 'x', url: 'file:///sensitive', enabled: true }] })).status, 400);
  for (const route of ['/api/settings', '/api/credentials', '/api/status', '/api/suggestions']) {
    const response = await app.get(route);
    assert.equal(response.text.includes('fixture-private-key'), false);
    assert.equal(response.text.includes(app.root), false);
  }
  assert.equal((await app.get('/api/credentials')).json.find((item) => item.id === 'SMTP_PASS').configured, true);
});

test('settings reject missing and stale revisions without overwriting a peer or manual edit',async t => {
  const app = await setup(t);
  const route = '/api/settings';
  const configPath = path.join(app.root,'config/paperecho.config.json');
  const original = await app.get(route);
  const etag = original.headers.etag;
  assert.match(etag,/^"[a-f0-9]{64}"$/);
  assert.equal(original.json.some(field=>['local.feedback','zotero.user','ai.credential_service'].includes(field.id)),false);
  const contract = (await app.get('/api/settings/contract')).json;
  assert.equal(contract.schemaVersion, 6);
  assert.equal(contract.fields.find(field => field.id === 'web.userId').path, 'web.userId');
  assert.equal(contract.fields.find(field => field.id === 'web.userId').confirmation, true);
  assert.deepEqual(contract.fields.find(field => field.id === 'scheduler.time').validation,
    original.json.find(field => field.id === 'scheduler.time').validation);
  assert.equal(contract.fields.some(field => field.id === 'ai.credential_service'), false);
  for (const name of ['arxiv','crossref','europe_pmc','semantic_scholar']) {
    assert.equal(contract.fields.find(field=>field.id===`${name}.query`).path,`sources.retrieval.${name}.query`);
  }
  const recipient = contract.fields.find(field=>field.id==='email.recipient');
  assert.equal(recipient.sensitive,true);
  assert.equal(recipient.proposedByAI,false);
  assert.equal(Object.hasOwn(recipient,'value'),false);
  const preview = route+'/preview';
  const draft = { updates:[{id:'translation.model',value:'preview-only'},{id:'email.recipient',value:'fixture@example.invalid'}] };
  const beforePreview = await fs.readFile(configPath,'utf8');
  assert.equal((await app.post(preview,draft)).status,428);
  const planned = await app.post(preview,draft,{'if-match':etag});
  assert.equal(planned.status,200);
  assert.equal(planned.json.requiresConfirmation,true);
  assert.equal(planned.json.changes.find(field=>field.id==='translation.model').after,'preview-only');
  assert.deepEqual(planned.json.changes.find(field=>field.id==='email.recipient'),{id:'email.recipient'});
  assert.equal(await fs.readFile(configPath,'utf8'),beforePreview);
  assert.equal((await app.post(preview,{updates:[{id:'local.feedback',value:'old'}]},{'if-match':etag})).json.error,'SETTING_UNKNOWN');
  const peer = await Promise.all(['first-model','second-model'].map(value =>
    app.post(route,{id:'translation.model',value},{'if-match':etag})));
  assert.deepEqual(peer.map(result=>result.status).sort(),[200,409]);
  const saved = await fs.readFile(configPath,'utf8');
  assert.equal((await app.post(preview,draft,{'if-match':etag})).status,409);
  assert.equal((await app.post(route,{id:'translation.model',value:'unversioned'})).status,428);
  assert.equal(await fs.readFile(configPath,'utf8'),saved);
  const updated = await app.get(route);
  const manual = saved+'\n';
  await fs.writeFile(configPath,manual);
  assert.equal((await app.post(route,{id:'translation.model',value:'stale'}, {'if-match':updated.headers.etag})).status,409);
  const current = await app.get(route);
  assert.equal((await app.post(route,{id:'local.feedback',value:'historic.jsonl'},{'if-match':current.headers.etag})).json.error,'SETTING_UNKNOWN');
  assert.equal((await app.post(route,{id:'zotero.user',value:'1'},{'if-match':current.headers.etag})).json.error,'SETTING_UNKNOWN');
  assert.equal((await app.post(route,{id:'ai.credential_service',value:'fixture',confirmed:true},{'if-match':current.headers.etag})).json.error,'SETTING_UNKNOWN');
  assert.equal(await fs.readFile(configPath,'utf8'),manual);
  assert.equal((await app.post(route,{id:'translation.model',value:'retry'},{'if-match':current.headers.etag})).status,200);
});

test('credential HTTP replace/clear and high-risk decisions apply only validated mutations', async (t) => {
  const app = await setup(t);
  const credential = 'http-private-中文-123';
  const reply = await app.post('/api/credentials', { id: 'TITLE_TRANSLATION_API_KEY', action: 'replace', value: credential });
  assert.equal(reply.status, 200); assert.equal(reply.text.includes(credential), false);
  const listed = await app.get('/api/credentials');
  assert.equal(listed.json.find((entry) => entry.id === 'TITLE_TRANSLATION_API_KEY').configured, true);
  assert.equal(listed.text.includes(credential), false);
  assert.equal((await app.post('/api/credentials', { id: 'PATH', action: 'replace', value: credential })).status, 400);
  assert.equal((await app.post('/api/credentials', { id: 'TITLE_TRANSLATION_API_KEY', action: 'test' })).status, 400);
  assert.equal((await app.post('/api/credentials', { id: 'TITLE_TRANSLATION_API_KEY', action: 'clear' })).status, 200);
  assert.equal((await app.get('/api/credentials')).json.find((entry) => entry.id === 'TITLE_TRANSLATION_API_KEY').configured, false);
  const { ruleSuggestionsLogPath } = await import('../tools/lib/screening_standards_paths.mjs');
  const log = ruleSuggestionsLogPath(app.reviewRoot);
  await app.write(log, { suggestions: [
    { id: 'high', status: 'pending', target: 'pubmed_pmc_search.json', change_type: 'add_keyword', risk_level: 'high', rule_text: '添加必含检索词：中文机制' },
    { id: 'unclear', status: 'pending', target: 'pubmed_pmc_search.json', change_type: 'remove_keyword', risk_level: 'high', rule_text: '删除检索词' },
    { id: 'low', status: 'pending', target: 'screening_standards.md', change_type: 'add_rule', risk_level: 'low', rule_text: '优先机制研究' },
  ] });
  const before = await fs.readFile(path.join(app.reviewRoot, 'screening_standards.md'), 'utf8');
  const unclear = await app.post('/api/decision', { id: 'unclear', decision: 'accepted', humanApproval: true });
  assert.equal(unclear.status, 400); assert.equal(unclear.json.error, 'SEARCH_MUTATION_UNCLEAR');
  const result = await app.post('/api/decision', { id: 'high', decision: 'accepted', humanApproval: true });
  assert.equal(result.status, 200); assert.equal(result.json.status, 'accepted');
  assert.equal(result.json.application_status, 'applied'); assert.equal(result.json.formal_rules_modified, true);
  assert.equal(await fs.readFile(path.join(app.reviewRoot, 'screening_standards.md'), 'utf8'), before);
  assert.match(JSON.stringify(JSON.parse(await fs.readFile(path.join(app.root, 'config', 'paperecho.config.json'))).pubmed), /中文机制/);
  assert.equal(JSON.parse(await fs.readFile(log, 'utf8')).suggestions[0].status, 'accepted');
  const savedHigh = (await app.get('/api/suggestions')).json.find((entry) => entry.id === 'high');
  assert.equal(savedHigh, undefined);
  assert.equal((await app.services.rules.list()).find(entry => entry.id === 'high').decision_receipt, undefined);
  assert.equal((await app.get('/api/suggestions')).json.find((entry) => entry.id === 'unclear').status, 'pending');
  const low = await app.post('/api/decision', { id: 'low', decision: 'accepted', humanApproval: true });
  assert.equal(low.json.status, 'accepted'); assert.equal(low.json.formal_rules_modified, true);
  assert.equal(low.json.application_status, 'applied');
});

test('credential update receipts preserve fixed status after rename retry without exposing secret payloads', async t => {
  const app = await setup(t), id = 'TITLE_TRANSLATION_API_KEY';
  const { SecretService } = await import('../tools/lib/control_credentials_service.mjs');
  let attempts = 0, fail = false;
  const secrets = new SecretService({ root: app.root, env: {}, atomicOptions: { renameImpl: async (from, to) => {
    attempts++;
    if (fail || attempts === 1) throw Object.assign(new Error('synthetic-write-failure'), { code: fail ? 'ENOSPC' : 'EACCES' });
    await fs.rename(from, to);
  } } });
  const replace = secrets.replace.bind(secrets);
  secrets.replace = async (...args) => ({ ...await replace(...args), diagnostic: `${args[1]} ${args[1].slice(0, 8)} ${args[1].slice(-8)}` });
  app.services.secrets = secrets;
  const value = 'fixture-secret-tail-replaced';
  const reply = await app.post('/api/credentials', { id, action: 'replace', value });
  assert.ok(attempts > 1, 'real atomic rename retry must execute');
  assert.equal(reply.status, 200); assert.equal(reply.json.status, 'replaced');
  assert.equal(reply.json.savedToFile, true); assert.equal(reply.json.currentServiceUpdated, true);
  assert.equal(reply.json.diagnostic, '[REDACTED] [REDACTED] [REDACTED]');
  assert.equal(reply.text.includes(value), false); assert.equal(reply.text.includes(value.slice(0, 8)), false);
  const file = path.join(app.root, '.env'), before = await fs.readFile(file);
  assert.equal(await secrets.withCredential(id, actual => actual === value), true);
  fail = true;
  const rejected = await app.post('/api/credentials', { id, action: 'replace', value: 'fixture-other-sensitive' });
  assert.equal(rejected.status, 400); assert.equal(rejected.json.error, 'CREDENTIAL_WRITE_FAILED');
  assert.equal(before.equals(await fs.readFile(file)), true);
  assert.equal(await secrets.withCredential(id, actual => actual === value), true);
  for (const response of [reply, rejected, await app.get('/api/credentials')]) {
    assert.equal(response.text.includes(value), false); assert.equal(response.text.includes('fixture-other-sensitive'), false);
  }
  for (const receipt of [{ status: value, savedToFile: true }, { status: 'replaced', savedToFile: false }]) {
    secrets.replace = async () => ({ id, currentServiceUpdated: true, ...receipt });
    const unsafe = await app.post('/api/credentials', { id, action: 'replace', value: 'ignored-fixture' });
    assert.equal(unsafe.json.status, '[REDACTED]', 'unknown or unconfirmed status must not bypass filtering');
  }
});

test('credential HTTP rejects invalid session, origin, CSRF, fields and empty writes without changing saved values', async t => {
  const app = await setup(t); const id = 'TITLE_TRANSLATION_API_KEY';
  const saved = await app.post('/api/credentials', { id, action: 'replace', value: 'dummy-http-retained' });
  assert.equal(saved.status, 200);
  const file = path.join(app.root, '.env'), before = await fs.readFile(file, 'utf8');
  const payload = { id, action: 'replace', value: 'dummy-http-blocked' };
  const responses = [
    await app.request('/api/credentials', { method: 'POST', headers: { 'content-type': 'application/json' }, data: JSON.stringify(payload) }),
    await app.post('/api/credentials', payload, { origin: 'https://invalid.example' }),
    await app.post('/api/credentials', payload, { 'x-csrf-token': '' }),
    await app.post('/api/credentials', payload, { host: 'invalid.example' }),
  ];
  for (const response of responses) assert.equal(response.status, 403);
  for (const rejected of [{ ...payload, id: 'PATH' }, { ...payload, value: '' }, { ...payload, id: 'SMTP_PASS' }, { action: 'replace', updates: [payload] }]) {
    responses.push(await app.post('/api/credentials', rejected)); assert.equal(responses.at(-1).status, 400);
  }
  responses.push(await app.get('/api/credentials'));
  assert.equal((await fs.readFile(file, 'utf8')) === before, true, 'rejected requests and GET must not change the credential file');
  for (const response of responses) for (const value of ['dummy-http-retained', 'dummy-http-blocked', 'fixture-private-key']) assert.equal(response.text.includes(value), false);
});
