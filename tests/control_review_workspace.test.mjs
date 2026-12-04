import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getReviewDisplayMetadata } from '../workflow/tools/lib/review_display_metadata.mjs';
import { FeedbackService, PAPER_FEEDBACK, readCanonicalFeedback } from '../workflow/tools/lib/control_feedback_service.mjs';
import { ReviewQueryService } from '../workflow/tools/lib/control_review_query_service.mjs';
import { getWeeklyReviewEvidence } from '../workflow/tools/stage4/spreadsheet_adapter.mjs';
import { finalizePendingPaperReview, readPendingPaperReview } from '../workflow/tools/lib/pending_paper_review.mjs';
import { RuleSuggestionService } from '../workflow/tools/lib/control_rule_suggestion_service.mjs';
import { ruleSuggestionsLogPath } from '../workflow/tools/lib/screening_standards_paths.mjs';
import { ConfigService } from '../workflow/tools/lib/control_config_service.mjs';
import { SecretService } from '../workflow/tools/lib/control_credentials_service.mjs';
import { buildNcbiESearchUrl, loadOpenAlexConfig, loadPubMedPmcSearchConfig, loadRssSources } from '../workflow/tools/lib/literature_config.mjs';
import { LocalRepository } from '../workflow/tools/local/local_repository.mjs';
import { dedupWithDiagnostics } from '../workflow/tools/stage1/dedupe_step.mjs';
import { fetchOpenAlex, fetchRssAll, testOpenAlexConnection } from '../workflow/tools/stage1/retrieval_step.mjs';

const script = await fs.readFile(new URL('../workflow/tools/web/static/app.js', import.meta.url), 'utf8');
const aiCapabilities = await fs.readFile(new URL('../workflow/tools/lib/ai_capabilities.cjs', import.meta.url), 'utf8');
// Minimal DOM test double for event wiring, not layout or browser conformance.
// Real browser verification remains required for keyboard focus and rendering.
class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.className = ''; this.value = ''; this.ownText = ''; this.style = {}; }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  get textContent() { return this.ownText + this.children.map((node) => node.textContent).join(' '); }
  get classList() {
    const tokens = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const change = (fn) => { const values = tokens(); fn(values); this.className = [...values].join(' '); };
    return {
      add: (...names) => change(values => names.forEach(name => values.add(name))),
      remove: (...names) => change(values => names.forEach(name => values.delete(name))),
      contains: name => tokens().has(name),
      toggle: (name, force) => { const enabled = force ?? !tokens().has(name); change(values => enabled ? values.add(name) : values.delete(name)); return enabled; },
    };
  }
  get lastElementChild() { return this.children.at(-1) || null; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); } }
  prepend(...nodes) { for (const node of [...nodes].reverse()) { node.remove(); node.parentElement = this; this.children.unshift(node); } }
  replaceChildren(...nodes) { this.children.forEach((node) => { node.parentElement = null; }); this.ownText = ''; this.children = []; this.append(...nodes); }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(name, fn) {
    const previous = this.listeners[name];
    this.listeners[name] = previous ? async (...args) => { await previous(...args); return fn(...args); } : fn;
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      part = part.trim();
      if (part.startsWith('.')) return this.className.split(' ').includes(part.slice(1));
      if (part === '[contenteditable]:not([contenteditable="false"])') return this.attrs.contenteditable !== undefined && this.attrs.contenteditable !== 'false';
      const compound = part.match(/^([a-z]+)(\[.*\])$/);
      if (compound) return this.tagName.toLowerCase() === compound[1] && this.matches(compound[2]);
      const attr = part.match(/^\[([^=\]]+)(?:=(?:"([^"]*)"|([^\]]+)))?\]$/);
      if (attr) { const value = attr[1].startsWith('data-') ? this.dataset[attr[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] : this.attrs[attr[1]]; return value !== undefined && (attr[2] === undefined && attr[3] === undefined || value === (attr[2] ?? attr[3])); }
      if (part === 'input:checked') return this.tagName === 'INPUT' && this.checked;
      return this.tagName.toLowerCase() === part;
    });
  }
  querySelectorAll(selector) { return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((node) => node !== this); this.parentElement = null; }
  focus() { this.focused = true; if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  scrollIntoView() { this.scrollCount = (this.scrollCount || 0) + 1; }
  checkValidity() { return true; }
  get isConnected() { return this.tagName === 'BODY' || this.parentElement?.isConnected === true; }
  async click(extra = {}) {
    if (this.disabled) return;
    if (this.tagName === 'INPUT' && this.type === 'checkbox') { this.checked = !this.checked; await this.listeners.change?.({ target: this }); }
    await this.listeners.click?.({ target: this, ...extra });
  }
  async press(key) { if (key === ' ' || key === 'Space') await this.click(); }
}
function ui({ confirm = () => true } = {}) {
  const main = new Element('main'); const notice = new Element('p'); const body = new Element('body');
  const nodes = { '#content': main, '#notice': notice, '#page-title': new Element('h1'), '#menu-toggle': new Element('button') };
  Object.assign(nodes, { '#sidebar': new Element('aside'), '#navigation-close': new Element('button'), '#navigation-backdrop': new Element('div'), '.workspace': new Element('div') });
  const document = { body, activeElement: null, querySelector: (key) => nodes[key] || body.querySelector(key), querySelectorAll: (key) => body.querySelectorAll(key), createElement: (tag) => Object.assign(new Element(tag), { ownerDocument: document }) };
  Object.values(nodes).forEach(node => { node.ownerDocument = document; }); body.append(main, notice);
  const context = vm.createContext({ document, Intl, Date, setTimeout, clearTimeout, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), crypto: { randomUUID }, URL, URLSearchParams, structuredClone, location: { hash: '' }, confirm });
  vm.runInContext(aiCapabilities, context);
  vm.runInContext(script + '\nglobalThis.testing = { appendCredentialEditor, clearCredentialInputs, createReviewQueue, shortcutAction, completionPlan, showCompletionModal, loadPendingSummary, loadApplicationBuild, render, home, weekly, paperReview, research, suggestions, settings: (...args) => { page = "settings"; return settings(...args); }, settingGroups, settingViews, parseRoute, setApi: (value) => { api = value; } };', context);
  return { ...context.testing, main, notice, body, document, location: context.location,
    setApi: handler => context.testing.setApi(async (url, payload) => {
      const result = await handler(url, payload);
      if (!url.startsWith('/api/weekly?') || !url.includes('orderAt=') || Object.hasOwn(result, 'orderAt')) return result;
      const params = new URL(url, 'http://local').searchParams;
      const focus = params.get('focus');
      const index = result.items.findIndex(item => focus === 'manual' ? item.manualReviewPending : !item.manualGrade);
      return { orderAt: 0, unratedTotal: result.total - result.items.filter(item => item.manualGrade).length,
        ...(focus && { offset: Number(params.get('offset')), focusPaperId: result.items[index]?.id ?? null }), ...result };
    }),
  };
}
const papers = (count = 100) => Array.from({ length: count }, (_, i) => ({ id: String(i), title: `English ${i} — ${'long title '.repeat(i === 0 ? 80 : 1)}`, translatedTitle: `中文副标题 ${i}`, authors: ['测试作者'], finalGrade: ['A', 'B', 'C'][i % 3], ruleGrade: 'B', semanticGrade: 'A', needsReview: i === count - 1, manualReviewPending: i === count - 1, reviewReason: i === count - 1 ? '既有等级复审依据' : '', source: 'PubMed', journal: 'Journal', year: '2026', doi: i ? '' : '10.1234/test', pmid: String(1000 + i), zotero: 'not_used_local', feedbackAllowed: true, feedback: null }));

test('the application build request is shared and a failed fetch can be retried', async () => {
  const app = ui();
  const version = { version: '2.6.0', commit: 'fixture', development: true };
  let calls = 0;
  app.setApi(async (route) => {
    assert.equal(route, '/api/version');
    if (++calls === 1) throw new Error('unavailable');
    return version;
  });
  await assert.rejects(app.loadApplicationBuild(), /unavailable/);
  const active = app.loadApplicationBuild();
  assert.equal(app.loadApplicationBuild(), active);
  assert.equal(await active, version);
  assert.equal(await app.loadApplicationBuild(), version);
  assert.equal(calls, 2);
});

test('mobile navigation isolates the page and restores focus when dismissed', async () => {
  const { document } = ui();
  const menu = document.querySelector('#menu-toggle');
  const backdrop = document.querySelector('#navigation-backdrop');
  const workspace = document.querySelector('.workspace');
  await menu.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'true');
  assert.equal(workspace.inert, true);
  assert.equal(backdrop.hidden, false);
  await backdrop.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  assert.equal(workspace.inert, false);
  assert.equal(backdrop.hidden, true);
  assert.equal(document.activeElement, menu);
});

test('DOM double keeps class tokens and moves existing children when prepending', () => {
  const parent = new Element('div'), child = new Element('input');
  parent.className = 'existing'; parent.classList.add('compact', 'compact');
  assert.equal(parent.classList.toggle('active', true), true);
  parent.classList.remove('compact'); assert.equal(parent.classList.contains('existing'), true);
  assert.equal(parent.className, 'existing active');
  parent.append(child); parent.prepend(child);
  assert.equal(parent.children.length, 1); assert.equal(parent.lastElementChild, child);
});

const sourceEnablement = app => app.main.querySelector('.source-enablement');
const enableSource = async (app, id, enabled) => {
  const row = sourceEnablement(app);
  const options = row.querySelector('.source-options');
  const field = options.querySelectorAll('input').find(input => input.value === id);
  assert.ok(field, id);
  field.checked = enabled;
  options.listeners.change();
  await byText(row, '保存启用设置').click();
};

test('OpenAlex Settings UI persists source toggles, replaces and clears secrets, and tests the stored credential', async t => {
  await fs.mkdir('tests/runs', { recursive:true });
  const root = await fs.mkdtemp(path.resolve('tests/runs/openalex-ui-'));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  await fs.mkdir(path.join(root, 'config'));
  const template = JSON.parse(await fs.readFile('config/paperecho.config.example.json', 'utf8'));
  template.schemaVersion = 6;
  template.sources = { research_domain:'biomedical', domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}}, override_enabled_sources:null };
  const openAlexQuery = 'graphene* AND "hydrogen evolution"';
  const pubmedQuery = '"water quality"[Title/Abstract] AND lakes[MeSH Terms]';
  template.openalex = { enabled: false, query: openAlexQuery, filters: { type: 'article', is_oa: true } };
  template.pubmed = { query: pubmedQuery, datetype: 'pdat' };
  await fs.writeFile(path.join(root, 'config/paperecho.config.json'), JSON.stringify(template));
  const env = {}, config = new ConfigService({root,env}), secrets = new SecretService({root,env}), app = ui();
  const headers = [];
  app.setApi(async (url, payload) => {
    if (url === '/api/settings') return payload ? config.updateMany(payload.updates) : config.list();
    if (url === '/api/credentials') return payload ? payload.action === 'clear' ? secrets.clear(payload.id) : secrets.replace(payload.id, payload.value) : secrets.list();
    if (url === '/api/sources/openalex/test') return testOpenAlexConnection({secrets,fetchImpl:async (_url, options) => {
      headers.push(options.headers.Authorization);
      return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify({results:[{id:'https://openalex.org/W1',title:'Fixture'}],meta:{count:1}})};
    }});
    throw new Error(`Unexpected fixture endpoint: ${url}`);
  });
  const card = () => app.main.querySelectorAll('.settings-section').find(node => node.textContent.includes('保存 OpenAlex'));
  const action = (node, text) => { const found = node.querySelectorAll('button').find(button => button.textContent === text); assert.ok(found, text); return found; };
  const keyRow = () => app.main.querySelector('[data-credential="OPENALEX_API_KEY"]');
  await app.settings('common', 'databases');
  const pick = id => app.main.querySelector('.settings-editor-picker').querySelectorAll('button').find(node => node.getAttribute('aria-controls') === `source-editor-${id}`);
  assert.equal(card().hidden, true);
  await pick('openalex').click();
  assert.equal(card().hidden, false);
  assert.equal(pick('openalex').getAttribute('aria-pressed'), 'true');
  const fields = card().querySelector('.feature-fields');
  assert.equal(Boolean(fields.hidden), false);
  assert.equal(card().dataset.enabled, 'false');
  assert.equal(Boolean(action(card(), '保存 OpenAlex').hidden), false);
  const footer = card().querySelector('.settings-action-row');
  assert.equal(footer.querySelectorAll('button').includes(action(card(), '测试 OpenAlex 连接')), true);
  assert.equal(footer.querySelectorAll('button').includes(action(card(), '保存 OpenAlex')), true);
  assert.equal(fields.children[0].className, 'source-credential');
  const [help] = card().querySelectorAll('details');
  assert.equal(card().querySelectorAll('details').length, 1);
  assert.match(card().querySelector('.feature-fields').textContent, /每页记录数.*每次请求上限.*每次分页上限/);
  assert.doesNotMatch(card().textContent, /检索式|高级检索设置/);
  assert.equal(help.querySelector('summary').textContent, '使用说明');
  assert.match(help.textContent, /匿名访问仅能获取第一页/);
  const options = sourceEnablement(app).querySelector('.source-options');
  const checkbox = options.querySelectorAll('input').find(node => node.value === 'openalex');
  const pageSize = fields.querySelectorAll('input').find(node => node.type === 'number');
  pageSize.value = '20';
  await pick('crossref').click();
  assert.equal(card().hidden, true);
  assert.equal((await config.list()).find(row => row.id === 'openalex.enabled').value, false);
  await pick('openalex').click();
  assert.equal(checkbox.checked, false);
  assert.equal(pageSize.value, '20');
  assert.equal(pick('openalex').querySelector('.settings-editor-dirty').hidden, false);
  await action(card(), '保存 OpenAlex').click();
  assert.equal(pick('openalex').querySelector('.settings-editor-dirty').hidden, true);
  assert.equal((await config.list()).find(row => row.id === 'openalex.enabled').value, false);
  await enableSource(app, 'openalex', true);
  assert.equal((await config.list()).find(row => row.id === 'openalex.enabled').value, true);
  assert.deepEqual((await config.list()).find(row => row.id === 'sources.override').value, ['pubmed_pmc','rss','openalex']);
  const openAlex = loadOpenAlexConfig({ root });
  assert.equal(openAlex.query, openAlexQuery);
  const pubmed = new URL(buildNcbiESearchUrl(loadPubMedPmcSearchConfig({ root })));
  assert.equal(pubmed.searchParams.get('term'), pubmedQuery);
  assert.equal(pubmed.searchParams.get('datetype'), 'pdat');
  assert.ok(pubmed.searchParams.get('mindate') && pubmed.searchParams.get('maxdate'));
  const requests = [];
  const result = await fetchOpenAlex({ ...openAlex, diagnostics_enabled: false }, {
    fetchImpl: async url => {
      requests.push(new URL(url));
      return new Response(JSON.stringify({ results: [], meta: { count: 0 } }));
    },
  });
  assert.equal(result.failed.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get('search.exact'), openAlexQuery);
  assert.match(requests[0].searchParams.get('filter'), /type:article.*from_publication_date:.*is_oa:true/);
  const invalid = await fetchOpenAlex({ ...openAlex, query: 'gra*phene' }, { fetchImpl: async () => assert.fail('Invalid query reached HTTP') });
  assert.equal(invalid.failed[0].stage, 'compiler');
  assert.match(invalid.failed[0].error, /malformed_wildcard/);
  for (const key of ['fixture-first', 'fixture-second']) {
    const row = keyRow();
    if (row.querySelector('input').value === '' && (await secrets.list()).find(item => item.id === 'OPENALEX_API_KEY').configured) await action(row, '修改').click();
    const input = row.querySelector('input'); input.value = key; input.oninput();
    await action(row, '保存密钥').click();
    assert.equal((await secrets.list()).find(item => item.id === 'OPENALEX_API_KEY').configured, true);
    assert.ok(!app.main.textContent.includes(key));
  }
  await action(card(), '测试 OpenAlex 连接').click();
  assert.deepEqual(headers, ['Bearer fixture-second']);
  await action(keyRow(), '清除凭据').click();
  assert.equal((await secrets.list()).find(item => item.id === 'OPENALEX_API_KEY').configured, false);
  await action(card(), '测试 OpenAlex 连接').click();
  assert.deepEqual(headers, ['Bearer fixture-second', undefined]);
  await enableSource(app, 'openalex', false);
  assert.deepEqual((await config.list()).find(row => row.id === 'sources.override').value, ['pubmed_pmc','rss']);
  assert.ok(!(await fs.readFile(path.join(root, 'config/paperecho.config.json'), 'utf8')).includes('fixture-second'));
  assert.equal(loadOpenAlexConfig({ root }).query, openAlexQuery);
  assert.equal(Boolean(action(card(), '保存 OpenAlex').hidden), false);
  assert.doesNotMatch(app.main.textContent, /页面暂不可用/);
});

function credentialUi({ id = 'SMTP_PASS', configured = true, storageClass = configured ? 'local-managed' : 'unconfigured', writable = true } = {}) {
  const app = ui(), calls = [], item = { id, configured, storageClass, writable };
  let fail = false, refreshFail = false;
  app.setApi(async (url, payload) => {
    if (!payload) { if (refreshFail) throw new Error('private-refresh-detail'); return [{ ...item }]; }
    calls.push(payload);
    if (fail) throw new Error(payload.value);
    item.configured = payload.action !== 'clear'; item.storageClass = item.configured ? 'local-managed' : 'unconfigured';
    return { id, configured: item.configured, status: item.configured ? 'replaced' : 'cleared', savedToFile: true, currentServiceUpdated: true };
  });
  const row = app.appendCredentialEditor(app.main, { ...item });
  return { ...app, row, calls, item, input: row.querySelector('input'), save: row.querySelectorAll('button').find(node => node.textContent === '保存密钥'), fail: value => { fail = value; }, refreshFail: value => { refreshFail = value; } };
}
for (const configured of [true, false]) test(`credential ${configured ? 'configured' : 'unconfigured'} uses empty password, confirmed save and separate clear`, async () => {
  const app = credentialUi({ configured }); const editor = app.row.querySelector('.credential-editor');
  assert.equal(editor.hidden, configured); assert.equal(app.input.value, ''); assert.equal(app.input.getAttribute('value'), null);
  assert.equal(app.save.disabled, true); await app.save.click(); assert.equal(app.calls.length, 0);
  if (configured) {
    await byText(app.row, '修改').click(); assert.equal(app.document.activeElement, app.input);
    app.input.value = 'discard-dummy'; app.input.oninput(); await byText(editor, '取消').click();
    assert.equal(app.calls.length, 0); assert.equal(app.input.value, ''); assert.equal(editor.hidden, true);
    await byText(app.row, '修改').click(); assert.equal(app.input.value, '');
  }
  const typed = '  dummy-with-space  '; app.input.value = typed; app.input.oninput(); await app.save.click();
  assert.equal(app.calls.length, 1); assert.equal(app.calls[0].value === typed, true, 'submit without trimming');
  assert.equal(app.input.value, ''); assert.equal(editor.hidden, true); assert.equal(app.save.disabled, true);
  assert.equal(app.document.activeElement, byText(app.row, '修改'));
  assert.equal(app.notice.dataset.kind, 'success'); assert.equal(app.notice.textContent, '凭据已保存。');
  assert.equal(app.main.textContent.includes(typed), false); assert.equal(byText(app.row, '修改').hidden, false);
  await byText(app.row, '清除凭据').click(); assert.equal(app.calls.at(-1).action, 'clear');
  assert.equal(app.calls.at(-1).value, undefined); assert.equal(editor.hidden, false); assert.equal(app.input.value, ''); assert.equal(app.save.disabled, true);
});
test('credential failures retain only editable input; retry succeeds and refresh failure never claims success', async () => {
  const app = credentialUi(); await byText(app.row, '修改').click(); app.fail(true);
  const typed = 'private-dummy-edit'; app.input.value = typed; app.input.oninput(); await app.save.click();
  assert.equal(app.item.configured, true); assert.equal(app.input.value === typed, true); assert.equal(app.save.disabled, false);
  assert.equal(app.notice.dataset.kind, 'error'); assert.equal(app.row.textContent.includes(typed), false); assert.match(app.row.querySelector('.credential-field').textContent, /凭据操作未完成/);
  app.fail(false); await app.save.click(); assert.equal(app.input.value, ''); assert.equal(app.row.querySelector('.credential-editor').hidden, true);
  await byText(app.row, '修改').click(); app.input.value = 'refresh-dummy'; app.input.oninput(); app.refreshFail(true); await app.save.click();
  assert.equal(app.input.value, ''); assert.equal(app.notice.dataset.kind, 'error'); assert.match(app.row.querySelector('.credential-field').textContent, /状态刷新未完成/); assert.doesNotMatch(app.row.querySelector('.field-error').textContent, /private-refresh-detail|已保存/);
});
test('credential external, unknown, absent provenance and readonly references never offer an input', () => {
  for (const storageClass of ['external-managed', 'unknown', undefined]) {
    const app = ui(); app.appendCredentialEditor(app.main, { id: 'SMTP_PASS', configured: true, writable: true, storageClass });
    assert.equal(app.main.querySelectorAll('input,button').length, 0);
    assert.match(app.main.textContent, storageClass === 'external-managed' ? /由外部环境管理/ : /来源无法确认/);
  }
  const app = credentialUi({ writable: false }); assert.equal(app.input, null);
  assert.equal(app.appendCredentialEditor(app.main, { id: 'PATH', configured: false, writable: true, storageClass: 'unconfigured' }), null);
});
test('every registered credential uses one editor contract and switching Settings clears drafts', async () => {
  const ids = ['TITLE_TRANSLATION_API_KEY', 'PREFERENCE_LEARNING_API_KEY', 'SEMANTIC_SCHOLAR_API_KEY', 'EASYSCHOLAR_SECRET_KEY', 'ZOTERO_API_KEY', 'SMTP_PASS', 'QQ_BOT_APP_SECRET', 'WXPUSHER_APP_TOKEN', 'FEISHU_WEBHOOK_URL', 'FEISHU_SIGNING_SECRET', 'WECOM_WEBHOOK_URL'];
  for (const id of ids) {
    const app = credentialUi({ id }); await byText(app.row, '修改').click();
    assert.equal(app.input.type, 'password'); assert.equal(app.input.value, ''); assert.equal(app.save.disabled, true);
    app.input.value = 'disposable-draft'; app.input.oninput();
    app.setApi(async () => []); await app.settings('common', 'databases'); assert.equal(app.input.value, ''); assert.equal(app.save.disabled, true);
  }
});
test('notification credential drafts remain masked while switching in-page and clear when leaving Settings', async () => {
  const { app, calls } = notificationUiFixture();
  await app.settings('connections', 'email');
  const panel = channelPanel(app, 'email');
  await channelToggle(panel).click();
  await byText(panel, '修改').click();
  const input = panel.querySelectorAll('input').find(node => node.type === 'password');
  input.value = 'discard-on-leave'; input.oninput();
  await channelPicker(app, 'qq').click();
  assert.equal(panel.hidden, true);
  assert.equal(channelPanel(app, 'qq').querySelectorAll('input').find(node => node.type === 'password').value, '');
  await channelPicker(app, 'email').click();
  assert.equal(input.value, 'discard-on-leave');
  assert.equal(panel.textContent.includes(input.value), false);
  app.main.replaceChildren(panel);
  app.setApi(async () => []);
  await app.settings('common', 'databases');
  assert.equal(input.value, '');
  assert.equal(calls.length, 0);
});

test('RSS Settings preserve optional venue on repeated edits without copying Feed names', async () => {
  const app = ui(); const calls = [];
  const sources = [
    { name: 'Combined research feed', url: 'https://example.org/rss?query=public', enabled: true },
    { name: 'Journal Feed', url: 'https://example.org/journal', enabled: true, publicationTitle: 'Journal of Neuroinflammation' },
  ];
  app.setApi(async (url, payload) => {
    if (url === '/api/credentials') return [];
    if (payload) { calls.push(payload); sources.splice(0, sources.length, ...structuredClone(payload.updates[0].value)); return { saved: true }; }
    return [{ category: 'RSS', available: true, id: 'rss.sources', description: 'RSS 来源列表', type: 'rss', value: sources, validation: {} }];
  });
  await app.settings('common', 'rss');
  let rows = app.main.querySelectorAll('.rss-row');
  assert.match(rows[0].textContent, /Feed 名称（订阅源显示名称）.*期刊名称 \/ Publication Title（可选）/);
  const venueInput = row => row.querySelectorAll('input').find(input => input.maxLength === 200);
  assert.equal(venueInput(rows[0]).placeholder, '综合来源可留空');
  assert.doesNotMatch(rows[0].textContent, /综合来源可留空/);
  assert.equal(venueInput(rows[0]).value, ''); assert.equal(venueInput(rows[1]).value, sources[1].publicationTitle);
  await byText(app.main.querySelector('[data-source-editor=rss]'), '保存本组').click();
  assert.equal(calls.length, 0);
  const enabled = rows[0].querySelectorAll('input').find(input => input.type === 'checkbox');
  enabled.checked = false; enabled.onchange();
  await byText(app.main.querySelector('[data-source-editor=rss]'), '保存本组').click();
  assert.equal(sources[0].enabled, false);
  assert.deepEqual(Object.keys(sources[0]).sort(), ['enabled', 'name', 'url']);
  app.main.replaceChildren(); await app.settings('common', 'rss'); rows = app.main.querySelectorAll('.rss-row');
  const venue = venueInput(rows[0]); venue.value = 'Science Advances'; venue.oninput();
  await byText(app.main.querySelector('[data-source-editor=rss]'), '保存本组').click();
  assert.equal(sources[0].name, 'Combined research feed'); assert.equal(sources[0].publicationTitle, 'Science Advances');
  assert.equal(sources[0].url, 'https://example.org/rss?query=public');
  assert.deepEqual(Array.from(calls[1].updates, entry => entry.id), ['rss.sources']);
  app.main.replaceChildren(); await app.settings('common', 'rss'); rows = app.main.querySelectorAll('.rss-row');
  assert.equal(venueInput(rows[0]).value, 'Science Advances');
  venueInput(rows[0]).value = ''; venueInput(rows[0]).oninput();
  await byText(app.main.querySelector('[data-source-editor=rss]'), '保存本组').click(); assert.equal(sources[0].publicationTitle, '');
  assert.equal(sources[1].publicationTitle, 'Journal of Neuroinflammation');
});
test('RSS Settings confirm deletion, preserve drafts and move focus after adding or removing a subscription', async () => {
  let allowDelete = false;
  const app = ui({ confirm: message => { assert.match(message, /保存本组后生效/); return allowDelete; } });
  const sources = [
    { name: 'First', url: 'https://example.org/first', enabled: true },
    { name: 'Second', url: 'https://example.org/second', enabled: true },
  ];
  app.setApi(async url => url === '/api/credentials' ? [] : [
    { category: 'RSS', available: true, id: 'rss.sources', description: 'RSS 来源列表', type: 'rss', value: sources, validation: {} },
  ]);
  await app.settings('common', 'rss');
  const panel = app.main.querySelector('[data-source-editor=rss]');
  const rows = () => panel.querySelectorAll('.rss-row');
  const name = index => rows().at(index).querySelector('input');
  const remove = index => byText(rows().at(index), '删除该订阅').click();
  const add = byText(panel, '添加 RSS');

  await add.click();
  assert.equal(rows().length, 3);
  assert.equal(app.document.activeElement, name(-1));
  name(0).value = 'Edited feed'; name(0).oninput();
  await remove(0);
  assert.equal(rows().length, 3);
  assert.equal(name(0).value, 'Edited feed');
  allowDelete = true;
  await remove(0);
  assert.equal(sources.length, 2, 'confirmed deletion remains a draft until Save');
  assert.equal(name(0).value, 'Second');
  assert.equal(app.document.activeElement, name(0));
  await remove(-1);
  assert.equal(app.document.activeElement, name(-1));
  await remove(0);
  assert.equal(rows().length, 0);
  assert.equal(app.document.activeElement, add);
});
test('Feedback and Manual cards render shared translated venue metadata and escaped text', async () => {
  for (const section of ['normal','manual']) {
    const app=ui();
    const metadata=getReviewDisplayMetadata({title:'Synthetic <img src=x onerror=alert(1)> paper',translated_title:'统一中文副标题',source_platform:'rss',journal:'AAAS: Science Advances: Table of Contents',publicationTitle:'Science Advances'});
    const item={...papers(1)[0],...metadata,needsReview:section==='manual',manualReviewPending:section==='manual',pendingReview:section==='manual'};
    app.setApi(async()=>({runId:'display-fixture',total:1,items:[item]}));
    await app.paperReview(section === 'manual');
    assert.match(app.main.textContent,/统一中文副标题/);assert.match(app.main.textContent,/Science Advances · RSS/);
    assert.doesNotMatch(app.main.textContent,/AAAS:|Table of Contents|Latest Results/);
    assert.equal(app.main.querySelector('h3').textContent,item.title);
    assert.equal(work(app.main).querySelector('select'), null);
    assert.equal(work(app.main).querySelectorAll('summary')[1].textContent, '评级依据');
    assert.equal(work(app.main).querySelectorAll('[aria-pressed="false"]').length, 4);
    assert.equal(app.main.querySelectorAll('img').length,0);
  }
});

test('untitled Manual card uses existing fallback and saves its stable paper ID', async () => {
  const app=ui(),calls=[],item={...papers(1)[0],id:'stable-untitled',title:'',translatedTitle:'',doi:'',pmid:'',url:'https://example.org/untitled',pendingReview:true,manualReviewPending:true};
  app.setApi(async(url,payload)=>{if(payload){calls.push(payload);return {saved:true,decisionRevision:1,manualGrade:'B',effectiveGrade:'B'};}return {runId:'fixture',total:1,items:[item]};});
  await app.paperReview(true,'manual');
  assert.match(app.main.textContent,/原始标题未提供/);assert.match(app.main.textContent,/来源链接：https:\/\/example.org\/untitled/);
  await byText(app.main,'B').click();assert.equal(calls[0].paperId,'stable-untitled');assert.equal(calls[0].manualGrade,'B');assert.equal(item.title,'');
});
const byText = (root, text) => root.querySelectorAll('button').find((node) => node.textContent === text);
const work = (root) => root.querySelector('.review-workspace');
const currentTitle = (root) => root.querySelector('article')?.querySelector('h3')?.textContent;
async function key(workspace, value, target = workspace, extra = {}) {
  const event = { key: value, target, preventDefault() { this.defaultPrevented = true; }, ...extra };
  workspace.listeners.keydown(event); await new Promise((resolve) => setImmediate(resolve)); return event;
}
test('Weekly view model reuses unified decisions ahead of stale final grades and legacy aliases', async () => {
  const source = papers(10).map((item, i) => ({ ...item, title: `paper-${i}`, rule_grade: 'B专题相关', final_grade: 'C领域相关', llm_review_grade: 'A', semantic_grade: 'D', semantic_reason: '原有依据', doi: `10.1234/${i}` }));
  const flags = [{ needs_human_review: true }, { needsHumanReview: true }, { review_required: true }, { reviewRequired: true }, { semantic_review: { needs_human_review: true } }, { semantic_review: { review_required: true } }, { semantic_mismatch: true }, { semantic_rescue: true }];
  source.forEach((item, i) => Object.assign(item, flags[i] || {}));
  const before = JSON.stringify(source); const query = new ReviewQueryService({ root: process.cwd(), feedback: { current: async () => [] }, rules: {} });
  query.latestWeeklyData = async () => ({ run: { runId: 'fixture' }, items: source });
  const data = await query.weekly();
  assert.deepEqual(data.items.map((item) => item.needsReview), source.map((item) => getWeeklyReviewEvidence(item).needsReview));
  assert.equal(data.items.filter((item) => item.needsReview).length, 10);
  assert.equal(data.items.filter((item) => item.legacyReviewEvidence).length, 2);
  assert.equal(data.items[0].ruleGrade, 'B'); assert.equal(data.items[0].semanticGrade, 'A'); assert.equal(data.items[0].finalGrade, 'B'); assert.equal(data.items[0].effectiveGrade, null); assert.equal(data.items[0].runGrade, 'B');
  assert.equal(data.items[0].reviewReason, '原有依据'); assert.equal(JSON.stringify(source), before);
  query.rules = { list: async () => [{ status: 'pending' }, { status: 'candidate' }, { status: 'accepted' }] };
  assert.equal(data.items.filter((item) => item.manualReviewPending).length, 10);
  assert.deepEqual({ ...(await query.pendingSummary()) }, { normal: 0, manual: 10, rules: 2 });
});
test('manual queue scopes history to current items and retains completed results across reload', async (t) => {
  const base = new URL('./runs/control-review/', import.meta.url); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(fileURLToPath(base), 'pending-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const feedback = new FeedbackService({ reviewRoot: root });
  const source = papers(142).map((item, i) => ({ ...item, final_grade: 'B', rule_grade: 'B', llm_review_grade: i < 10 ? 'A' : 'B', semantic_mismatch: i % 2 === 0, semantic_rescue: i % 2 === 1, needsHumanReview: i < 10 }));
  await finalizePendingPaperReview({ reviewRoot: root, items: source.map((item) => ({ ...item, review_required: true })) });
  await feedback.submitPaperBatch(source.slice(0, 10).map((paper, i) => ({ kind: 'manual_grade', paper, manualGrade: 'B', expectedRevision:null, requestId: `historic-${i}` })));
  const held = ['first', 'second', 'processed'].map((name) => ({ title: `Synthetic pending ${name}`, doi: `10.1234/pending-${name}`, grade: 'C', final_grade: 'C', rule_grade: 'C', llm_review_grade: 'C', review_required: true }));
  await finalizePendingPaperReview({ reviewRoot: root, items: held });
  await feedback.submit({ kind: 'manual_grade', paper: held[2], manualGrade: 'D', expectedRevision:null, requestId: 'already-d' });
  const query = new ReviewQueryService({ root, reviewRoot: root, feedback, rules: { list: async () => [] } });
  query.latestWeeklyData = async () => ({ run: { runId: 'fixture' }, report: {}, items: source });
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(value)); };
  await write(path.join(query.runRoot, 'current-held', 'run_group.json'), { schemaVersion: 1, runId: 'current-held', pipelineMode: 'desktop', feedbackContractVersion: 1, startedAt: '2026-10-01T05:00:00Z', artifacts: [{ kind: 'pipeline', rootKey: 'research', path: 'pipeline/current-held' }] });
  await write(path.join(query.researchRoot, 'pipeline/current-held/run_report.json'), { run_id: 'current-held' });
  await write(path.join(query.researchRoot, 'pipeline/current-held/triaged_items.json'), held.slice(0, 2).map(item => ({ ...item, pre_llm_skip_writeback: false })));
  const app = ui();
  app.setApi(async (url, payload) => {
    if (url === '/api/pending-summary') return query.pendingSummary();
    if (!payload) { const params = new URL(url, 'http://local').searchParams; return query.weekly({ offset: Number(params.get('offset') || 0), limit: Number(params.get('limit') || 50), view: params.get('view') ?? 'weekly', focus:params.get('focus'), orderAt:params.get('orderAt') }); }
    return feedback.submit({ kind: 'manual_grade', paper: await query.resolvePaper(payload.runId, payload.paperId), ...payload });
  });
  const before = await query.weekly({ limit: 200 });
  assert.equal(before.items.filter((item) => item.needsReview && !item.pendingReview).length, 0);
  assert.equal(before.items.filter((item) => item.manualGrade === 'B').length, 10);
  assert.equal(before.items.filter((item) => item.legacyReviewEvidence).length, 142);
  assert.equal(before.items.filter((item) => item.manualReviewPending).length, 2);
  assert.equal((await query.pendingSummary()).manual, 2);
  assert.equal((await app.loadPendingSummary()).manual, 2);
  await app.paperReview(true);
  assert.equal(currentTitle(app.main), held[0].title);
  assert.equal(work(app.main).querySelectorAll('article').length, 1);
  assert.equal(work(app.main).querySelectorAll('.review-badge').length, 1);
  await byText(app.main, 'A').click();
  assert.equal(currentTitle(app.main), held[1].title);
  assert.equal((await query.pendingSummary()).manual, 1);
  const remaining = await query.weekly({ limit: 200 });
  assert.equal(remaining.items.find((item) => item.manualReviewPending).id, before.items.at(-1).id);
  await byText(app.main, 'D').click();
  assert.equal(work(app.main).querySelectorAll('article').length, 1);
  assert.equal((await query.pendingSummary()).manual, 0);
  const rated = await query.weekly({ view: 'rated', limit: 200 });
  assert.ok(rated.items.some(item => item.doi === held[0].doi && item.manualGrade === 'A'));
  assert.ok(rated.items.some(item => item.doi === held[1].doi && item.manualGrade === 'D'));
  app.main.replaceChildren();
  await app.paperReview();
  assert.equal(work(app.main).querySelectorAll('article').length, 1);
  assert.equal(work(app.main).querySelectorAll('.review-badge').length, 0);
  const completedSummary = await app.loadPendingSummary();
  assert.equal(completedSummary.manual, 0);
  assert.equal(app.completionPlan('normal', completedSummary).actions.some(action => action.route === 'feedback/rating/manual'), false);
  assert.equal((await readPendingPaperReview(root)).records.length, 145);
  const decided = rated.items.find(item => item.doi === held[0].doi);
  await feedback.submit({ kind: 'manual_grade', paper: await query.resolvePaper(rated.runId, decided.id),
    expectedRevision: decided.decisionRevision, manualGrade: 'B', requestId: 'held-revision' });
  assert.equal((await readCanonicalFeedback(root)).history.length, 14);
  assert.equal((await query.weekly({ view: 'rated', limit: 200 })).items.find(item => item.id === decided.id).manualGrade, 'B');
});
function summaryFixture(items, runId = 'fixture') {
  return async (url) => {
    const params = new URL(url, 'http://local').searchParams;
    const query = (params.get('query') || '').normalize('NFKC').toLowerCase().split(/\s+/u).filter(Boolean);
    const visible = items.filter(item => ['A','B','C'].includes(item.finalGrade) && query.every(term =>
      [item.title,item.translatedTitle,item.journal || item.feedDisplayName,item.source,item.doi].join(' ').normalize('NFKC').toLowerCase().includes(term)));
    const counts = Object.fromEntries(['A','B','C'].map(grade => [grade, visible.filter(item => item.finalGrade === grade).length]));
    const matches = params.get('grade') === 'all' ? visible : visible.filter(item => item.finalGrade === params.get('grade'));
    const offset = Number(params.get('offset'));
    return { total: matches.length, counts, runId, items: matches.slice(offset, offset + Number(params.get('limit'))) };
  };
}
test('Literature shows only compact A/B/C cards and filters without feedback actions', async () => {
  const app = ui(); const items = papers(101); items[100].finalGrade = 'D';
  items[1].source = '';
  items[0].abstract = '不应显示的摘要'; items[0].reviewReason = '不应显示的复审依据';
  app.setApi(summaryFixture(items)); await app.weekly();
  assert.equal(app.main.querySelectorAll('article').length, 50);
  assert.equal(app.main.querySelector('.run-summary'), null);
  assert.doesNotMatch(app.main.textContent, /本次运行|来源未标注/);
  assert.equal(app.main.children[1].querySelector('.grade-filters'), app.main.querySelector('.grade-filters'));
  assert.doesNotMatch(app.main.textContent, /去反馈|前往论文反馈|保存反馈|升级 1|D级|不应显示的摘要|不应显示的复审依据|作者：|Zotero：/);
  assert.ok(app.main.textContent.indexOf(items[0].title) < app.main.textContent.indexOf(items[0].translatedTitle));
  assert.match(app.main.querySelector('section').className, /document-column/);
  const filter = byText(app.main, 'A级 34');
  filter.focus();
  await filter.click();
  assert.equal(app.main.querySelectorAll('article').length, 34);
  assert.equal(byText(app.main, 'A级 34'), filter);
  assert.equal(app.document.activeElement, filter);
  assert.equal(filter.getAttribute('aria-pressed'), 'true');
  assert.match(app.main.textContent, /1–34 \/ 34/);
});
test('Workspace renders saved title translations and uses the original title when no complete translation exists', async () => {
  const app = ui();
  const source = [
    { ...papers(2)[0], title: 'A synthetic article with a complete translation', translatedTitle: '已保存的完整译文' },
    { ...papers(2)[1], title: 'An untranslated synthetic article', translatedTitle: '' },
  ];
  const items = source.map(item => ({ ...item, ...getReviewDisplayMetadata(item) }));
  app.setApi(summaryFixture(items, 'translation-fixture'));
  await app.weekly();
  const [translated, untranslated] = app.main.querySelectorAll('.literature-item');
  assert.equal(translated.querySelector('.paper-title').textContent, source[0].title);
  assert.equal(translated.querySelector('.translated-title').textContent, source[0].translatedTitle);
  assert.equal(untranslated.querySelector('.paper-title').textContent, source[1].title);
  assert.equal(untranslated.querySelector('.translated-title'), null);
});
test('Workspace displays known semantic review states without inventing a grade', async () => {
  for (const [fields, expected] of [
    [{ llm_review: { llm_review_grade: 'D' } }, 'D'],
    [{ semantic_stage_status: 'skipped' }, '未执行'],
    [{ semantic_stage_status: 'failed' }, '评级失败'],
    [{ semantic_source: 'llm_title_review_missing' }, '未返回有效评级'],
    [{}, '未提供'],
  ]) {
    const app = ui();
    const item = { ...papers(1)[0], semanticGrade: '', ...fields };
    const evidence = getWeeklyReviewEvidence(item);
    app.setApi(async () => ({ runId: 'semantic-status-fixture', total: 1, items: [{ ...item, ...evidence, reviewScopeBucket: 'manual', pendingReview: true }] }));
    await app.paperReview(true, 'manual');
    assert.equal(app.main.querySelector('.grade-value-semantic').textContent, expected);
  }
});
test('Literature sends bounded search requests, intersects grades, and resets pagination', async () => {
  const app = ui();
  const items = papers(61);
  items[0].journal = '';
  items[0].feedDisplayName = 'Environmental Pollution';
  items[1].journal = 'Environmental Pollution';
  items[2].title = '<img src=x onerror=alert(1)>';
  const requests = [];
  const respond = summaryFixture(items, 'search');
  app.setApi(async (url) => { requests.push(url); return respond(url); });
  await app.weekly();
  const search = app.main.querySelector('input');
  const range = app.main.querySelector('.literature-range');
  const type = async (value) => {
    search.value = value; search.listeners.input();
    for (let tries = 0; tries < 30 && app.main.querySelector('.document-list').getAttribute('aria-busy'); tries += 1)
      await new Promise(resolve => setTimeout(resolve, 15));
  };
  await byText(app.main, '下一页').click();
  assert.equal(range.textContent, '51–61 / 61');
  await type('ｅＮＶＩＲＯＮＭＥＮＴＡＬ 10.1234/test');
  assert.equal(range.textContent, '1–1 / 1');
  assert.equal(currentTitle(app.main), items[0].title);
  await byText(app.main, 'B级 0').click();
  assert.equal(range.textContent, '0–0 / 0');
  assert.match(app.main.textContent, /没有匹配的文献/);
  await type('Environmental Pollution');
  assert.equal(currentTitle(app.main), items[1].title);
  assert.equal(byText(app.main, 'B级 1').getAttribute('aria-pressed'), 'true');
  await byText(app.main, '全部 2').click();
  await type('<img src=x');
  assert.equal(currentTitle(app.main), items[2].title);
  assert.equal(app.main.querySelectorAll('img').length, 0);
  await type('');
  assert.equal(range.textContent, '1–50 / 61');
  assert.equal(requests.length, 8);
  assert.ok(requests.every(url => url.includes('view=summary') && url.includes('limit=50')));
});
test('Literature resets to the first page if the run changes during pagination', async () => {
  const app = ui(); const items = papers(1000); const requests = [];
  const first = summaryFixture(items, 'first');
  const updated = summaryFixture(items.slice(0, 75), 'changed');
  app.setApi(async (url) => {
    requests.push(url);
    return (requests.length === 1 ? first : updated)(url);
  });
  await app.weekly();
  assert.equal(app.main.querySelectorAll('article').length, 50);
  assert.equal(requests.length, 1);
  await byText(app.main, '下一页').click();
  assert.match(requests[1], /offset=50/);
  assert.match(requests[2], /offset=0/);
  assert.equal(app.main.querySelector('.literature-range').textContent, '1–50 / 75');
});
test('single-paper navigation shows positions and hides inapplicable controls for empty and single queues', async () => {
  for (const total of [0, 1, 2, 26]) {
    const app = ui();
    app.setApi(async () => ({ runId: 'fixture', total, items: papers(Math.min(25, total)) }));
    await app.paperReview();
    const navigation = app.main.querySelector('.rating-navigation');
    assert.equal(navigation.hidden, !total);
    assert.equal(byText(navigation, '下一篇').hidden, total <= 1);
    assert.equal(app.main.querySelectorAll('article').length, Math.min(total, 1));
    if (total) assert.match(navigation.textContent, new RegExp(`第 1 / ${total} 篇`));
  }
});

test('a completed queue announces completion on entry and still allows reviewing saved grades', async () => {
  const app = ui();
  const items = papers(2).map(item => ({ ...item, manualGrade:'B', canUndoRating:true }));
  app.setApi(async () => ({ runId:'fixture', total:2, items, offset:0, focusPaperId:null, orderAt:10, unratedTotal:0 }));
  await app.paperReview();
  assert.match(app.document.activeElement.textContent, /本次文献评级已完成/);
  assert.equal(currentTitle(app.main), items[0].title);
  await byText(app.main, '下一篇').click();
  assert.equal(currentTitle(app.main), items[1].title);
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'true');
});

test('manual entry focuses the pending identity with no extra read; a failed move preserves the card', async () => {
  const app = ui(), items = papers(26), requests = [];
  let resolvePage;
  let rejectPage;
  app.setApi(async (url) => {
    const params = new URL(url, 'http://local').searchParams;
    requests.push(params);
    if (params.has('focus')) return { items: items.slice(25), total: 26, offset: 25, focusPaperId: '25', orderAt: 0, unratedTotal: 26 };
    return new Promise((resolve, reject) => { resolvePage = resolve; rejectPage = reject; });
  });
  await app.paperReview(true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].get('focus'), 'manual');
  const target = app.main.querySelector('.paper-title');
  assert.equal(app.document.activeElement, target);
  assert.equal(target.parentElement.scrollCount, 1);
  const previous = byText(app.main, '上一篇');
  previous.focus();
  const failure = previous.click();
  await previous.click();
  assert.equal(requests.length, 2);
  rejectPage(new Error('offline')); await failure;
  assert.equal(app.main.querySelector('.paper-title'), target);
  assert.equal(previous.disabled, false);
  assert.match(app.main.textContent, /无法切换文献/);
  const retry = previous.click();
  resolvePage({ items: items.slice(0, 25), total: 26 });
  await retry;
  assert.equal(requests.length, 3);
  assert.equal(requests[2].get('offset'), '0');
  assert.ok(!requests[2].has('focus'));
  assert.equal(currentTitle(app.main), items[24].title);
  assert.equal(app.document.activeElement, app.main.querySelector('.paper-title'));
});

test('manual entry can retry a failed lookup and keeps the first item when the target is gone', async () => {
  const app = ui();
  const items = papers(2).map(item => ({ ...item, manualReviewPending: false }));
  let attempts = 0;
  app.setApi(async (url) => {
    assert.equal(new URL(url, 'http://local').searchParams.get('focus'), 'manual');
    if (++attempts === 1) throw new Error('offline');
    return { items, total: 2, offset: 0, focusPaperId: null };
  });
  await app.paperReview(true);
  await byText(app.main, '重新读取').click();
  assert.equal(attempts, 2);
  assert.match(app.main.textContent, /当前没有待人工复核文献/);
  assert.equal(app.main.querySelectorAll('article').length, 1);
  assert.equal(currentTitle(app.main), items[0].title);
});

test('sequential rating advances across batches, skips rated papers, and preserves edits on return', async () => {
  const app = ui();
  const items = papers(28).map((item, i) => ({ ...item, manualGrade: i < 23 || i === 24 || i === 26 ? 'B' : null, automaticGrade:'C' }));
  const calls = [], pages = [];
  app.setApi(async (url, payload) => {
    if (payload) {
      calls.push(payload);
      const result = { saved: true, manualGrade: payload.manualGrade ?? null, decisionRevision: calls.length,
        canUndoRating: !payload.undo, effectiveGrade: payload.manualGrade ?? 'C' };
      Object.assign(items.find(paper => paper.id === payload.paperId), result);
      return result;
    }
    const params = new URL(url, 'http://local').searchParams;
    pages.push(params);
    const offset = Number(params.get('offset'));
    const focus = params.get('focus');
    const target = focus ? items.findIndex((item, i) => i >= offset && !item.manualGrade) : -1;
    const start = target < 0 ? offset : Math.floor(target / 25) * 25;
    return { runId:'fixture', total:items.length, items:structuredClone(items.slice(start, start+25)),
      offset:start, focusPaperId:items[target]?.id, orderAt:1, unratedTotal:items.filter(item => !item.manualGrade).length };
  });
  await app.paperReview();
  assert.equal(currentTitle(app.main), items[23].title);
  assert.equal(app.main.querySelectorAll('article').length, 1);
  const original = app.main.querySelector('article');
  await byText(original, 'A').click();
  assert.equal(currentTitle(app.main), items[25].title);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].get('offset'), '25');
  assert.equal(pages[1].get('orderAt'), '1');
  assert.equal(calls[0].paperId, '23');
  await byText(original, 'A').click();
  await byText(app.main, 'A').click({ detail: 2 });
  await key(app.main.querySelector('article'), '1', app.main.querySelector('article'), { repeat:true });
  assert.equal(calls.length, 1);
  await byText(app.main, '上一篇').click();
  assert.equal(currentTitle(app.main), items[24].title);
  await byText(app.main, '上一篇').click();
  assert.equal(byText(app.main, 'A').getAttribute('aria-pressed'), 'true');
  await byText(app.main, '撤销人工评级').click();
  assert.equal(currentTitle(app.main), items[23].title);
  assert.match(app.main.querySelector('.grade-step-final').textContent, /C/);
  assert.equal(calls[1].expectedRevision, 1);
  await byText(app.main, '下一篇').click();
  await byText(app.main, '下一篇').click();
  assert.equal(calls.length, 2);
  await key(app.main.querySelector('article'), '2');
  assert.equal(currentTitle(app.main), items[27].title);
  await byText(app.main, 'D').click();
  assert.equal(currentTitle(app.main), items[23].title);
  await byText(app.main, 'A').click();
  assert.match(app.main.textContent, /本次文献评级已完成/);
  assert.deepEqual(calls.map(call => call.paperId), ['23', '23', '25', '27', '23']);
  assert.equal(pages.length, 2);
});

test('save failure keeps card and selection, blocks concurrent submissions and retries with the same ID', async () => {
  const app = ui(), items = papers(2), calls = [];
  let reject;
  app.setApi(async (url, payload) => {
    if (!payload) return { runId: 'fixture', total: 2, items };
    calls.push(payload);
    if (calls.length === 1) return new Promise((_, fail) => { reject = fail; });
    return { saved: true, manualGrade: 'B', effectiveGrade: 'B', decisionRevision: 1, canUndoRating: true };
  });
  await app.paperReview();
  const click = byText(app.main, 'B').click();
  await byText(app.main, 'D').click();
  assert.equal(calls.length, 1);
  reject(new Error('保存失败')); await click;
  assert.equal(currentTitle(app.main), items[0].title);
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'false');
  assert.match(app.main.textContent, /保存失败/);
  await byText(app.main, 'B').click();
  assert.equal(calls[1].requestId, calls[0].requestId);
  assert.equal(currentTitle(app.main), items[1].title);
  await byText(app.main, '上一篇').click();
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'true');
});

test('keyboard 1/2/3/4 applies the direct grade on the focused card and ignores input and modified keys', async () => {
  const app = ui(), calls = [];
  app.setApi(async (url, payload) => {
    if (!payload) return { runId: 'fixture', total: 1, items: papers(1) };
    calls.push(payload);
    return { saved: true, manualGrade: payload.manualGrade, effectiveGrade: payload.manualGrade, decisionRevision: calls.length };
  });
  await app.paperReview();
  const card = work(app.main).querySelector('article');
  for (const tag of ['input', 'textarea', 'select', 'div', 'section']) {
    const input = new Element(tag);
    if (tag === 'div') input.setAttribute('contenteditable', 'true');
    if (tag === 'section') input.setAttribute('role', 'dialog');
    const event = await key(card, '1', input);
    assert.equal(event.defaultPrevented, undefined);
  }
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }]) await key(card, '1', card, extra);
  assert.equal(calls.length, 0);
  assert.equal(app.shortcutAction({ key: 'ArrowDown', code: 'Numpad2' }, 'manual'), 'B');
  assert.equal(app.shortcutAction({ key: 'PageDown', code: 'Numpad3' }, 'rules'), 'edit');
  for (const value of ['1', '2', '3', '4']) await key(card, value);
  assert.deepEqual(calls.map(entry => entry.manualGrade), ['A', 'B', 'C', 'D']);
});

test('review badges and effective grade use server receipts and undo restores pending', async () => {
  const app = ui(), calls = [];
  const items = [{ ...papers(1)[0], manualReviewPending: true, effectiveGrade: null, provisionalGrade: 'A', ruleGrade: 'A', semanticGrade: 'C' }];
  app.setApi(async (url, payload) => {
    if (!payload) return { runId: 'fixture', total: 1, items };
    calls.push(payload);
    return { saved: true, manualGrade: payload.undo ? null : 'D', effectiveGrade: payload.undo ? null : 'D',
      decisionRevision: calls.length, canUndoRating: !payload.undo, manualReviewPending: Boolean(payload.undo) };
  });
  await app.paperReview();
  const card = work(app.main).querySelector('article');
  assert.match(card.querySelector('.grade-step-rule').textContent, /规则评级.*A/);
  assert.match(card.querySelector('.grade-step-semantic').textContent, /语义评级.*C/);
  assert.match(card.querySelector('.grade-step-final').textContent, /自动评级.*待定/);
  assert.match(card.querySelector('details').textContent, /系统暂定：A/);
  assert.equal(card.querySelector('.badge').textContent, '待人工复核');
  assert.ok(card.querySelector('.review-badge'));
  await byText(card, 'D').click();
  assert.equal(card.querySelector('.review-badge'), null);
  assert.match(card.querySelector('.grade-step-final').textContent, /自动评级.*未核实/);
  assert.match(card.querySelector('.grade-step-manual').textContent, /人工评级.*D/);
  assert.equal(card.querySelector('.badge'), null);
  await byText(card, '撤销人工评级').click();
  assert.equal(calls[1].undo, true);
  assert.equal(calls[1].expectedRevision, 1);
  assert.ok(card.querySelector('.review-badge'));
  assert.equal(card.querySelector('.badge').textContent, '待人工复核');
  assert.equal(card.querySelector('.grade-step-manual'), null);
});

test('revision conflict refreshes only the affected card and requires a fresh explicit choice', async () => {
  const app = ui(), calls = [];
  app.setApi(async (url, payload) => {
    if (!payload) return { runId: 'fixture', total: 1, items: papers(1) };
    calls.push(payload);
    if (calls.length === 1) throw Object.assign(new Error('conflict'), {
      rating: { manualGrade: 'A', effectiveGrade: 'A', decisionRevision: 9, canUndoRating: true, manualReviewPending: false },
    });
    return { saved: true, manualGrade: 'C', effectiveGrade: 'C', decisionRevision: 10, canUndoRating: true };
  });
  await app.paperReview();
  await byText(app.main, 'C').click();
  assert.match(app.main.textContent, /已显示最新状态/);
  assert.equal(byText(app.main, 'A').getAttribute('aria-pressed'), 'true');
  assert.equal(calls.length, 1);
  await byText(app.main, 'C').click();
  assert.equal(calls[1].expectedRevision, 9);
  assert.notEqual(calls[1].requestId, calls[0].requestId);
});

test('rating page offers a single workspace-wide Zotero retry and hides it for Local', async () => {
  const app = ui();
  const item = { ...papers(1)[0], zotero:'admitted', decisionRevision:5, manualGrade:'A',
    zoteroSync:{status:'failed',reason:'timeout'} };
  const batchPath = '/api/feedback/zotero/batch';
  let started = false;
  let finished = false;
  const calls = [];
  app.setApi(async (route, input) => {
    calls.push([route,input]);
    if (route.startsWith('/api/weekly')) return { total:30,items:[item],runId:'run',zoteroSyncAvailable:true };
    if (route === '/api/feedback/zotero') {
      assert.equal(input.action, 'statuses');
      return { items:[{ paperId:item.id,decisionRevision:5,zoteroSync:{status:'unchanged'} }] };
    }
    assert.equal(route, batchPath);
    if (input) started = true;
    if (finished) return { available:true, outstanding:1, pending:0, batch:{ total:30,synced:29,unfinished:1,running:false } };
    return { available:true, outstanding:30, pending:0, ...(started && { batch:{total:30,running:true} }) };
  });
  await app.paperReview();
  assert.match(app.main.textContent, /30 篇文献待同步/);
  assert.equal(byText(app.main, '重试 Zotero 同步').hidden, true);
  const bulk = byText(app.main, '同步至 Zotero');
  assert.equal(bulk.hidden, false);
  await bulk.click();
  assert.equal(bulk.disabled, true);
  assert.match(app.main.textContent, /正在同步 30 篇文献/);
  assert.deepEqual(Object.keys(calls.find(([route,input]) => route === batchPath && input)[1]), []);
  finished = true;
  await new Promise(resolve => setTimeout(resolve, 950));
  assert.match(app.main.textContent, /已同步 29 篇，1 篇未完成/);
  assert.equal(bulk.disabled, false);
  const local = ui();
  local.setApi(async route => {
    assert.match(route, /^\/api\/weekly/);
    return {total:0,items:[],runId:'local'};
  });
  await local.paperReview();
  assert.equal(byText(local.main, '同步至 Zotero').hidden, true);
});

test('batch completion refreshes the visible Zotero status with one request', async () => {
  const app = ui();
  const items = papers(25).map(paper => ({ ...paper, decisionRevision:5, zoteroSync:{status:'failed',reason:'timeout'} }));
  const requests = [];
  app.setApi(async (route, input) => {
    if (route.startsWith('/api/weekly')) return { total:1200,items,runId:'run',zoteroSyncAvailable:true };
    if (route === '/api/feedback/zotero/batch') return { available:true,outstanding:input ? 0 : 25,pending:0,
      ...(input && { batch:{total:25,synced:25,unfinished:0,running:false} }) };
    assert.equal(route, '/api/feedback/zotero');
    requests.push(input);
    const status = { decisionRevision:5,zoteroSync:{status:'unchanged'} };
    return input.action === 'statuses'
      ? { items:input.paperIds.map(paperId => ({ paperId,...status })) }
      : status;
  });
  await app.paperReview();
  assert.match(app.main.textContent, /Zotero 同步失败/);
  await byText(app.main, '同步至 Zotero').click();
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0])), { action:'statuses',runId:'run',paperIds:[items[0].id] });
  assert.doesNotMatch(app.main.textContent, /Zotero 同步失败/);
});

test('a delayed bulk receipt cannot replace the state of a newer manual rating', async () => {
  const app = ui();
  const item = { ...papers(1)[0], decisionRevision:5, manualGrade:'A', zoteroSync:{status:'failed',reason:'timeout'} };
  let resolveStatuses;
  const statuses = new Promise(resolve => { resolveStatuses = resolve; });
  let finished = false;
  app.setApi(async (route, input) => {
    if (route.startsWith('/api/weekly')) return {total:1,items:[item],runId:'run',zoteroSyncAvailable:true};
    if (route === '/api/feedback/zotero/batch') {
      finished ||= Boolean(input);
      return {available:true,outstanding:finished ? 0 : 1,pending:0,
        ...(finished && {batch:{total:1,synced:1,unfinished:0,running:false}})};
    }
    if (route === '/api/feedback/zotero' && input.action === 'statuses') return statuses;
    assert.equal(route, '/api/feedback');
    return {saved:true,decisionRevision:6,manualGrade:'B',zoteroSync:{status:'failed',reason:'auth'}};
  });
  await app.paperReview();
  await byText(app.main, '同步至 Zotero').click();
  await byText(app.main, 'B').click();
  resolveStatuses({items:[{paperId:item.id,decisionRevision:5,zoteroSync:{status:'synced'}}]});
  await statuses;
  await Promise.resolve();
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'true');
  assert.match(app.main.textContent, /请检查连接凭据/);
});

test('rule focused queue retries an old unapplied receipt; successful accept applies and editor suppresses shortcuts', async () => {
  const app = ui(); const rows = [{ id: 'high', status: 'pending', risk_level: 'high', target: 'pubmed_pmc_search.json', rule_text: '添加必含检索词：机制', can_apply: true, decision_receipt: { application_status: 'requires_manual_action' } }, { id: 'low', status: 'pending', risk_level: 'low', rule_text: '机制研究', can_apply: true }]; const calls = [];
  app.setApi(async (url, payload) => { if (!payload) return rows; calls.push(payload); return { status: payload.decision, application_status: 'applied' }; });
  await app.suggestions(); assert.equal(app.main.querySelectorAll('article').length, 1);
  await byText(app.main, '接受 1').click(); assert.equal(calls[0].humanApproval, true); assert.equal(rows[0].status, 'accepted'); assert.match(app.main.textContent, /已写入正式规则/); assert.equal(currentTitle(app.main), rows[1].rule_text);
  await key(work(app.main), 'ArrowUp'); assert.match(app.main.textContent, /已处理/);
  await key(work(app.main), 'ArrowDown'); await key(work(app.main), '3');
  assert.ok(work(app.main).querySelector('textarea'));
  await key(work(app.main), '1'); await key(work(app.main), 'ArrowUp'); assert.equal(calls.length, 1); assert.equal(currentTitle(app.main), rows[1].rule_text);
  await byText(app.main, '提交修改并接受').click(); assert.equal(calls[1].decision, 'revised'); assert.equal(rows[1].status, 'revised');
  await key(work(app.main), 'ArrowUp'); assert.equal(rows[0].status, 'accepted');
});

test('rule suggestions keep full rule text and essential cautions visible while folding supporting feedback', async () => {
  const app = ui();
  const evidence = (title, automatic_grade, human_grade, delta) => ({
    title, automatic_grade, human_grade, delta, rule_grade: 'A', semantic_grade: 'C', decision_revision: 'event-123',
  });
  app.setApi(async () => [{
    id: 'internal-123', status: 'pending', can_apply: true, target: 'screening_standards.md', risk_level: 'high',
    change_type: 'add_rule', rule_text: '关注独立复现证据。（适用：比较验证设计；例外：仅有演示性结果时维持原优先级。）',
    rationale: '正向 Delta 聚合', application_boundary: '比较验证设计', risk: '避免推广到所有研究。',
    rating_learning: {
      support: [evidence('材料学研究', 'C', 'A', 2), evidence('社科研究', null, 'A', null),
        evidence('第三篇支持文献', 'B', 'B', 0), evidence('第四篇支持文献', 'B', 'A', 1)],
      counterexamples: [evidence('方法反例', 'A', 'B', -1), evidence('另一篇反例', 'unknown', 'C', null)],
      rules_fingerprint: 'internal-fingerprint', exceptions: '仅有演示性结果时维持原优先级。',
      attributions: [{ reason:'独立验证可能是可复用的研究方法。' }, { reason:'rule_gap' }],
    },
  }]);
  await app.suggestions();
  const card = app.main.querySelector('article');
  const visible = card.children.filter(child => child.tagName !== 'DETAILS').map(child => child.textContent).join(' ');
  assert.match(visible, /补充筛选规则.*建议理由（系统推断）：4 篇文献的评级反馈支持核对这项规则/);
  assert.match(visible, /关注独立复现证据。.*适用：比较验证设计；例外：仅有演示性结果时维持原优先级/);
  assert.match(visible, /审核提示：存在反向证据；采纳风险较高.*避免推广到所有研究/);
  assert.doesNotMatch(visible, /材料学研究|独立验证可能|方法反例/);
  const details = card.querySelector('details');
  assert.equal(card.querySelectorAll('details').length, 1);
  assert.equal(details.querySelector('summary').textContent, '查看支持依据');
  assert.match(details.textContent, /进一步分析（系统推断）：独立验证可能是可复用的研究方法/);
  assert.match(details.textContent, /材料学研究 · 自动 C → 人工 A.*社科研究 · 人工 A.*第四篇支持文献/);
  assert.match(details.textContent, /反向证据.*方法反例 · 自动 A → 人工 B.*另一篇反例 · 人工 C/);
  assert.match(details.textContent, /适用范围：比较验证设计/);
  assert.doesNotMatch(card.textContent, /Delta|差值|[+-][12]|unknown|未知|无可靠自动评级|规则指纹|internal-|event-123|add_rule|rule_gap|技术详情/);
  assert.equal(byText(app.main, '修改后接受 3').disabled, false);
});

test('ordinary suggestions omit empty sections and explain lengthy analyses without cutting them off', async () => {
  const app = ui();
  const analysis = '过去的反馈显示了若干差异。部分结果可能与方法有关。这个判断仍需进一步核对。';
  const suggestion = { id:'revise', status:'pending', can_apply:true, change_type:'revise_rule',
    rule_text:'将“关注复现研究”修改为“关注使用独立样本复现的比较研究”', rationale:analysis,
    rating_learning: { support:[{title:'研究一',automatic_grade:'C',human_grade:'A'}, {title:'研究二',automatic_grade:'B',human_grade:'A'}] },
  };
  const legacy = { id:'plain', status:'pending', can_apply:true, rule_text:'关注其他研究。' };
  app.setApi(async () => [suggestion, legacy]);
  await app.suggestions();
  const card = app.main.querySelector('article');
  assert.equal(currentTitle(app.main), '修改筛选规则');
  assert.ok(card.children.some(child => child.textContent === suggestion.rule_text));
  assert.ok(card.children.some(child => child.textContent.includes('2 篇支持文献获人工提级')));
  assert.doesNotMatch(card.textContent, /审核提示|风险：待核对/);
  assert.ok(card.querySelector('details').textContent.includes(analysis));
  await key(work(app.main), 'ArrowDown');
  assert.equal(currentTitle(app.main), legacy.rule_text);
  assert.equal(app.main.querySelector('article').querySelector('details'), null);
  assert.doesNotMatch(app.main.querySelector('article').textContent, /建议理由|审核提示|未提供|待核对/);
});

test('Rules queue loads active items, retains only session results, and reload excludes processed history', async (t) => {
  const base = new URL('./runs/control-review/', import.meta.url); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(fileURLToPath(base), 'rules-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const history = ['accepted', 'rejected', 'revised'].flatMap((status, group) => Array.from({ length: [20, 10, 3][group] }, (_, i) => ({ id: `${status}-${i}`, status, rule_text: '历史合成建议', processed_at: 'preserved', decision_history: [{ decision: status }] })));
  const active = ['pending', 'pending', 'candidate'].map((status, i) => ({ id: `active-${i}`, status, rule_text: `优先关注合成研究方向${i}`, target: 'screening_standards.md', change_type: 'add_rule' }));
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions: [...history, ...active] }));
  await fs.writeFile(path.join(root, 'screening_standards.md'), '# 标准\n\n## 优先关注\n\n## 相对降权\n');
  const service = new RuleSuggestionService({ reviewRoot: root });
  const app = ui();
  app.setApi(async (url, input) => input ? service.decide(input) : url === '/api/pending-summary' ? { normal: 0, manual: 0, rules: (await service.listPending()).length } : service.listPending());
  await app.suggestions();
  assert.match(app.main.textContent, /本次已处理 0 \/ 共 3 · 待处理 3/);
  assert.doesNotMatch(app.main.textContent, /历史合成建议/);
  await byText(app.main, '接受 1').click();
  assert.match(app.main.textContent, /本次已处理 1 \/ 共 3 · 待处理 2/);
  assert.equal(currentTitle(app.main), active[1].rule_text);
  await key(work(app.main), 'ArrowUp');
  assert.match(app.main.textContent, /已接受/);
  app.main.replaceChildren(); await app.suggestions();
  assert.match(app.main.textContent, /本次已处理 0 \/ 共 2 · 待处理 2/);
  assert.equal(currentTitle(app.main), active[1].rule_text);
  assert.doesNotMatch(app.main.textContent, /合成研究方向0/);
  await byText(app.main, '拒绝 2').click();
  await byText(app.main, '修改后接受 3').click();
  await byText(app.main, '提交修改并接受').click();
  assert.equal((await service.list()).length, 36);
  assert.deepEqual((await service.readLog()).suggestions.slice(0, history.length), history);
  assert.match(app.body.textContent, /已完成/);
  app.main.replaceChildren(); await app.suggestions();
  assert.match(app.main.textContent, /目前没有规则建议/);
});

test('Rules queue shows legacy revision text and identifies missing operands without altering the log', async (t) => {
  const base = new URL('./runs/control-review/', import.meta.url); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(fileURLToPath(base), 'revisions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = '旧规则“机制” & 证据';
  const replacement = '新规则 <img src=x onerror=alert(1)> & "确认"';
  const log = ruleSuggestionsLogPath(root);
  const suggestions = [
    { suggested_rule: `将"${original}"修改为"${replacement}"` },
    { rule_text: '将“”修改为“优先关注临床研究”' },
    { rule_text: '将“优先关注实验研究”修改为“”' },
    { rule_text: '将“”修改为“”' },
  ].map((item, i) => ({ ...item, id: `revision-${i}`, status: 'pending', target: 'screening_standards.md', change_type: 'revise_rule' }));
  const saved = JSON.stringify({ suggestions });
  await fs.writeFile(log, saved);
  const service = new RuleSuggestionService({ reviewRoot: root });
  const app = ui(); app.setApi(async () => service.listPending());
  await app.suggestions();
  assert.equal(currentTitle(app.main), suggestions[0].suggested_rule);
  assert.equal(app.main.querySelector('img'), null);
  await byText(app.main, '修改后接受 3').click();
  assert.equal(work(app.main).querySelector('textarea').value, replacement);
  await byText(app.main, '取消修改').click();
  for (const message of ['缺少原规则', '缺少修改内容', '缺少原规则和修改内容']) {
    await key(work(app.main), 'ArrowDown');
    assert.ok(currentTitle(app.main).includes(message));
    assert.doesNotMatch(app.main.textContent, /将“”修改为“”/);
    assert.equal(byText(app.main, '接受 1').disabled, true);
    assert.equal(byText(app.main, '修改后接受 3').disabled, true);
    assert.equal(byText(app.main, '拒绝 2').disabled, false);
  }
  for (const item of suggestions.slice(1)) {
    await assert.rejects(service.decide({ id: item.id, decision: 'accepted', humanApproval: true }), /SUGGESTION_CONTENT_INVALID/);
    await assert.rejects(service.decide({ id: item.id, decision: 'revised', revisedRule: '合成补写规则', humanApproval: true }), /SUGGESTION_CONTENT_INVALID/);
  }
  app.main.replaceChildren(); await app.suggestions();
  assert.equal(currentTitle(app.main), suggestions[0].suggested_rule);
  assert.equal(await fs.readFile(log, 'utf8'), saved);
});

test('unapplied rule responses never count a click as terminal and remain visible on reload', async () => {
  for (const status of ['pending', 'candidate', 'requires_manual_action', 'retry_required']) {
    const app = ui(); const persisted = { id: 'retry', status: 'pending', rule_text: '优先关注合成机制研究', target: 'screening_standards.md', can_apply: true };
    app.setApi(async (url, input) => input ? { status, application_status: 'requires_manual_action' } : [{ ...persisted }]);
    await app.suggestions(); await byText(app.main, '接受 1').click();
    assert.match(app.main.textContent, /本次已处理 0 \/ 共 1 · 待处理 1/);
    assert.match(app.main.textContent, /处理尚未完成/);
    app.main.replaceChildren(); await app.suggestions();
    assert.equal(currentTitle(app.main), persisted.rule_text);
  }
  const app = ui(); app.setApi(async () => [{ id: 'blocked', status: 'pending', rule_text: '不可自动应用的合成建议', can_apply: false }]);
  await app.suggestions(); assert.equal(byText(app.main, '接受 1').disabled, true);
  assert.match(app.main.textContent, /待处理 1/);
});
test('route parser restores L1/L2/L3 state and Settings keeps credentials write-only', async () => {
  const app = ui(); app.setApi(async (url) => url === '/api/credentials' ? [{ id: 'SMTP_PASS', configured: true, writable: true, storageClass: 'local-managed' }] : [{ category: 'General', available: true, id: 'mode', description: '运行模式', type: 'enum', value: 'local', validation: { values: ['local', 'desktop'] } }, { category: 'Sources', available: true, id: 'source', description: '启用来源', type: 'boolean', value: true, validation: {} }]);
  assert.deepEqual({ ...app.parseRoute('#feedback/rating/manual') }, { page: 'feedback', feedbackView: 'rating', settingsGroup: 'common', settingsView: 'databases', systemView: 'health' });
  assert.equal(app.parseRoute('#system/update').systemView, 'update');
  assert.equal(app.parseRoute('#system/support').systemView, 'support');
  assert.equal(app.parseRoute('#system').systemView, 'health');
  assert.equal(app.parseRoute('#feedback/suggestions').feedbackView, 'rules'); assert.equal(app.parseRoute('#settings/models/preference').settingsView, 'ai');
  assert.equal(app.parseRoute('#settings/runtime/path').settingsGroup, 'runtime');
  await app.settings('connections', 'credentials');
  assert.equal(app.main.querySelectorAll('input').find((node) => node.type === 'password').value, ''); assert.match(app.main.textContent, /连接测试尚未开放/);
});
test('runtime path presents three exclusive modes and only the selected owner fields', async () => {
  const app = ui(); const calls = []; const settings = [
    { category: 'Runtime', available: true, id: 'runtime.mode', description: '运行路径', type: 'enum', value: 'desktop', validation: { values: ['local', 'desktop', 'web'] } },
    { category: 'Runtime', available: true, id: 'runtime.projectRoot', description: '项目根目录', type: 'string', value: 'C:\\Research', validation: {} },
    { category: 'Runtime', available: true, id: 'local.input', description: '本地输入目录', type: 'string', value: 'input', validation: {} },
    { category: 'Runtime', available: true, id: 'local.output', description: '本地输出目录', type: 'string', value: 'output', validation: {} },
    { category: 'Runtime', available: true, id: 'local.feedback', description: '本地反馈目录', type: 'string', value: 'feedback', validation: {} },
    { category: 'Runtime', available: true, id: 'desktop.zoteroExe', description: 'Zotero Desktop 程序路径', type: 'string', value: 'zotero.exe', validation: {} },
    { category: 'Runtime', available: true, id: 'web.userId', description: 'Zotero User ID', type: 'string', value: '123', validation: {} },
    { category: 'Advanced', available: true, id: 'web.apiBase', description: 'Zotero Web API 地址（测试/开发覆盖）', type: 'url', value: 'https://api.zotero.org', validation: {} },
  ];
  const zoteroCredential = { id: 'ZOTERO_API_KEY', configured: true, writable: true, storageClass: 'local-managed' };
  app.setApi(async (url, value) => {
    if (url === '/api/credentials' && !value) return [zoteroCredential];
    if (!value) return settings; calls.push([url, value]);
    if (url === '/api/credentials') { zoteroCredential.configured = value.action !== 'clear'; zoteroCredential.storageClass = zoteroCredential.configured ? 'local-managed' : 'unconfigured'; return { id: value.id, status: zoteroCredential.configured ? 'replaced' : 'cleared', savedToFile: true, currentServiceUpdated: true }; }
    return { saved: true };
  });
  await app.settings('runtime', 'path'); const section = app.main.querySelector('.runtime-settings');
  assert.equal(section.querySelector('.runtime-path-options').querySelectorAll('input').length, 3);
  assert.match(section.textContent, /本地运行.*不使用 Zotero.*Zotero Desktop.*不需要 Zotero Web API Key.*Zotero Web.*需要具有个人文库写权限的 API Key/);
  assert.match(section.textContent, /当前运行路径：Zotero Desktop/);
  const panels = Object.fromEntries(section.querySelectorAll('.runtime-path-panel').map((entry) => [entry.dataset.path, entry]));
  assert.equal(panels.desktop.hidden, false); assert.match(panels.desktop.textContent, /无需额外必填配置.*Zotero Desktop 程序路径/);
  assert.doesNotMatch(panels.desktop.textContent, /项目根目录|API Key|User ID|本地输入目录/);
  const choices = section.querySelector('.runtime-path-options').querySelectorAll('input');
  choices.forEach((input) => { input.checked = input.value === 'web'; }); choices.find((input) => input.value === 'web').listeners.change();
  const webDraft = panels.web.querySelectorAll('input').find((input) => /User ID/.test(input.getAttribute('aria-label'))); webDraft.value = '7654321';
  choices.forEach((input) => { input.checked = input.value === 'desktop'; }); choices.find((input) => input.value === 'desktop').listeners.change();
  choices.forEach((input) => { input.checked = input.value === 'web'; }); choices.find((input) => input.value === 'web').listeners.change();
  assert.equal(webDraft.value, '7654321'); assert.match(section.textContent, /正在配置：Zotero Web（尚未保存）/);
  assert.match(panels.web.textContent, /Zotero Web 配置.*api\.zotero\.org.*API v3.*基础配置：完整.*运行前检测尚未执行.*Zotero User ID.*个人文库.*写入权限.*API Key/); assert.doesNotMatch(panels.web.textContent, /群组文库|Group ID|API 地址（测试|Zotero Desktop 程序路径|本地反馈目录|已连接/);
  assert.match(section.querySelector('.runtime-shared-panel').textContent, /PaperEcho 本地工作区.*不是 Zotero Web API 配置.*项目根目录/);
  choices.forEach((input) => { input.checked = input.value === 'local'; }); choices.find((input) => input.value === 'local').listeners.change();
  assert.match(panels.local.textContent, /本地输入目录.*本地输出目录.*本地反馈目录/); assert.doesNotMatch(panels.local.textContent, /项目根目录|Zotero/);
  panels.local.querySelectorAll('input').find((input) => /本地输入目录/.test(input.getAttribute('aria-label'))).value = 'fixture.jsonl';
  panels.local.querySelectorAll('input').find((input) => /本地输出目录/.test(input.getAttribute('aria-label'))).value = 'fixture-output';
  await byText(section, '保存运行路径').click(); assert.equal(JSON.stringify(calls[0][1].updates), JSON.stringify([{ id: 'runtime.mode', value: 'local' }, { id: 'local.input', value: 'fixture.jsonl' }, { id: 'local.output', value: 'fixture-output' }]));
  calls.length = 0;
  choices.forEach((input) => { input.checked = input.value === 'desktop'; }); choices.find((input) => input.value === 'desktop').listeners.change();
  await byText(section, '保存运行路径').click(); assert.equal(JSON.stringify(calls[0][1].updates), JSON.stringify([{ id: 'runtime.mode', value: 'desktop' }]));
  assert.match(section.textContent, /当前运行路径：Zotero Desktop.*无需额外必填配置/);
  calls.length = 0; choices.forEach((input) => { input.checked = input.value === 'web'; }); choices.find((input) => input.value === 'web').listeners.change();
  await byText(section, '保存 Zotero Web 配置').click(); assert.equal(JSON.stringify(calls[0][1].updates), JSON.stringify([{ id: 'runtime.mode', value: 'web' }, { id: 'web.userId', value: '7654321' }])); assert.match(app.notice.textContent, /Zotero Web 配置已保存/);
  const secret = 'fixture-zotero-secret'; await byText(panels.web, '修改').click(); const secretInput = panels.web.querySelectorAll('input').find((input) => input.type === 'password'); secretInput.value = secret; secretInput.oninput(); await byText(panels.web, '保存密钥').click();
  assert.equal(calls.at(-1)[0], '/api/credentials'); assert.equal(app.main.textContent.includes(secret), false); assert.match(panels.web.textContent, /Zotero Web API Key\s*已配置/);
  await byText(panels.web, '清除').click(); assert.equal(calls.at(-1)[1].action, 'clear'); assert.match(panels.web.textContent, /Zotero Web API Key\s*未配置/); assert.equal(panels.web.querySelector('.credential-editor').hidden, false);
  assert.doesNotMatch(app.main.textContent, /示例|演示|模型能力未确认/);
});
test('completion plans route to remaining queues and end only when all work is done', () => {
  const app = ui();
  const cases = [
    ['normal', { normal: 0, manual: 0, rules: 0 }, []],
    ['normal', { normal: 0, manual: 2, rules: 0 }, ['feedback/rating/manual']],
    ['normal', { normal: 0, manual: 0, rules: 3 }, ['feedback/rules']],
    ['normal', { normal: 0, manual: 2, rules: 3 }, ['feedback/rating/manual', 'feedback/rules']],
    ['manual', { normal: 0, manual: 0, rules: 0 }, []],
    ['manual', { normal: 3, manual: 0, rules: 0 }, ['feedback/rating/normal']],
    ['manual', { normal: 0, manual: 0, rules: 2 }, ['feedback/rules']],
    ['manual', { normal: 3, manual: 0, rules: 2 }, ['feedback/rating/normal', 'feedback/rules']],
    ['rules', { normal: 0, manual: 0, rules: 0 }, []],
    ['rules', { normal: 1, manual: 0, rules: 0 }, ['feedback/rating/normal']],
    ['rules', { normal: 0, manual: 2, rules: 0 }, ['feedback/rating/manual']],
    ['rules', { normal: 1, manual: 2, rules: 0 }, ['feedback/rating/normal', 'feedback/rating/manual']],
  ];
  for (const [kind, counts, routes] of cases) {
    const plan = app.completionPlan(kind, counts); assert.equal(JSON.stringify(plan.actions.map((item) => item.route)), JSON.stringify(routes));
    const text = [plan.title, plan.body, ...plan.remaining, ...plan.actions.map((item) => item.label)].join(' '); assert.doesNotMatch(text, /(?:常规文献|人工复核|规则建议)[^。]*\b0\b/);
    app.showCompletionModal(plan); const modal = app.body.querySelector('.completion-backdrop'); const buttons = modal.querySelectorAll('button').map((item) => item.textContent);
    assert.equal(JSON.stringify(buttons), JSON.stringify([...plan.actions.map((item) => item.label), routes.length ? '稍后处理' : '完成']));
  }
  assert.equal(app.completionPlan('normal', { normal: 0, manual: 0, rules: 3 }).title, '文献评级已完成');
  app.showCompletionModal(app.completionPlan('normal', { normal: 0, manual: 1, rules: 1 })); app.showCompletionModal(app.completionPlan('normal', { normal: 0, manual: 1, rules: 1 }));
  assert.equal(app.body.querySelectorAll('.completion-backdrop').length, 1); assert.match(app.body.textContent, /1 篇文献需要人工复核.*1 条规则建议等待处理.*前往人工复核.*前往规则建议.*稍后处理/);
});
const idleNativeRun=()=>({status:'idle',runId:null,stages:[],current:-1,elapsed:0,products:[]});
test('changing the workbench view dismisses an open completion dialog and releases its background', async () => {
  const app = ui();
  app.setApi(async url => url === '/api/run' ? idleNativeRun() : { items: [], total: 0 });
  app.showCompletionModal(app.completionPlan('manual', { normal: 1 }));
  assert.equal(app.main.inert, true);
  await app.render();
  assert.equal(app.body.querySelector('.completion-dialog'), null);
  assert.equal(app.main.inert, undefined);
});

test('a late pending summary cannot open a rule completion dialog over a different view', async () => {
  const app = ui();
  let resolveSummary, summaryRequested;
  const pending = new Promise(resolve => { resolveSummary = resolve; });
  const summary = new Promise(resolve => { summaryRequested = resolve; });
  app.setApi(async (url, payload) => {
    if (url === '/api/run') return idleNativeRun();
    if (url === '/api/pending-summary') { summaryRequested(); return pending; }
    if (url === '/api/suggestions') return [{ id:'rule', status:'pending', rule_text:'可执行规则', risk_level:'low', can_apply:true }];
    if (payload) return { status: 'rejected', application_status: 'applied' };
    return { items: [], total: 0 };
  });
  await app.suggestions(false);
  const reject = app.main.querySelector('[data-action="rejected"]') || app.main.querySelectorAll('button').find(node => /拒绝/.test(node.textContent));
  const save = reject.click();
  await summary;
  await app.render();
  resolveSummary({ normal: 1 });
  await save;
  assert.equal(app.body.querySelector('.completion-dialog'), null);
  assert.equal(app.main.inert, undefined);
});

test('delivery pages contain no demo entry points or bundled demo data', async () => {
  assert.doesNotMatch(script, /demoMode|demoPapers|demoRuleSuggestions|radar-demo|weekly-demo|体验示例|查看[^'\n]*示例|示例模式|演示内容/);
  const app = ui(); app.setApi(async (url) => {
    if (url === '/api/run') return idleNativeRun();
    if (url === '/api/status') return {};
    if (url === '/api/schedule-status') return { status: 'before_slot', scheduledTime: '15:00', today: { plannedSlot: '2026-09-23T07:00:00.000Z', selectedFlow: 'radar' }, weekly: { lastSuccessfulPlannedSlot: '2026-09-21T07:00:00.000Z', nextDuePlannedSlot: '2026-09-28T07:00:00.000Z' } };
    if (url === '/api/settings' || url === '/api/credentials' || url === '/api/suggestions') return [];
    return { runId: 'real-empty', total: 0, items: [] };
  });
  for (const renderPage of [app.home, app.weekly, app.paperReview, app.suggestions]) {
    app.main.replaceChildren(); await renderPage(); assert.doesNotMatch(app.main.textContent, /示例|演示/);
  }
  assert.equal(Object.hasOwn(app.parseRoute('#home/radar-demo'), 'homeView'), false);
});

test('Overview prioritizes actionable work and keeps run history separate from live run state', async () => {
  const app=ui();
  let writes = 0;
  app.setApi(async (url, payload) => {
    if (url === '/api/run') { if (payload) writes++; return idleNativeRun(); }
    if (url === '/api/status') return {pendingSuggestions:3,needsReview:2,needsRating:1,literatureCount:2,lastRun:{status:'completed'},lastWeekly:'2026-10-01T07:00:00Z',integrity:{newlyConfirmedRetractions:1}};
    if (url === '/api/schedule-status') return {status:'unsupported',runtimePath:'local',today:{},weekly:{}};
    return {runId:'overview-fixture',total:2,items:papers(2)};
  });
  await app.home();
  const task=app.main.querySelector('.daily-plan'), pending=app.main.querySelector('.home-pending'), results=app.main.querySelector('.home-results');
  assert.equal(app.main.children[1],task);
  const overview = app.main.querySelector('.home-overview');
  assert.equal(overview.children[0], pending);
  assert.equal(overview.children[1], results);
  assert.equal(task.children.at(-1),app.main.querySelector('.manual-run-details'));
  assert.equal(task.children.at(-1).hidden,true);
  assert.equal(byText(task,'立即运行'),undefined);
  await byText(task,'前往运行路径').click(); assert.equal(app.location.hash,'settings/runtime/path');
  await pending.querySelectorAll('.home-task-action').find(item => item.getAttribute('aria-label').startsWith('开始文献评级')).click(); assert.equal(app.location.hash,'feedback/rating/normal');
  await pending.querySelectorAll('.home-task-action').find(item => item.getAttribute('aria-label').startsWith('前往人工复核')).click(); assert.equal(app.location.hash,'feedback/rating/manual');
  await pending.querySelectorAll('.home-task-action').find(item => item.getAttribute('aria-label').startsWith('前往规则建议')).click(); assert.equal(app.location.hash,'feedback/rules');
  await byText(pending,'提交研究方向反馈').click(); assert.equal(app.location.hash,'feedback/research');
  await byText(results,'查看文献').click(); assert.equal(app.location.hash,'weekly');
  assert.match(task.textContent,/当前路径不可手动运行/);
  assert.match(results.textContent,/最近一次记录.*已完成.*研究简报（北京时间）.*本次文献 2 篇.*完整性提醒：新撤稿 1/);
  assert.doesNotMatch(results.textContent,/每日雷达/);
  assert.equal(writes,0);
});

test('Overview preserves confirmed information when another section fails to load', async () => {
  const app = ui();
  const writes = [];
  app.setApi(async (url, value) => {
    if (value) writes.push(url);
    if (url === '/api/status') return { pendingSuggestions: 3, needsReview: 2, lastRun: { status: 'completed' } };
    if (url === '/api/run') return idleNativeRun();
    throw new Error('unavailable');
  });
  await app.home();
  await new Promise(resolve => setImmediate(resolve));
  const task = app.main.querySelector('.daily-plan');
  assert.match(task.textContent, /暂时无法确认今日计划.*可运行性待确认/);
  assert.equal(byText(task, '立即运行'), undefined);
  assert.ok(byText(task, '重试读取状态'));
  const pending = app.main.querySelector('.home-pending');
  assert.match(pending.textContent, /人工复核.*2 篇.*规则建议.*3 条/);
  assert.match(pending.textContent, /部分待办暂无法核实/);
  const results = app.main.querySelector('.home-results');
  assert.match(results.textContent, /最近一次记录.*已完成/);
  await byText(results, '重新读取文献').click();
  assert.equal(app.location.hash, 'weekly');
  assert.deepEqual(writes, []);
});

test('Overview condenses scheduled status and keeps every actionable exception visible', async () => {
  const app = ui();
  const slot = '2026-09-23T07:00:00.000Z';
  const baseline = { lastSuccessfulPlannedSlot: '2026-09-21T07:00:00.000Z', nextDuePlannedSlot: '2026-09-28T07:00:00.000Z' };
  const normal = { status: 'ready', scheduledTime: '15:00', today: { plannedSlot: slot, selectedFlow: 'radar' }, weekly: baseline, currentRun: null };
  const cases = [
    [normal, /今日任务.*每日雷达.*今天 15:00 · 北京时间.*下次研究简报/],
    [{ ...normal, today: { ...normal.today, selectedFlow: 'weekly' } }, /今日任务.*研究简报.*今天 15:00/],
    [{ ...normal, status: 'before_slot' }, /尚未到时间/],
    [{ ...normal, weekly: { lastSuccessfulPlannedSlot: null, nextDuePlannedSlot: slot } }, /尚未建立研究简报周期.*首次计划任务将生成研究简报.*首次研究简报/],
    [{ ...normal, status: 'unsupported', runtimePath: 'local' }, /本地运行路径不支持定时任务.*前往运行路径/],
    [{ ...normal, status: 'invalid', reason: 'SCHEDULE_STATE_INVALID:missing_weekly_success' }, /计划状态异常.*计划记录格式或内容不一致.*查看运行状态/],
    [{ ...normal, status: 'recovery_required', currentRun: { flow: 'radar', state: 'recovery_required', business: 'not_completed' } }, /需要恢复上次运行.*查看运行状态/],
    [{ ...normal, status: 'recovery_required', currentRun: { flow: 'weekly', state: 'recovery_required', business: 'not_completed' } }, /研究简报未完成，等待恢复.*周期尚未推进/],
    [{ ...normal, status: 'recovery_required', currentRun: { flow: 'weekly', state: 'recovery_required', business: 'completed' }, notification: 'pending' }, /研究简报已完成，通知待恢复.*研究简报主体已成功/],
    [{ ...normal, currentRun: { flow: 'weekly', state: 'completed', business: 'completed' }, notification: 'pending' }, /研究简报已完成，通知待恢复.*研究简报主体已成功/],
    [{ ...normal, status: 'radar_disabled' }, /每日雷达 未启用.*今日任务无法运行.*前往自动化设置/],
  ];
  app.setApi(async (url) => url === '/api/run' ? idleNativeRun() : url === '/api/status' ? {} : url === '/api/schedule-status' ? app.scheduleFixture : { runId: null, total: 0, items: [] });
  for (const [schedule, expected] of cases) {
    app.scheduleFixture = schedule; app.main.replaceChildren(); await app.home();
    assert.match(app.main.textContent, expected);
    assert.doesNotMatch(app.main.textContent, /Weekly 研究简报|外部 Agent|运行机制|查看每日计划/);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(app.settingViews.automation.map(([key, title]) => [key, title]))), [['radar', '自动化']]);
  assert.equal(app.parseRoute('#settings/automation/plan').page, 'home');
});
test('Settings separates databases and RSS, colocates review toggles and preserves real values', async () => {
  const app = ui(); const calls = []; const settings = [
    { category: 'Sources', available: true, id: 'sources.domain', description: '研究领域', type: 'enum', value: 'biomedical', validation: { values: ['biomedical', 'unknown'] } },
    { category: 'Sources', available: true, id: 'sources.override', description: '显式检索源', type: 'list', value: ['rss', 'pubmed_pmc'], validation: { values: ['rss', 'pubmed_pmc', 'openalex', 'semantic_scholar'] } },
    { category: 'Search', available: true, id: 'pubmed.required', description: 'required 检索词', type: 'keywords', value: ['immune'], validation: {} },
    { category: 'Search', available: true, id: 'pubmed.query', description: 'pubmed 检索式', type: 'string', value: 'immune', validation: {} },
    { category: 'Search', available: true, id: 'pubmed.days', description: '检索天数', type: 'integer', value: 10, validation: { min: 1, max: 366 } },
    ...[['provider', 'compatible'], ['endpoint', 'https://example.test/v1'], ['model', 'demo-model']].map(([field, value]) => ({ category:'Models', available:true, id:`ai.${field}`, type:field === 'endpoint' ? 'url' : 'string', value, validation:{} })),
    { category:'Ranking / Review', available:true, id:'review.master', type:'boolean', value:false, validation:{} },
    { category: 'Models', available: true, id: 'translation.enabled', description: '启用标题翻译', type: 'boolean', value: true, validation: {} },
    { category: 'Models', available: true, id: 'translation.model', description: 'translation 模型名称', type: 'string', value: 'demo-model', validation: { maxLength: 200 } },
    { category: 'Models', available: true, id: 'translation.endpoint', description: 'translation API 地址', type: 'url', value: 'https://example.test', validation: {} },
    { category: 'Models', available: true, id: 'translation.temperature', description: '采样温度', type: 'number', value: 0.2, validation: { min: 0, max: 2 } },
    { category: 'Models', available: true, id: 'preference.enabled', description: '启用偏好学习', type: 'boolean', value: false, validation: {} },
    { category: 'Models', available: true, id: 'preference.model', description: 'preference 模型名称', type: 'string', value: 'preference-model', validation: { maxLength: 200 } },
    { category: 'Models', available: true, id: 'preference.endpoint', description: 'preference API 地址', type: 'url', value: 'https://example.test/preference', validation: {} },
    { category: 'Models', available: true, id: 'preference.temperature', description: 'preference 温度', type: 'number', value: 0.1, validation: { min: 0, max: 2 } },
    { category: 'Ranking / Review', available: true, id: 'review.enabled', description: '启用等级复审', type: 'boolean', value: false, validation: {} },
    { category: 'Ranking / Review', available: true, id: 'feedback.enabled', description: '启用反馈学习', type: 'boolean', value: false, validation: {} },
    { category: 'Ranking / Review', available: true, id: 'review.batch', description: '复审批大小', type: 'integer', value: 20, validation: { min: 1, max: 200 } },
    { category: 'RSS', available: true, id: 'rss.sources', description: 'RSS 来源列表', type: 'rss', value: [{ name: 'Journal', url: 'https://example.test/feed.xml', enabled: true }], validation: {} },
    { category: 'Advanced', available: true, id: 'translation.timeout', description: '请求超时（毫秒）', type: 'integer', value: 30000, validation: { min: 1000, max: 600000 }, advanced: true },
  ];
  app.setApi(async (url, value) => { if (url === '/api/credentials') return [{ id: 'TITLE_TRANSLATION_API_KEY', configured: false, writable: true, storageClass: 'unconfigured' }, { id: 'PREFERENCE_LEARNING_API_KEY', configured: true, writable: true, storageClass: 'local-managed' }]; if (!value) return settings; calls.push(value); return { saved: true }; });
  await app.settings(); assert.doesNotMatch(app.main.textContent, /研究领域|required 检索词|pubmed 检索式/);
  assert.equal(app.main.querySelectorAll('.settings-editor-picker').length, 1);
  assert.equal(app.main.querySelectorAll('.tertiary-nav').length, 0);
  const sourceSection = sourceEnablement(app);
  assert.equal(sourceSection.querySelectorAll('input').filter(node => node.type === 'checkbox').length, 4);
  const sourceOptions = sourceSection.querySelector('.source-options');
  assert.equal(sourceOptions.querySelectorAll('label').every(node => node.htmlFor === node.querySelector('input').id), true);
  const saveSelection = byText(sourceSection, '保存启用设置');
  assert.equal(saveSelection, sourceSection.querySelector('.settings-action-buttons').querySelector('button'));
  assert.equal(saveSelection.disabled, true);
  await enableSource(app, 'openalex', true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].updates)), [{ id: 'sources.override', value: ['rss', 'pubmed_pmc', 'openalex'] }]);
  calls.length = 0; app.main.replaceChildren(); await app.settings('common', 'rss');
  const rssPanel = app.main.querySelector('[data-source-editor="rss"]');
  assert.equal(rssPanel.hidden, false);
  assert.match(rssPanel.textContent, /RSS URL/);
  assert.equal(rssPanel.querySelectorAll('.rss-row').length, 1);
  assert.equal(Boolean(sourceEnablement(app).hidden), false);
  app.main.replaceChildren(); await app.settings('common', 'period');
  const pubmedPanel = app.main.querySelector('[data-source-editor="pubmed_pmc"]');
  assert.equal(pubmedPanel.hidden, false);
  assert.match(pubmedPanel.textContent, /PubMed \/ PMC 检索天数/);
  app.main.replaceChildren(); await app.settings('review', 'translation');
  const modelSection = app.main.querySelector('.ai-toggles');
  const serviceSection = app.main.querySelector('.ai-service');
  assert.ok(modelSection); assert.ok(serviceSection);
  assert.match(modelSection.textContent, /功能开关.*启用智能翻译.*启用自适应学习/);
  assert.equal(app.main.querySelectorAll('.ai-service').length, 1);
  assert.equal(modelSection.querySelectorAll('.model-toggle').length, 2);
  const [translationToggle, preferenceToggle] = modelSection.querySelectorAll('input');
  assert.equal(translationToggle.checked, true); assert.equal(preferenceToggle.checked, false);
  assert.notEqual(translationToggle.disabled, true);
  await translationToggle.click(); assert.equal(translationToggle.checked, false);
  await translationToggle.click(); assert.equal(translationToggle.checked, true);
  await translationToggle.press('Space'); assert.equal(translationToggle.checked, false);
  await translationToggle.press('Space'); assert.equal(translationToggle.checked, true);
  assert.equal(serviceSection.querySelector('[data-ai-field=model]').querySelector('input').value, 'demo-model');
  assert.equal(serviceSection.querySelector('[data-ai-field=endpoint]').querySelector('input').value, 'https://example.test/v1');
  await translationToggle.click(); await byText(modelSection, '保存功能开关').click();
  assert.equal(JSON.stringify(calls[0].updates), JSON.stringify([{ id:'translation.enabled', value:false }]));
  assert.match(modelSection.textContent, /开关已保存/); assert.equal(preferenceToggle.checked, false);
  calls.length = 0;
  await preferenceToggle.press('Space'); assert.equal(preferenceToggle.checked, true);
  await byText(modelSection, '保存功能开关').click();
  assert.equal(JSON.stringify(calls[0].updates), JSON.stringify([{ id:'preference.enabled', value:true }, { id:'review.master', value:true }]));
  assert.equal(translationToggle.checked, false);
  assert.equal(settings.find(row => row.id === 'review.enabled').value, false);
  assert.equal(serviceSection.querySelector('[data-ai-field=model]').querySelector('input').value, 'demo-model');
  assert.doesNotMatch(app.main.textContent, /评级设置|请求超时/);
});
test('model capability toggles remain in the real DOM when registry entries are incomplete', async () => {
  const app = ui(); app.setApi(async () => []);
  await app.settings('review', 'translation');
  const [translation, preference] = app.main.querySelector('.ai-toggles').querySelectorAll('input');
  assert.ok(translation); assert.ok(preference);
  assert.notEqual(translation.disabled, true); assert.notEqual(preference.disabled, true);
  assert.equal(translation.checked, false); assert.equal(preference.checked, false);
  await translation.click(); assert.equal(translation.checked, true); assert.equal(preference.checked, false);
  await preference.press('Space'); assert.equal(preference.checked, true); assert.equal(translation.checked, true);
  assert.equal(app.main.querySelectorAll('.ai-service').length, 1);
});
test('Email editor preserves configuration while the channel is disabled', async () => {
  const app = ui(); const settings = [
    { category: 'Notifications', available: true, id: 'email.enabled', description: '发送报告邮件', type: 'boolean', value: false, validation: {} },
    { category: 'Notifications', available: true, id: 'email.recipient', description: '收件人', type: 'email', value: 'old@example.test', validation: {} },
    { category: 'Notifications', available: true, id: 'smtp.host', description: 'SMTP 主机', type: 'string', value: 'smtp.example.test', validation: {} },
    { category: 'Notifications', available: true, id: 'smtp.user', description: 'SMTP 用户名', type: 'string', value: 'old@example.test', validation: {} },
    { category: 'Notifications', available: true, id: 'notification.failure', description: '运行失败时通知', type: 'boolean', value: true, validation: {} },
  ];
  const credential = { id: 'SMTP_PASS', configured: true, writable: true, storageClass: 'local-managed' };
  const channel = { id: 'email', enabled: false, readiness: 'configured', missing: [], credential, lastDelivery: { status: 'none' } };
  app.setApi(async (url) => url === '/api/credentials' ? [credential] : url === '/api/notifications' ? { channels: [channel] } : settings);
  await app.settings('connections', 'email'); const email = channelPanel(app, 'email');
  assert.match(channelPicker(app, 'email').textContent, /Email.*未启用.*配置完整/);
  assert.match(email.textContent, /SMTP 主机/);
  assert.equal(email.querySelectorAll('input').every(input => !input.disabled), true);
  assert.equal(email.querySelector('.channel-fields').hidden, true);
  await email.querySelector('.channel-enable').querySelector('input').click();
  assert.equal(email.querySelector('.channel-fields').hidden, false);
  assert.equal(channel.enabled, false);
  assert.equal(settings.find((entry) => entry.id === 'email.recipient').value, 'old@example.test');
  await byText(email.querySelector('.settings-action-row'), '取消修改').click();
  assert.equal(email.querySelector('.channel-fields').hidden, true);
  assert.equal(byText(email, '保存设置').hidden, true);
});
test('notification UI saves event preferences separately and protects test in-flight state', async () => {
  const app = ui(); const calls = []; const credential = { id: 'SMTP_PASS', configured: true, writable: true, storageClass: 'local-managed' };
  const channel = { id: 'email', enabled: true, readiness: 'configured', missing: [], credential, lastDelivery: { status: 'none' } };
  const settings = [
    { category: 'Notifications', available: true, id: 'email.enabled', description: '启用邮箱通知', type: 'boolean', value: true, validation: {} },
    ...['radar', 'weekly'].map((event) => ({ category: 'Notifications', available: true, id: `notification.${event}`, description: event === 'radar' ? 'Daily Radar 推荐通知' : '周报完成通知', type: 'boolean', value: true, validation: {} })),
    { category: 'Notifications', available: true, id: 'smtp.host', description: 'SMTP 主机', type: 'string', value: 'smtp.example.test', validation: {} },
  ];
  let release;
  app.setApi(async (url, value) => {
    if (url === '/api/credentials') return [credential];
    if (url === '/api/notifications') return { channels: [channel] };
    if (!value) return settings;
    calls.push([url, value]);
    if (url === '/api/notifications/test') return new Promise((resolve) => { release = () => resolve({ status: 'success' }); });
    throw new Error('保存失败，请重试');
  });
  await app.settings('connections', 'notifications');
  assert.equal(app.main.querySelectorAll('.notification-preferences').length, 1);
  assert.doesNotMatch(app.main.textContent, /Weekly 完成后发送邮件/);
  const preferences = app.main.querySelector('.notification-preferences');
  assert.doesNotMatch(preferences.textContent, /当前已开启|未保存/);
  await preferences.querySelector('input').click();
  assert.match(preferences.textContent, /未保存/);
  await byText(app.main, '保存通知偏好').click();
  assert.deepEqual(Array.from(calls[0][1].updates, (entry) => entry.id), ['notification.radar', 'notification.weekly']);
  assert.match(preferences.textContent, /未保存/);
  app.main.replaceChildren(); await app.settings('connections', 'email');
  const modal = channelPanel(app, 'email');
  const host = modal.querySelectorAll('input').find((input) => input.type === 'text'); host.value = 'new.example.test';
  await byText(modal, '保存设置').click(); assert.equal(host.value, 'new.example.test'); assert.match(modal.textContent, /保存失败/);
  const button = byText(modal, '发送测试通知'); const pending = button.click();
  await new Promise((resolve) => setImmediate(resolve)); assert.equal(button.disabled, true); assert.match(modal.querySelector('.notification-test-state').textContent, /正在发送/);
  await button.click(); assert.equal(calls.filter(([url]) => url === '/api/notifications/test').length, 1);
  release(); await pending; assert.equal(button.disabled, false); assert.equal(button.textContent, '发送测试通知'); assert.match(modal.textContent, /发送成功/);
});
test('automation switch saves through its owner and updates visible state', async () => {
  const app = ui(); const calls = []; const settings = [{ category: 'Radar', available: true, id: 'radar.enabled', description: '启用每日雷达', type: 'boolean', value: false, validation: {} }];
  app.setApi(async (url, value) => { if (url === '/api/credentials') return []; if (!value) return settings; calls.push(value); return { saved: true, scheduling: {state:'registered',time:'15:00'} }; });
  await app.settings('automation', 'radar'); assert.match(app.main.textContent, /每日雷达.*在研究简报间隔期间运行每日检索/);
  const row=app.main.querySelector('[data-setting="radar.enabled"]');const toggle=row.querySelector('input');assert.equal(toggle.checked,false);
  toggle.checked=true;await byText(row,'保存').click();assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{id:'radar.enabled',value:true}]);
  assert.equal(settings[0].value,true);assert.equal(toggle.checked,true);
  assert.match(row.querySelector('.automation-feedback').textContent,/每日雷达配置已保存/);
  assert.match(app.main.querySelector('.automation-status').textContent,/系统任务已注册/);
  app.main.replaceChildren();await app.settings('automation','radar');assert.equal(app.main.querySelector('[data-setting="radar.enabled"]').querySelector('input').checked,true);
});
test('Settings uses real state and exposes no demo controls', async () => {
  const app = ui(); const calls = []; const settings = [
    ...[['provider', 'compatible'], ['endpoint', 'https://real.example.test/v1'], ['model', 'real-model']].map(([field, value]) => ({ category:'Models', available:true, id:`ai.${field}`, type:field === 'endpoint' ? 'url' : 'string', value, validation:{} })),
    { category: 'Models', available: true, id: 'translation.enabled', description: '启用标题翻译', type: 'boolean', value: true, validation: {} },
    { category: 'Models', available: true, id: 'translation.model', description: 'translation 模型名称', type: 'string', value: 'real-model', validation: {} },
    { category: 'Models', available: true, id: 'translation.endpoint', description: 'translation API 地址', type: 'url', value: 'https://real.example.test/v1', validation: {} },
    { category: 'Models', available: true, id: 'translation.temperature', description: '采样温度', type: 'number', value: 0.2, validation: { min: 0, max: 2 } },
    { category: 'Advanced', available: true, id: 'translation.timeout', description: '请求超时（毫秒）', type: 'integer', value: 60000, validation: { min: 1000, max: 600000 }, advanced: true },
  ];
  app.setApi(async (url, value) => { if (value) calls.push([url, value]); return url === '/api/credentials' ? [] : settings; });
  await app.settings('review', 'translation');
  const service = app.main.querySelector('.ai-service');
  const model = service.querySelector('[data-ai-field=model]').querySelector('input');
  const endpoint = service.querySelector('[data-ai-field=endpoint]').querySelector('input');
  assert.equal(model.value, 'real-model'); assert.equal(endpoint.value, 'https://real.example.test/v1');
  model.value = 'edited-model';
  assert.equal(settings.find(row => row.id === 'ai.model').value, 'real-model');
  assert.equal(settings.find(row => row.id === 'translation.model').value, 'real-model');
  assert.equal(service.querySelectorAll('input').filter(input => input.type === 'password').length, 0);
  assert.doesNotMatch(app.main.textContent, /示例|演示/);
  assert.doesNotMatch(script, /体验设置示例|查看运行路径示例|renderAdvancedSettingsDemo|advanced-demo/); assert.equal(calls.length, 0);
  model.value = '';
  await byText(service, '保存 AI 配置').click();
  assert.equal(app.document.activeElement, model);
  assert.equal(model.getAttribute('aria-invalid'), 'true');
  assert.equal(endpoint.getAttribute('aria-invalid'), null);
  assert.match(service.querySelector('.field-error').textContent, /请输入模型名称/);
  assert.equal(calls.length, 0);
});
test('AI retains per-provider drafts and rejects simultaneous key and service saves', async () => {
  const app = ui();
  const config = Object.entries({ provider: 'compatible', endpoint: 'https://fixture.invalid/v1', model: 'fixture-model' }).map(([key, value]) => ({ id: `ai.${key}`, category: 'Models', value, available: true, validation: {} }));
  const key = { id: 'PAPERECHO_MODEL_API_KEY', configured: false, writable: true, storageClass: 'unconfigured' };
  let finishKeySave; let settingsSaves = 0;
  app.setApi(async (url, payload) => {
    if (url === '/api/settings') { if (payload) settingsSaves++; return config; }
    if (url === '/api/credentials' && !payload) return [key];
    if (url === '/api/credentials') return new Promise(resolve => {
      finishKeySave = () => {
        Object.assign(key, { configured: true, storageClass: 'local-managed' });
        resolve({ id: key.id, savedToFile: true, currentServiceUpdated: true, status: 'replaced' });
      };
    });
    throw new Error(`Unexpected fixture endpoint: ${url}`);
  });
  await app.settings('review', 'ai');
  const service = app.main.querySelector('.ai-service');
  const provider = service.querySelector('select');
  const model = service.querySelector('[data-ai-field="model"]').querySelector('input');
  const credential = service.querySelector('.ai-credentials');
  const input = credential.querySelectorAll('input').find(field => field.type === 'password');
  const selectProvider = async value => { provider.value = value; await provider.listeners.change({ target: provider }); };
  model.value = 'compatible-draft';
  input.value = 'fixture-only-key'; input.oninput();
  const replacing = byText(credential,'保存密钥').click();
  assert.equal(typeof finishKeySave, 'function');
  await selectProvider('anthropic');
  assert.equal(credential.hidden, true);
  assert.equal(model.value, '');
  model.value = 'anthropic-draft';
  await byText(service,'保存 AI 配置').click();
  assert.match(service.textContent,/密钥操作进行中/);
  assert.equal(settingsSaves, 0);
  finishKeySave(); await replacing;
  await selectProvider('compatible');
  assert.equal(model.value, 'compatible-draft');
  assert.equal(credential.hidden, false);
  assert.equal(input.value, '');
  await selectProvider('anthropic');
  assert.equal(model.value, 'anthropic-draft');
  await byText(service,'保存 AI 配置').click();
  assert.equal(settingsSaves, 1);
});

test('feedback has one unfiltered server view and only manual choices appear selected', async () => {
  const app = ui(), requests = [];
  const [ordinary, manuallyRated, held] = papers(3);
  manuallyRated.manualGrade = 'D';
  manuallyRated.effectiveGrade = 'D';
  app.setApi(async url => {
    requests.push(url);
    return { runId: 'fixture', total: 3, items: [ordinary, manuallyRated, held] };
  });
  await app.paperReview();
  assert.deepEqual(requests, ['/api/weekly?view=all&offset=0&limit=25&orderAt=latest&focus=unrated']);
  assert.equal(work(app.main).querySelector('select'), null);
  assert.equal(work(app.main).querySelectorAll('article').length, 1);
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'false');
  await byText(app.main, '下一篇').click();
  assert.equal(byText(app.main, 'D').getAttribute('aria-pressed'), 'true');
  await byText(app.main, '下一篇').click();
  assert.ok(work(app.main).querySelector('.review-badge'));
});

test('C downgrade and drop remain distinct canonical history revisions', async (t) => {
  const base = new URL('./runs/control-review/', import.meta.url); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(fileURLToPath(base), 'feedback-c-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false }); const items = papers(2); items[0].finalGrade = 'C'; items[1].finalGrade = 'B'; items.forEach((item) => { item.needsReview = false; });
  await service.submit({ kind: 'paper_feedback', paper: items[0], value: 'maybe', requestId: 'legacy-c-down' });
  await service.submit({ kind: 'paper_feedback', paper: items[0], value: 'irrelevant', requestId: 'legacy-c-drop' });
  const state = await readCanonicalFeedback(root);
  assert.deepEqual(state.history.map((entry) => entry.feedback), ['downgrade', 'drop']);
  assert.deepEqual(state.history.map((entry) => entry.revision), [1, 2]);
});
test('Research Feedback shares the document content column', async () => {
  const app = ui(); await app.research(); const form = app.main.querySelector('.research-form');
  assert.match(form.className, /page-content/); assert.match(form.className, /document-column/); assert.ok(form.querySelector('textarea'));
});
test('Research Feedback retry clears the previous error only after confirmed durable saving', async () => {
  const app = ui(), calls = [];
  app.setApi(async (url, input) => {
    calls.push([url, input]);
    if (calls.length === 1) throw new Error('SYNTHETIC_SAVE_FAILURE');
    return { saved: true, status: 'pending', suggestions: 0 };
  });
  await app.research(); const input = app.main.querySelector('textarea'); input.value = '合成研究反馈';
  await byText(app.main, '提交研究反馈').click();
  assert.equal(app.notice.dataset.kind, 'error'); assert.equal(input.value, '合成研究反馈');
  assert.match(app.main.textContent, /提交未完成/); assert.doesNotMatch(app.main.textContent, /已保存/);
  await byText(app.main, '提交研究反馈').click();
  assert.equal(calls.length, 2); assert.equal(calls[0][1].requestId, calls[1][1].requestId);
  assert.equal(app.notice.textContent, ''); assert.equal(app.notice.dataset.kind, 'success');
  assert.match(app.main.textContent, /已保存，等待下一次工作流处理/); assert.equal(input.value, '');
});

test('Research Feedback confirms durable saving and waits for workflow without exposing new suggestions', async () => {
  const app = ui(); const calls = [];
  app.setApi(async (url, input) => { calls.push([url, input]); return { saved: true, status: 'pending', suggestions: 0, warnings: [] }; });
  await app.research(); const input = app.main.querySelector('textarea'); input.value = '需要更多机制研究';
  await byText(app.main, '提交研究反馈').click();
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/api/research');
  assert.match(app.main.textContent, /已保存，等待下一次工作流处理/);
  assert.equal(byText(app.main, '查看规则建议').hidden, true); assert.equal(input.value, '');
  assert.doesNotMatch(app.main.textContent, /产生 \d+ 条/);
});

for (const [emailEnabled, qqEnabled] of [[false, false], [true, false], [false, true], [true, true]]) test(`notification panels independently render Email=${emailEnabled}, QQ=${qqEnabled}`, async () => {
  const app = ui();
  const channel = (id, enabled) => ({ id, displayName: id === 'email' ? '邮箱' : 'QQ', enabled, readiness: 'configured', missing: [], credential: { id: id === 'email' ? 'SMTP_PASS' : 'QQ_BOT_APP_SECRET', configured: true, writable: true, storageClass: 'local-managed' }, lastDelivery: { status: id === 'email' ? 'success' : 'failed', error: id === 'email' ? null : 'rate_limited' } });
  const channels = [channel('email', emailEnabled), channel('qq', qqEnabled)];
  const settings = channels.map(item => ({ category: 'Notifications', available: true, id: `${item.id}.enabled`, description: `启用${item.displayName}通知`, type: 'boolean', value: item.enabled, validation: {} }));
  app.setApi(async url => url === '/api/settings' ? settings : url === '/api/credentials' ? [] : { channels });
  await app.settings('connections', 'notifications');
  assert.equal(app.main.querySelectorAll('.channel-editor').length, 2);
  assert.ok(channelPicker(app, 'email'));
  assert.ok(channelPicker(app, 'qq'));
  assert.match(app.main.textContent, /发送成功/);
  assert.match(app.main.textContent, /发送频率受限/);
  assert.deepEqual(app.main.querySelectorAll('input').filter(input => input.type === 'checkbox').map(input => input.checked), [emailEnabled, qqEnabled]);
  for (const [id, enabled] of [['email', emailEnabled], ['qq', qqEnabled]]) assert.ok(channelPicker(app, id).textContent.includes(enabled ? '已启用' : '未启用'));
});

test('A configured but disabled QQ channel can send a test without enabling notifications', async () => {
  const app = ui(); const calls = [];
  const credential = { id: 'QQ_BOT_APP_SECRET', configured: true, writable: true, storageClass: 'local-managed' };
  const channel = { id: 'qq', displayName: 'QQ', enabled: false, readiness: 'configured', missing: [], credential, lastDelivery: { status: 'none' } };
  const setting = (id, type, value, validation = {}) => ({ id, type, value, validation, category: 'Notifications', description: id, available: true });
  const settings = [setting('qq.enabled', 'boolean', false), setting('qq.appId', 'string', 'fixture-app'), setting('qq.targetType', 'enum', 'user', { values: ['user', 'group'] }), setting('qq.targetId', 'string', 'fixture-openid')];
  app.setApi(async (url, input) => {
    if (url === '/api/settings') return settings;
    if (url === '/api/credentials' && !input) return [credential];
    if (url === '/api/notifications') return { channels: [channel] };
    if (url === '/api/schedule-status') return { registration: { state: 'paused' } };
    calls.push([url, input]);
    if (url === '/api/credentials') { credential.configured = input.action !== 'clear'; credential.storageClass = credential.configured ? 'local-managed' : 'unconfigured'; return { id: input.id, status: credential.configured ? 'replaced' : 'cleared', savedToFile: true, currentServiceUpdated: true }; }
    if (url === '/api/notifications/test') { channel.lastDelivery = { status: 'success', kind: 'test' }; return { status: 'success' }; }
    throw new Error('unexpected mutation');
  });
  await app.settings('connections', 'qq');
  const card = channelPanel(app, 'qq');
  assert.equal(card.hidden, false);
  assert.equal(card.querySelector('.channel-fields').hidden, true);
  assert.match(card.textContent, /单聊用户/);
  assert.match(card.textContent, /群聊/);
  await byText(card, '发送测试通知').click();
  assert.equal(calls[0][1].channel, 'qq');
  assert.match(card.textContent, /平台 API 已接受消息/);
  await card.querySelector('.channel-enable').querySelector('input').click();
  assert.equal(card.querySelector('.channel-fields').hidden, false);
  await byText(card, '修改').click();
  const input = card.querySelectorAll('input').find(input => input.type === 'password');
  assert.equal(input.value, '');
  input.value = 'typed-fixture-secret'; input.oninput();
  await byText(card, '保存密钥').click();
  assert.equal(input.value, '');
  await byText(card, '清除凭据').click();
  assert.equal(credential.configured, false);
  assert.equal(channel.enabled, false);
  assert.equal(calls.some(([url]) => url === '/api/settings'), false);
  assert.equal(card.textContent.includes('typed-fixture-secret'), false);
});
test('zero results and legacy feedback remain understandable', async () => {
  const app = ui();
  app.setApi(async () => ({ runId: null, total: 0, items: [] }));
  await app.paperReview();
  assert.match(app.main.textContent, /暂无可评级文献/);
  app.main.replaceChildren();
  const item = { ...papers(1)[0], feedback: 'relevant', manualReviewPending: false };
  app.setApi(async () => ({ runId: 'fixture', total: 1, items: [item] }));
  await app.paperReview();
  assert.equal(byText(app.main, 'B').getAttribute('aria-pressed'), 'false');
  assert.equal(byText(app.main, '撤销人工评级').hidden, true);
});

const channelPanel = (app, id) => app.main.querySelector(`[data-channel="${id}"]`);
const channelPicker = (app, id) => app.main.querySelectorAll('button').find(button => button.getAttribute('aria-controls') === `channel-editor-${id}`);
const channelToggle = panel => panel.querySelector('.channel-enable').querySelector('input');

function notificationUiFixture({ fail = false, external = false } = {}) {
  const app = ui(); const calls = [];
  const ids = ['email', 'qq', 'wechat', 'feishu', 'wecom'];
  const channels = ids.map(id => ({ id, enabled: false, readiness: 'configured', missing: [], credential: { id: { email: 'SMTP_PASS', qq: 'QQ_BOT_APP_SECRET', wechat: 'WXPUSHER_APP_TOKEN', feishu: 'FEISHU_WEBHOOK_URL', wecom: 'WECOM_WEBHOOK_URL' }[id], configured: true, writable: !external, storageClass: external ? 'external-managed' : 'local-managed', reason: external ? '由外部环境管理，只读' : '' }, lastDelivery: { status: 'none' } }));
  const entries = ids.map(id => ({ category: 'Notifications', id: `${id}.enabled`, description: `启用 ${id}`, available: true, type: 'boolean', value: false, validation: {} }));
  entries.push({ category: 'Notifications', id: 'smtp.host', description: 'SMTP 主机', available: true, type: 'string', value: 'old.example.test', validation: {} });
  for (const [event, description, value] of [
    ['radar', 'Daily Radar 推荐通知', true], ['weekly', '周报完成通知', false],
    ['failure', '运行失败时通知', false], ['health', '运行健康状态提醒', true],
  ]) entries.push({ category: 'Notifications', id: `notification.${event}`, description, available: true, type: 'boolean', value, validation: {} });
  app.setApi(async (url, input) => {
    if (!input) return url === '/api/settings' ? entries : url === '/api/credentials' ? [] : { channels };
    calls.push([url, input]);
    if (fail) throw new Error('保存失败，请重试');
    if (url === '/api/settings') for (const update of input.updates) {
      const entry = entries.find(item => item.id === update.id);
      if (entry) entry.value = update.value;
      const channel = channels.find(item => update.id === `${item.id}.enabled`);
      if (channel) channel.enabled = update.value;
    }
    return { saved: true, status: 'success' };
  });
  return { app, calls, channels, entries };
}
for (const id of ['email', 'qq', 'wechat', 'feishu', 'wecom']) test(`notification ${id} legacy link selects an inline editor with an independent switch`, async () => {
  const { app, calls } = notificationUiFixture();
  assert.equal(app.parseRoute(`#settings/connections/${id}`).settingsView, id);
  assert.deepEqual(Array.from(app.settingViews.connections, entry => entry[0]), ['notifications', 'credentials']);
  await app.settings('connections', id);
  assert.equal(app.main.querySelectorAll('.channel-editor').length, 5);
  assert.equal(app.main.querySelectorAll('.settings-editor-picker').length, 1);
  assert.equal(app.main.querySelectorAll('.channel-enable').length, 5);
  const editor = channelPanel(app, id);
  assert.equal(editor.hidden, false);
  assert.equal(channelPicker(app, id).getAttribute('aria-pressed'), 'true');
  assert.equal(app.body.querySelector('.channel-backdrop'), null);
  assert.notEqual(app.main.inert, true);
  const other = id === 'email' ? 'qq' : 'email';
  await channelPicker(app, other).click();
  assert.equal(editor.hidden, true);
  assert.equal(channelPanel(app, other).hidden, false);
  assert.equal(channelPicker(app, other).getAttribute('aria-pressed'), 'true');
  assert.equal(calls.length, 0);
});

test('channel Save persists enable and host together; switching and cancelling preserve independent state', async () => {
  const { app, calls } = notificationUiFixture(); await app.settings('connections', 'email');
  const panel = channelPanel(app, 'email');
  const host = () => panel.querySelectorAll('input').find(node => node.type === 'text');
  assert.equal(panel.querySelector('.channel-fields').hidden, true);
  await channelToggle(panel).click(); host().value = 'new.example.test'; panel.oninput();
  assert.equal(panel.querySelector('.channel-fields').hidden, false);
  assert.equal(host().closest('.setting').querySelector('.field-feedback').children[0].className, 'field-note');
  assert.match(host().getAttribute('aria-describedby'), /^hint-/);
  await channelPicker(app, 'qq').click();
  await channelToggle(channelPanel(app, 'qq')).click();
  await channelPicker(app, 'email').click();
  assert.equal(host().value, 'new.example.test');
  assert.equal(channelToggle(panel).checked, true);
  await byText(panel, '保存设置').click();
  assert.equal(panel.hidden, false);
  assert.match(channelPicker(app, 'email').textContent, /已启用 · 配置完整/);
  assert.deepEqual(Array.from(calls[0][1].updates, entry => entry.id), ['smtp.host', 'email.enabled']);
  assert.match(panel.querySelector('.settings-action-feedback').textContent, /通知设置已保存/);
  host().value = 'cancelled.example.test';
  await channelToggle(panel).click();
  assert.equal(panel.querySelector('.save-state'), null);
  await byText(panel, '取消修改').click();
  assert.equal(calls.length, 1);
  assert.equal(host().value, '');
  assert.equal(channelToggle(panel).checked, true);
  assert.equal(app.document.activeElement, channelToggle(panel));
  await channelPicker(app, 'qq').click();
  assert.equal(channelToggle(channelPanel(app, 'qq')).checked, true);
  assert.match(channelPicker(app, 'qq').textContent, /未启用.*有未保存修改/);
});

test('failed channel Save keeps the visible input and focuses its action feedback; external credential stays read-only', async () => {
  const { app } = notificationUiFixture({ fail: true, external: true }); await app.settings('connections', 'email');
  const panel = channelPanel(app, 'email');
  const input = panel.querySelectorAll('input').find(node => node.type === 'text');
  await channelToggle(panel).click();
  input.value = 'unsaved.example.test'; await byText(panel, '保存设置').click();
  assert.equal(panel.hidden, false); assert.equal(input.value, 'unsaved.example.test');
  assert.match(channelPicker(app, 'email').textContent, /未启用/);
  assert.equal(app.document.activeElement, panel.querySelector('.settings-action-feedback').querySelector('.field-error'));
  assert.match(panel.textContent, /外部环境管理/); assert.equal(panel.querySelectorAll('input').some(node => node.type === 'password'), false);
});

test('one channel picker and independent event switches never write each other’s settings', async () => {
  const { app, calls } = notificationUiFixture(); await app.settings('connections', 'notifications');
  assert.equal(app.main.querySelectorAll('.settings-editor-picker').length, 1);
  assert.equal(app.main.querySelectorAll('.notification-global-channels').length, 0);
  const section = app.main.querySelector('.settings-body');
  assert.equal(section.querySelector('.automation-settings'), null);
  assert.equal(section.children[0], section.querySelector('.notification-preferences'));
  assert.equal(section.children[0].querySelector('h3').textContent, '通知发送时机');
  assert.equal(section.children[1].className, 'settings-editor-layout');
  const preferences = section.children[0];
  const switches = preferences.querySelectorAll('input');
  assert.equal(preferences.querySelector('details'), null);
  assert.deepEqual(switches.map(input => input.getAttribute('aria-label')), ['每日雷达通知', '研究简报通知', '运行失败时通知', '运行健康状态提醒']);
  assert.deepEqual(switches.map(input => input.checked), [true, false, false, true]);
  await channelPicker(app, 'qq').click();
  await channelToggle(channelPanel(app, 'qq')).click();
  for (const input of switches) await input.click();
  await byText(app.main, '保存通知偏好').click();
  assert.deepEqual(Array.from(calls[0][1].updates, entry => [entry.id, entry.value]), [
    ['notification.radar', false], ['notification.weekly', true], ['notification.failure', true], ['notification.health', false],
  ]);
  assert.match(channelPicker(app, 'qq').textContent, /未启用.*有未保存修改/);
  await byText(channelPanel(app, 'qq'), '保存设置').click();
  assert.deepEqual(Array.from(calls[1][1].updates, entry => [entry.id, entry.value]), [['qq.enabled', true]]);
  assert.match(channelPicker(app, 'qq').textContent, /已启用/);
  await app.settings('connections', 'notifications');
  assert.deepEqual(app.main.querySelector('.notification-preferences').querySelectorAll('input').map(input => input.checked), [false, true, true, false]);
});

test('disabled credential-only provider hides the unchanged save action', async () => {
  const { app, calls } = notificationUiFixture(); await app.settings('connections', 'wecom');
  const panel = channelPanel(app, 'wecom');
  assert.equal(byText(panel, '保存设置').hidden, true);
  assert.equal(byText(panel, '取消修改').hidden, true);
  assert.equal(calls.length, 0);
});

test('Crossref Settings UI saves/reloads Public and Polite configuration, tests connections and preserves existing sources', async t => {
  const {ConfigService}=await import('../workflow/tools/lib/control_config_service.mjs');
  const {testCrossrefConnection}=await import('../workflow/tools/stage1/retrieval_sources.mjs');
  await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/crossref-ui-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;
  template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:['pubmed_pmc','rss','openalex'],retrieval:{crossref:{enabled:false,query:'graphene'}}};template.openalex={enabled:true,query:'graphene'};
  await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));
  const config=new ConfigService({root,env:{}}),app=ui();let requests=0;const modes=[];
  app.setApi(async(url,payload)=>{
    if(url==='/api/settings')return payload?config.updateMany(payload.updates):config.list();
    if(url==='/api/credentials')return [{id:'OPENALEX_API_KEY',configured:false,writable:true,storageClass:'unconfigured'}];
    if(url==='/api/sources/crossref/test')return testCrossrefConnection({config:(await config.readOwner('source_selection.json')).retrieval.crossref,fetchImpl:async(_url,options)=>{requests++;modes.push(options.headers['User-Agent']);return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify({message:{items:[]}})};}});
    throw new Error(`Unexpected Crossref fixture endpoint: ${url}`);
  });
  const card=()=>app.main.querySelectorAll('.settings-section').find(node=>node.textContent.includes('保存 Crossref'));
  const action=(text)=>{const button=card().querySelectorAll('button').find(node=>node.textContent===text);assert.ok(button,text);return button;};
  await app.settings('common','databases');assert.ok(card());assert.equal(requests,0);
  assert.equal(card().dataset.enabled,'false');
  card().querySelectorAll('input').find(node=>node.type==='email').value='contact@example.test';
  await action('保存 Crossref').click();
  assert.equal(card().dataset.enabled,'false');
  await enableSource(app,'crossref',true);
  assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref']);
  assert.equal((await config.list()).find(row=>row.id==='crossref.mailto').value,'contact@example.test');
  const contactRow=card().querySelectorAll('.setting').find(node=>node.textContent.includes('联系邮箱（可选'));assert.match(contactRow.textContent,/当前：已配置/);assert.ok(!card().textContent.includes('contact@example.test'));assert.equal(requests,0);
  await action('测试 Crossref 连接').click();assert.match(card().textContent,/Polite：Crossref 连接成功/);
  await action('清除联系邮箱').click();assert.equal((await config.list()).find(row=>row.id==='crossref.mailto').value,'');
  await action('测试 Crossref 连接').click();assert.match(card().textContent,/Public：Crossref 连接成功/);
  await enableSource(app,'crossref',false);
  assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex']);
  assert.equal(requests,2);assert.match(modes[0],/mailto:contact@example.test/);assert.equal(modes[1],'PaperEcho/2.7');
});

test('Europe PMC Settings UI saves/reloads source and preprint switches, preserves other sources and tests public access',async t=>{
  const {fetchEuropePmc,testEuropePmcConnection}=await import('../workflow/tools/stage1/retrieval_sources.mjs');
  await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/europe-pmc-ui-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;
  template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:['pubmed_pmc','rss','openalex','crossref'],retrieval:{crossref:{enabled:true},europe_pmc:{enabled:false,query:'graphene'}}};template.openalex={enabled:true,query:'graphene'};
  await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));const config=new ConfigService({root,env:{}}),app=ui();let requests=0;
  const fetchImpl=async(url,options)=>{requests++;assert.equal(new URL(url).searchParams.get('pageSize'),'1');assert.equal(options.headers.Authorization,undefined);return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify({hitCount:1,resultList:{result:[{source:'MED',id:'123',title:'Fixture'}]}})};};
  app.setApi(async(url,payload)=>{if(url==='/api/settings')return payload?config.updateMany(payload.updates):config.list();if(url==='/api/credentials')return [{id:'OPENALEX_API_KEY',configured:false,writable:true,storageClass:'unconfigured'}];if(url==='/api/sources/europe-pmc/test')return testEuropePmcConnection({fetchImpl});throw new Error(`Unexpected Europe PMC fixture endpoint: ${url}`);});
  const card=()=>app.main.querySelectorAll('.settings-section').find(node=>node.textContent.includes('保存 Europe PMC'));
  const action=text=>{const button=card().querySelectorAll('button').find(node=>node.textContent===text);assert.ok(button,text);return button;};
  await app.settings('common','databases');assert.equal(requests,0);assert.ok(card());assert.equal(card().querySelectorAll('input').filter(node=>node.type==='password').length,0);
  const preprints=card().querySelectorAll('input').find(node=>node.type==='checkbox');await preprints.click();await action('保存 Europe PMC').click();
  await enableSource(app,'europe_pmc',true);
  assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref','europe_pmc']);assert.equal((await config.list()).find(row=>row.id==='europe_pmc.include_preprints').value,true);
  assert.equal(card().querySelectorAll('input').filter(node=>node.type==='checkbox').every(node=>node.checked),true);assert.equal(requests,0);
  await action('测试 Europe PMC 连接').click();assert.match(card().textContent,/Europe PMC 连接成功/);assert.equal(requests,1);
  await enableSource(app,'europe_pmc',false);assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref']);
  const disabled=await fetchEuropePmc({}, {enabled:false}, {fetchImpl});assert.equal(disabled.items.length,0);assert.equal(requests,1);
});

test('arXiv Settings UI persists independent source/update switches and tests public access without a key',async t=>{
  const {testArxivConnection}=await import('../workflow/tools/stage1/arxiv_source.mjs');await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/arxiv-ui-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:['pubmed_pmc','rss','openalex','crossref','europe_pmc'],retrieval:{crossref:{enabled:true},europe_pmc:{enabled:true},arxiv:{enabled:false,query:'electron'}}};template.openalex={enabled:true,query:'electron'};await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));const config=new ConfigService({root,env:{}}),app=ui();let requests=0;
  app.setApi(async(url,payload)=>{if(url==='/api/settings')return payload?config.updateMany(payload.updates):config.list();if(url==='/api/credentials')return [{id:'OPENALEX_API_KEY',configured:false,writable:true,storageClass:'unconfigured'}];if(url==='/api/sources/arxiv/test')return testArxivConnection({root,fetchImpl:async(target,options)=>{requests++;assert.equal(new URL(target).searchParams.get('max_results'),'1');assert.equal(options.headers.Authorization,undefined);return {ok:true,status:200,headers:{get:()=>null},text:async()=>'<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>0</opensearch:totalResults><opensearch:startIndex>0</opensearch:startIndex></feed>'};}});throw new Error(`Unexpected arXiv fixture endpoint: ${url}`);});
  const card=()=>app.main.querySelectorAll('.settings-section').find(node=>node.textContent.includes('保存 arXiv')),action=text=>{const button=card().querySelectorAll('button').find(node=>node.textContent===text);assert.ok(button,text);return button;};
  await app.settings('common','databases');assert.equal(requests,0);assert.ok(card());assert.equal(card().querySelectorAll('input').filter(node=>node.type==='password').length,0);
  await enableSource(app,'arxiv',true);assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref','europe_pmc','arxiv']);assert.equal(requests,0);
  const toggles=card().querySelectorAll('input').filter(node=>node.type==='checkbox');assert.equal(toggles.length,1);assert.equal(toggles[0].checked,true);await toggles[0].click();await action('保存 arXiv').click();assert.equal((await config.list()).find(row=>row.id==='arxiv.update_checks_enabled').value,false);
  await action('测试 arXiv 连接').click();assert.match(card().textContent,/arXiv 连接成功/);assert.equal(requests,1);
  await enableSource(app,'arxiv',false);assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref','europe_pmc']);
});

test('Semantic Scholar Settings UI saves/reloads mode and source, replaces/clears write-only keys and tests access',async t=>{
  const {testSemanticScholarConnection}=await import('../workflow/tools/stage1/retrieval_sources.mjs');await fs.mkdir('tests/runs',{recursive:true});const root=await fs.mkdtemp(path.resolve('tests/runs/semantic-scholar-ui-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json'));template.schemaVersion=6;template.sources={research_domain:'biomedical',domain_options:{biomedical:{primary_sources:['pubmed_pmc'],supplemental_sources:['rss']}},override_enabled_sources:['pubmed_pmc','rss','openalex','crossref','europe_pmc','arxiv'],retrieval:{crossref:{enabled:true},europe_pmc:{enabled:true},arxiv:{enabled:true},semantic_scholar:{enabled:false,query:'graphene'}}};template.openalex={enabled:true,query:'graphene'};await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));const {SecretService}=await import('../workflow/tools/lib/control_credentials_service.mjs');const secrets=new SecretService({root,env:{}}),config=new ConfigService({root,env:{}}),app=ui();const modes=[];
  app.setApi(async(url,payload)=>{if(url==='/api/settings')return payload?config.updateMany(payload.updates):config.list();if(url==='/api/credentials')return payload?payload.action==='clear'?secrets.clear(payload.id):secrets.replace(payload.id,payload.value):secrets.list();if(url==='/api/sources/semantic-scholar/test')return testSemanticScholarConnection({secrets,fetchImpl:async(target,options)=>{assert.equal(new URL(target).searchParams.get('limit'),'1');modes.push(options.headers['x-api-key']);return {ok:true,status:200,headers:{get:()=>null},text:async()=>JSON.stringify({total:0,data:[]})};}});throw new Error(`Unexpected Semantic Scholar fixture endpoint: ${url}`);});
  const card=()=>app.main.querySelectorAll('.settings-section').find(node=>node.textContent.includes('保存 Semantic Scholar')),action=(node,text)=>{const button=node.querySelectorAll('button').find(row=>row.textContent===text);assert.ok(button,text);return button;},keyRow=()=>card().querySelector('[data-credential="SEMANTIC_SCHOLAR_API_KEY"]');
  await app.settings('common','databases');assert.equal(modes.length,0);assert.ok(card());assert.equal(keyRow().querySelector('input').type,'password');assert.equal(keyRow().querySelector('input').value,'');
  await enableSource(app,'semantic_scholar',true);const choices=card().querySelectorAll('input').filter(node=>node.type==='radio');assert.deepEqual(choices.map(node=>node.value),['bulk','search']);for(const choice of choices)choice.checked=choice.value==='search';await action(card(),'保存 Semantic Scholar').click();assert.equal((await config.list()).find(row=>row.id==='semantic_scholar.search_mode').value,'search');assert.equal(card().querySelectorAll('input').find(node=>node.type==='radio'&&node.checked).value,'search');assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref','europe_pmc','arxiv','semantic_scholar']);
  for(const key of ['fixture-ui-first','fixture-ui-second']){const row=keyRow();if((await secrets.list()).find(item=>item.id==='SEMANTIC_SCHOLAR_API_KEY').configured)await action(row,'修改').click();const input=row.querySelector('input');input.value=key;input.oninput();await action(row,'保存密钥').click();assert.equal(keyRow().querySelector('input').value,'');assert.ok(!app.main.textContent.includes(key));}
  await action(card(),'测试 Semantic Scholar 连接').click();assert.match(card().textContent,/Key：Semantic Scholar 连接成功/);assert.deepEqual(modes,['fixture-ui-second']);await action(keyRow(),'清除凭据').click();await action(card(),'测试 Semantic Scholar 连接').click();assert.match(card().textContent,/匿名：Semantic Scholar 连接成功/);assert.deepEqual(modes,['fixture-ui-second',undefined]);
  await enableSource(app,'semantic_scholar',false);assert.deepEqual((await config.list()).find(row=>row.id==='sources.override').value,['pubmed_pmc','rss','openalex','crossref','europe_pmc','arxiv']);assert.ok(!(await fs.readFile(path.join(root,'config/paperecho.config.json'),'utf8')).includes('fixture-ui-second'));
});


test('all research queries stay with their existing owners when Settings edits source parameters or enablement', async t => {
  await fs.mkdir('tests/runs', { recursive: true });
  const root = await fs.mkdtemp(path.resolve('tests/runs/source-query-settings-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'config'));
  const template = JSON.parse(await fs.readFile('config/paperecho.config.example.json', 'utf8'));
  const pubmed = '"synthetic marker"[Title/Abstract] AND (water OR flow)';
  const openalex = 'river* AND "sample method"';
  const queries = { crossref: 'delta AND "study method"', europe_pmc: 'water AND (sediment OR lake)',
    arxiv: 'optics AND NOT calibration', semantic_scholar: '(flow OR water) AND transport' };
  template.schemaVersion = 6;
  template.pubmed = { query: pubmed };
  template.openalex = { enabled: true, query: openalex, per_page: 20 };
  template.rss = { sources: [{ name: 'Fixture', url: 'https://example.invalid/feed.xml', enabled: true }] };
  template.sources = {
    override_enabled_sources: ['pubmed_pmc', 'rss', 'openalex'],
    retrieval: Object.fromEntries(Object.entries(queries).map(([id, query]) => [id, { query }])),
  };
  await fs.writeFile(path.join(root, 'config/paperecho.config.json'), JSON.stringify(template));
  const config = new ConfigService({ root, env: {} }), app = ui();
  const written = [];
  app.setApi(async (url, payload) => {
    if (url === '/api/credentials') return [];
    if (!payload) return config.list();
    written.push(...payload.updates.map(entry => entry.id));
    return config.updateMany(payload.updates);
  });
  const checkUi = () => {
    for (const input of app.main.querySelectorAll('input, textarea')) {
      assert.doesNotMatch(input.getAttribute('aria-label') || '', /检索式|相关性查询|研究词|检索词/);
    }
    assert.ok(app.main.querySelector('[data-source-editor=rss]').querySelectorAll('input').some(input => input.type === 'url'));
  };
  const verifyQueries = async () => {
    assert.equal((await config.readOwner('pubmed_pmc_search.json')).query, pubmed);
    assert.equal((await config.readOwner('openalex_search.json')).query, openalex);
    const { retrieval } = await config.readOwner('source_selection.json');
    for (const [id, query] of Object.entries(queries)) assert.equal(retrieval[id].query, query);
  };
  await app.settings('common', 'databases');
  checkUi();
  const europe = app.main.querySelector('[data-source-editor=europe_pmc]');
  europe.querySelectorAll('input').find(input => input.type === 'number').value = '25';
  await byText(europe, '保存 Europe PMC').click();
  assert.equal(europe.dataset.enabled, 'false');
  await enableSource(app, 'europe_pmc', true);
  await enableSource(app, 'openalex', false);
  await verifyQueries();
  assert.equal(written.some(id => /\.query$/.test(id)), false);
  app.main.replaceChildren();
  await app.settings('common', 'databases');
  checkUi();
  assert.equal(app.main.querySelector('[data-source-editor=europe_pmc]').dataset.enabled, 'true');
  assert.match(app.main.querySelector('[data-source-editor=europe_pmc]').textContent, /当前：25/);
});

test('RSS configured journals survive collection, Local reload, weekly API and real workbench cards', async t => {
  await fs.mkdir('tests/runs', {recursive:true});
  const root = await fs.mkdtemp(path.resolve('tests/runs/rss-workbench-'));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  const template = JSON.parse(await fs.readFile('config/paperecho.config.example.json','utf8'));
  const sources = [
    {name:'Feed alias A',url:'https://example.org/feed?a=1',enabled:true,publicationTitle:'Journal A'},
    {name:'Feed alias B',url:'https://example.org/feed?a=2',enabled:true,publicationTitle:'Journal B'},
    {name:'Combined feed',url:'https://example.org/combined',enabled:true},
  ];
  template.schemaVersion = 6;
  template.rss = {sources};
  await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));
  const config = new ConfigService({root,env:{}});
  assert.deepEqual(loadRssSources({root}).sources.map(s=>s.publicationTitle || ''),['Journal A','Journal B','']);
  let requests = 0;
  const collected = await fetchRssAll({root,fetchImpl:async url=>{
    requests++;
    const index=sources.findIndex(s=>s.url===url);
    return {ok:true,status:200,headers:{get:()=>null},text:async()=>`<rss><channel><title>Latest Results</title><item><title>Collected ${index}</title><link>https://example.org/paper/${index}</link></item></channel></rss>`};
  }});
  assert.equal(requests,3); assert.deepEqual(collected.failed,[]);
  const records = collected.items.map(item=>({...item,rule_grade:'B',llm_review_grade:'B',final_grade:'B',semantic_stage_status:'completed'}));
  records.push(
    {...records[0],title:'Historical A',url:'https://example.org/history-a',journal:'',publicationTitle:'',rss_publication_title_origin:undefined},
    {...records[1],title:'Historical manual B',url:'https://example.org/history-b',journal:'',publicationTitle:'',rss_publication_title_origin:undefined,rule_grade:'A'},
    {...records[0],title:'Unknown feed',url:'https://example.org/unknown',feed_url:'',journal:'',publicationTitle:'',rss_publication_title_origin:undefined},
    {...records[0],title:'Intrinsic venue',url:'https://example.org/intrinsic',journal:'Article Journal',publicationTitle:'Article Journal',rss_publication_title_origin:'item'},
  );
  const merged = dedupWithDiagnostics(records).items;
  const local = new LocalRepository(path.join(root,'local'),{sharedIndexPath:path.join(root,'index.json')});
  await local.load(); local.upsertPapers(merged,{runId:'rss-display'}); await local.save();
  const original = await fs.readFile(local.papersPath,'utf8');
  const loaded = await new LocalRepository(local.root,{sharedIndexPath:path.join(root,'index.json')}).load();
  const reviewRoot=path.join(root,'review'), context={researchRoot:reviewRoot,reviewRoot,runRoot:path.join(reviewRoot,'runs'),localRepository:loaded,env:{}};
  const runDir=path.join(context.runRoot,'rss-display'); await fs.mkdir(runDir,{recursive:true});
  await fs.writeFile(path.join(runDir,'run_group.json'),JSON.stringify({schemaVersion:1,runId:'rss-display',startedAt:'2026-11-17T00:00:00Z',status:'completed',pipelineMode:'local',artifacts:[{kind:'weekly_export'}]}));
  let query=new ReviewQueryService({root,context,config,feedback:{current:async()=>[]},rules:{list:async()=>[]}});
  const check = async (a,b) => {
    const data=await query.weekly({limit:200}), byTitle=new Map(data.items.map(item=>[item.title,item]));
    assert.equal(byTitle.get('Historical A').journal,a);
    assert.equal(byTitle.get('Historical manual B').journal,b);
    assert.equal(byTitle.get('Collected 0').journal,a); assert.equal(byTitle.get('Collected 1').journal,b);
    assert.equal(byTitle.get('Collected 2').journal,''); assert.equal(byTitle.get('Unknown feed').journal,'');
    assert.equal(byTitle.get('Intrinsic venue').journal,'Article Journal');
    assert.equal(byTitle.get('Historical manual B').needsReview,true);
    assert.equal(byTitle.get('Historical A').needsReview,false);
    for (const [section,title,journal] of [['normal','Collected 0',a],['normal','Collected 1',b],['normal','Historical A',a],['manual','Historical manual B',b]]) {
      const app=ui(); app.setApi(async url=> {
        if (url==='/api/pending-summary') return query.pendingSummary();
        const page=await query.weekly({limit:200});
        return {...page,total:1,items:page.items.filter(item=>item.title===title)};
      });
      await app.paperReview(section === 'manual');
      const card=app.main.querySelectorAll('article').find(node=>node.querySelector('h3')?.textContent===title);
      assert.ok(card,title); assert.ok(card.textContent.includes(journal)); assert.match(card.textContent,/RSS/);
    }
  };
  await check('Journal A','Journal B');
  await config.update('rss.sources',sources.map((source,i)=>({...source,...(i===0?{publicationTitle:'Journal A Updated'}:{}),enabled:i!==1})));
  assert.equal(loadRssSources({root}).sources.length,2);
  await check('Journal A Updated','Journal B'); // Disabled sources still identify historical papers.
  // Exercise the Desktop/Web persisted artifact reader as well, without any Zotero access.
  const pipeline=path.join(reviewRoot,'pipeline/rss-display'); await fs.mkdir(pipeline,{recursive:true});
  const admitted=loaded.papers.map((item,i)=>({...item,itemKey:`RSSKEY${i}`}));
  await fs.writeFile(path.join(pipeline,'desktop_daily_review_source.json'),JSON.stringify({triaged:admitted}));
  await fs.writeFile(path.join(pipeline,'zotero_writeback_summary.json'),JSON.stringify({writeback_items:admitted}));
  await fs.writeFile(path.join(pipeline,'triaged_items.json'),JSON.stringify(admitted));
  await fs.writeFile(path.join(pipeline,'run_report.json'),JSON.stringify({run_id:'rss-display',steps:{med_weekly_synthesis:{completed:true}}}));
  await fs.writeFile(path.join(runDir,'run_group.json'),JSON.stringify({schemaVersion:1,runId:'rss-display',startedAt:'2026-11-17T00:00:00Z',status:'completed',pipelineMode:'desktop',artifacts:[{kind:'weekly_export'},{kind:'pipeline',rootKey:'research',path:'pipeline/rss-display'}]}));
  query=new ReviewQueryService({root,context:{...context,localRepository:null},config,feedback:{current:async()=>[]},rules:{list:async()=>[]}});
  await check('Journal A Updated','Journal B');
  assert.equal(await fs.readFile(local.papersPath,'utf8'),original); // Read-only projection, no historical rewrite.
});


test('RSS Feed names render through saved history and weekly API without becoming journal metadata', async t => {
  await fs.mkdir('tests/runs',{recursive:true});
  const root=await fs.mkdtemp(path.resolve('tests/runs/rss-feed-display-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  const template=JSON.parse(await fs.readFile('config/paperecho.config.example.json','utf8'));
  const sources=[
    {name:'期刊A',url:'https://example.org/feed/a',publicationTitle:'',enabled:true},
    {name:'期刊B',url:'https://example.org/feed/b',enabled:true},
    {name:'Environmental Pollution',url:'https://rss.sciencedirect.com/publication/science/02697491',enabled:true},
  ];
  template.schemaVersion=6;template.rss={sources};
  await fs.writeFile(path.join(root,'config/paperecho.config.json'),JSON.stringify(template));
  const base={source_platform:'rss',source_channel:'rss',rule_grade:'B',llm_review_grade:'B',final_grade:'B',semantic_stage_status:'completed'};
  const records=[
    {...base,title:'New A',doi:'10.1234/feed-a',feed_url:sources[0].url},
    {...base,title:'New B',doi:'10.1234/feed-b',feed_url:sources[1].url},
    {...base,title:'Historical A',doi:'10.1234/feed-history',feed_url:sources[0].url,journal:'',rule_grade:'A'},
    {...base,title:'Intrinsic journal',doi:'10.1234/feed-intrinsic',feed_url:sources[0].url,publicationTitle:'真实期刊',journal:'真实期刊'},
    {...base,title:'Unknown Feed',doi:'10.1234/feed-unknown',feed_name:'期刊A'},
    {...base,title:'Other source',doi:'10.1234/feed-other',source_platform:'openalex',source_channel:'database',feed_url:sources[0].url,journal:'Other Journal'},
    {...base,title:'Legacy real-field sample',doi:'10.1234/feed-redacted',source:'RSS',feed_url:sources[2].url,feed_name:'Environmental Pollution',feed_title:'ScienceDirect Publication: Environmental Pollution',journal:'',semantic_grade:'B',needs_human_review:false},
  ];
  const local=await new LocalRepository(path.join(root,'local'),{sharedIndexPath:path.join(root,'empty-index.json')}).load();
  local.upsertPapers(records,{runId:'feed-display'});await local.save();
  const snapshot=await fs.readFile(local.papersPath,'utf8');
  const config=new ConfigService({root,env:{}}),reviewRoot=path.join(root,'review');
  const context={researchRoot:reviewRoot,reviewRoot,runRoot:local.runsDir,localRepository:local,env:{}};
  await fs.mkdir(path.join(local.runsDir,'feed-display'),{recursive:true});
  await fs.writeFile(path.join(local.runsDir,'feed-display/run_group.json'),JSON.stringify({schemaVersion:1,runId:'feed-display',startedAt:'2026-11-18T00:00:00Z',status:'completed',pipelineMode:'local',artifacts:[{kind:'weekly_export'}]}));
  const render=async (title,label,section='normal')=>{
    // Recreate the service: exercise disk reload rather than retaining an in-memory display cache.
    const query=new ReviewQueryService({root,context,config,feedback:{current:async()=>[]},rules:{list:async()=>[]}});
    const data=await query.weekly({limit:200}),item=data.items.find(paper=>paper.title===title);assert.ok(item,title);
    const app=ui();app.setApi(async url=>url==='/api/pending-summary'?query.pendingSummary():{...data,total:1,items:[item]});
    await app.paperReview(section === 'manual');
    const card=app.main.querySelector('article');assert.ok(card,title);
    const meta=card.querySelectorAll('.meta').find(node=>node.textContent.endsWith('RSS')||node.textContent.endsWith('OpenAlex'));
    assert.equal(meta?.textContent,label);return item;
  };
  let item=await render('New A','期刊A · RSS');assert.equal(item.journal,'');assert.equal(item.feedDisplayName,'期刊A');
  await render('New B','期刊B · RSS');await render('Historical A','期刊A · RSS','manual');
  item=await render('Intrinsic journal','真实期刊 · RSS');assert.equal(item.journal,'真实期刊');assert.equal(item.feedDisplayName,'');
  await render('Unknown Feed','RSS');item=await render('Other source','Other Journal · OpenAlex');assert.equal(item.feedDisplayName,'');
  await render('Legacy real-field sample','Environmental Pollution · RSS');
  await config.update('rss.sources',sources.map((source,i)=>i===0?{...source,name:'期刊A改名'}:source));
  await render('New A','期刊A改名 · RSS');await render('Historical A','期刊A改名 · RSS','manual');await render('New B','期刊B · RSS');
  await config.update('rss.sources',sources.map((source,i)=>i===0?{...source,publicationTitle:'明确期刊名称'}:source));
  await render('New A','明确期刊名称 · RSS');
  await config.update('rss.sources',sources.filter((_,i)=>i!==0)); // Removed configuration cannot supply a guessed alias.
  await render('New A','RSS');
  assert.equal(await fs.readFile(local.papersPath,'utf8'),snapshot);
  assert.ok((await config.readOwner('rss_sources.json')).sources.every(source=>!source.publicationTitle));
});
