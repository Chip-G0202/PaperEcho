import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import '../../tests/control_review_workspace.test.mjs';
const html = await fs.readFile(new URL('../tools/web/static/index.html', import.meta.url), 'utf8');
const css = await fs.readFile(new URL('../tools/web/static/styles.css', import.meta.url), 'utf8');
const app = await fs.readFile(new URL('../tools/web/static/app.js', import.meta.url), 'utf8');
const logo = await fs.readFile(new URL('../tools/web/static/paperecho-mark.svg', import.meta.url), 'utf8');
test('System Health uses explicit refresh, fixed state labels and accessible read-only results', () => {
  const system = app.slice(app.indexOf('async function system()'), app.indexOf('async function feedback()'));
  assert.match(system, /api\('\/api\/doctor'\)/); assert.match(system, /aria-live/);
  for (const state of ['PASS', 'WARN', 'FAIL', 'UNKNOWN']) assert.ok(system.includes(state));
  assert.doesNotMatch(system, /setInterval|setTimeout|localStorage|sessionStorage|innerHTML/);
});

test('Software update shows application metadata without starting diagnostic or release requests', async () => {
  const source = app.slice(app.indexOf('function applicationVersionLabel('), app.indexOf('async function feedback()'));
  for (const [build, label] of [
    [{ version: '2.6.0' }, 'v2.6.0'],
    [{ version: 'v3.0.0-rc.1+internal', development: true, commit: '529d77da', license: 'AGPL-3.0-or-later', sourceUrl: 'https://example.com/immutable' }, 'v3.0.0-rc.1'],
    [{ version: 'v2.6' }, 'v2.6.0'],
    [{ version: null }, '版本未标定'],
  ]) {
    const nodes = [];
    const el = (tag, text) => { const node = { tag, text, dataset: {}, append() {}, setAttribute() {} }; nodes.push(node); return node; };
    const scope = vm.createContext({ main: { append() {} }, systemView: 'update', tertiaryNav: () => ({}), el, button: text => el('button', text),
      api: async route => { assert.equal(route, '/api/version'); return build; } });
    await vm.runInContext(source + ';system()', scope);
    assert.ok(nodes.some(node => node.tag === 'dt' && node.text === '应用版本'));
    assert.ok(nodes.some(node => node.tag === 'dd' && node.text === label));
    assert.ok(nodes.every(node => !/529d77da|internal|构建渠道|开发构建|许可证|对应源码/.test(node.text || '')));
    assert.ok(nodes.some(node => node.tag === 'button' && node.text === '检查更新'));
  }
  assert.match(app, /PaperEcho 的 Web 路径使用个人文库/);
});

test('update panel keeps a short result, prevents duplicate clicks and offers official download or fallback', async () => {
  const source = app.slice(app.indexOf('function applicationVersionLabel('), app.indexOf('async function system()'));
  const el = (tag, textContent, className) => ({
    tag, textContent, className, children: [], append(...nodes) { this.children.push(...nodes); },
    replaceChildren() { this.children = []; }, setAttribute() {},
  });
  const latest = {
    version: 'v2.10.0+internal', publishedAt: '2026-10-01T12:00:00Z', notes: '# README <img src=x onerror=alert(1)>',
    downloadUrl: 'https://github.com/Chip-G0202/PaperEcho/releases/download/v2.10.0/PaperEcho-2.10.0-darwin-arm64-529d77da.dmg',
    pageUrl: 'https://github.com/Chip-G0202/PaperEcho/releases/tag/v2.10.0',
  };
  let requests = 0;
  let respond, reject;
  const scope = vm.createContext({ el, button: (text, click) => Object.assign(el('button', text), { click }),
    api: async (route, body) => {
      assert.equal(route, '/api/update-check'); assert.deepEqual(Object.keys(body), []);
      requests++;
      return new Promise((resolve, fail) => { respond = resolve; reject = fail; });
    },
  });
  const panel = vm.runInContext(source + ';updateCheckPanel()', scope);
  const [check, status, actions] = panel.children;
  assert.equal(requests, 0);
  assert.equal(status.textContent, '');
  const pending = check.click();
  assert.equal(status.textContent, '正在检查更新…');
  await check.click();
  assert.equal(requests, 1);
  respond({ status: 'available', checkedAt: latest.publishedAt, latest });
  await pending;
  assert.equal(status.textContent, '发现新版本 v2.10.0。');
  assert.equal(panel.children.length, 3);
  assert.equal(actions.children.length, 1);
  const download = actions.children[0];
  assert.equal(download.textContent, '下载更新');
  assert.equal(download.href, latest.downloadUrl);
  assert.equal(download.target, '_blank');
  assert.equal(download.rel, 'noopener noreferrer');
  assert.doesNotMatch(JSON.stringify(panel), /README|onerror|2026-10-01|最近检查|发布于|internal|529d77da(?=[^/]*。)/);

  for (const [report, expectedText] of [
    [{ status: 'available', latest: { ...latest, downloadUrl: null } }, '发现新版本 v2.10.0。'],
    [{ status: 'latest', latest }, '已是最新版本。'],
    [{ status: 'ahead', latest }, '暂无可用正式版本。'],
    [{ status: 'none' }, '暂无可用正式版本。'],
    [{ status: 'unknown', latest }, '检查失败，请重试。'],
    [{ status: 'timeout' }, '检查失败，请重试。'],
    [{ status: 'rate_limited' }, '检查失败，请重试。'],
    [{ status: 'unavailable' }, '检查失败，请重试。'],
  ]) {
    const attempt = check.click();
    assert.equal(actions.children.length, 0);
    respond({ checkedAt: latest.publishedAt, ...report });
    await attempt;
    assert.equal(status.textContent, expectedText);
    if (report.status === 'available') {
      assert.equal(actions.children.length, 1);
      assert.equal(actions.children[0].textContent, '查看下载页面');
      assert.equal(actions.children[0].href, latest.pageUrl);
    } else assert.equal(actions.children.length, 0);
  }
  const majorRelease = check.click();
  respond({ status: 'available', latest: { ...latest, version: '3.0.0', requiresMigrationReview: true } });
  await majorRelease;
  assert.equal(status.textContent, '发现新版本 v3.0.0。升级前请备份工作区，并确认旧数据可迁移。');
  assert.equal(actions.children.length, 1);
  const failedRequest = check.click();
  reject(new Error('internal network error'));
  await failedRequest;
  assert.equal(status.textContent, '检查失败，请重试。');
  const retry = check.click();
  respond({ status: 'latest', latest });
  await retry;
  assert.equal(status.textContent, '已是最新版本。');
});
test('support download selects a destination before POST and handles cancellation, permissions and size safely', async () => {
  const source = app.slice(app.indexOf('async function downloadSupportBundle()'), app.indexOf('async function system()'));
  const flow = []; let aborts = 0; let posts = 0; let blobReads = 0;
  const writable = { write: async value => { assert.equal(value.size, 3); flow.push('write'); }, close: async () => flow.push('close'), abort: async () => { aborts++; } };
  const window = { showSaveFilePicker: async () => { flow.push('choose'); return { createWritable: async () => { flow.push('open'); return writable; } }; } };
  let response = { ok: true, headers: new Map([['content-type', 'application/zip'], ['content-length', '3']]), blob: async () => { blobReads++; return new Blob(['zip']); } };
  const scope = vm.createContext({ window, navigator: { userAgent: 'test-browser' }, csrf: 'dummy-csrf', embeddedHeaders: { 'X-PaperEcho-Embed-Session':'fixture-session' }, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => { posts++; flow.push('post'); assert.equal(url, '/api/support-bundle'); assert.equal(options.method, 'POST'); assert.equal(options.headers['X-CSRF-Token'], 'dummy-csrf'); assert.equal(options.headers['X-PaperEcho-Embed-Session'], 'fixture-session'); assert.equal(options.body, '{}'); return response; } });
  const download = vm.runInContext(source + ';downloadSupportBundle', scope);
  assert.equal(await download(), '诊断包已保存。'); assert.deepEqual(flow, ['choose', 'post', 'open', 'write', 'close']);
  window.showSaveFilePicker = async () => { throw Object.assign(new Error('dummy-cancel'), { name: 'AbortError' }); };
  await assert.rejects(download(), /dummy-cancel/); assert.equal(posts, 1);
  window.showSaveFilePicker = async () => ({ createWritable: async () => { throw new Error('EACCES'); } });
  await assert.rejects(download(), /EACCES/);
  window.showSaveFilePicker = async () => ({ createWritable: async () => ({ ...writable, write: async () => { throw new Error('EACCES'); } }) });
  await assert.rejects(download(), /EACCES/); assert.equal(aborts, 1);
  const before = blobReads; response = { ...response, headers: new Map([['content-type', 'application/zip'], ['content-length', '65537']]) };
  await assert.rejects(download(), /SUPPORT_EXPORT_FAILED/); assert.equal(blobReads, before);
  const system = app.slice(app.indexOf('async function system()'), app.indexOf('async function feedback()'));
  assert.match(system, /导出诊断包/); assert.match(system, /不自动上传/); assert.match(system, /supportExportBusy/); assert.match(system, /原健康检查结果保持不变/);
});

test('UI shell keeps five real routes, skip target, live status and collapsible navigation', () => {
  const routes = [...html.matchAll(/data-page="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(routes, ['home', 'weekly', 'feedback', 'settings', 'system']);
  assert.match(html, /<div class="workspace">\s*<a class="skip-link" href="#content"/);
  assert.match(html, /<main[^>]*id="content"[^>]*tabindex="-1"/);
  assert.match(html, /id="menu-toggle"[^>]*aria-controls="sidebar"[^>]*aria-expanded="false"/);
  assert.match(html, /id="notice"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.doesNotThrow(() => new vm.Script(app));
});
test('sidebar owns L1 and L2 navigation while workspace owns L3 tabs', () => {
  assert.match(html, /class="primary-nav"/); assert.match(html, /class="secondary-nav" aria-label="反馈导航"/); assert.match(html, /class="secondary-nav" aria-label="设置导航"/);
  for (const route of ['feedback/rating/normal', 'feedback/research', 'feedback/rules', 'settings/general/databases', 'settings/models/ai', 'settings/runtime/path', 'settings/automation/radar', 'settings/connections/notifications']) assert.match(html, new RegExp(`data-nav-route="${route}"`));
  assert.match(app, /function tertiaryNav/); assert.doesNotMatch(app, /筛选文献评级/); assert.match(app, /function parseRoute/);
  assert.match(app, /\['databases', '文献数据库'/); assert.match(app, /\['rss', 'RSS 订阅'/); assert.match(app, /\['period', '检索周期'/);
  assert.match(app, /source-enablement.*|启用检索来源/);
  assert.doesNotMatch(app, /className = 'settings-nav'/);
});

test('sidebar footer offers one accessible GitHub repository link without API or tracking', () => {
  assert.match(html, /<div class="sidebar-footer">[\s\S]*<div class="sidebar-star">[\s\S]*仅本机访问[\s\S]*id="app-version">PaperEcho<\/span>/);
  assert.doesNotMatch(html, /PaperEcho v2\.4/); assert.doesNotMatch(app, /PaperEcho v2\.4/);
  assert.match(app, /el\('dd', applicationVersionLabel\(build\)\)/);
  assert.match(html, /<a href="https:\/\/github\.com\/Chip-G0202\/PaperEcho" target="_blank" rel="noopener noreferrer" aria-label="在 GitHub 打开 PaperEcho 仓库">/);
  assert.match(html, /<svg[^>]*aria-hidden="true"[^>]*><path fill="currentColor"/);
  assert.match(html, /<span>GitHub 仓库<\/span>/);
  assert.equal((html.match(/href="https:\/\/github\.com\/Chip-G0202\/PaperEcho"/g) || []).length, 1);
  assert.doesNotMatch(app + html, /api\.github\.com|\/api\/github|github\.com\/Chip-G0202\/PaperEcho\/(?:stargazers|issues|releases)/);

  assert.match(css, /\.sidebar-star a:hover/); assert.match(css, /\.sidebar-star a:active/); assert.match(css, /:focus-visible\{outline:3px solid var\(--focus\)/);
  assert.match(css, /@media\(max-width:760px\)[^\n]*\.sidebar-footer\{padding-top:12px\}/);
});

test('Overview keeps schedule facts while Automation uses one three-row settings card', () => {
  assert.match(app, /automation: \[\['radar', '自动化', \['Radar', 'Weekly', 'Integrity'\]\]\]/);
  assert.match(app, /automation-settings/); assert.match(app, /\['radar.enabled', '每日雷达'/);
  assert.match(app, /\['weekly.interval', '研究简报'/); assert.match(app, /\['integrity.enabled', '撤稿检测'/);
  assert.match(app, /input.step = '1'/); assert.match(app, /Number.isInteger\(value\)/);
  assert.match(app, /api\('\/api\/schedule-status'\)/); assert.match(app, /function taskCard\(plan\)/);
  assert.match(app, /下次研究简报/); assert.match(app, /每日雷达 未启用/);
  assert.match(app, /section === 'automation' && task === 'plan'/);
  assert.match(app, /if \(state.settingsGroup === 'automation'\) \{ state.settingsView = 'radar'; return state; \}/);
});
test('header and favicon reference the same canonical SVG mark', () => {
  assert.match(html, /rel="icon" href="\/paperecho-mark\.svg\?v=2\.4" type="image\/svg\+xml"/);
  assert.match(html, /<img class="brand-mark" src="\/paperecho-mark\.svg\?v=2\.4" width="44" height="44" alt="">/);
  assert.doesNotMatch(html, /id="header-mark-gradient"|<svg class="brand-mark"/);
  assert.match(logo, /linearGradient/); assert.match(logo, /#bdebd7/); assert.match(logo, /#17684f/);
  assert.match(logo, /x="4" y="26" width="8" height="12"/); assert.match(logo, /x="52" y="26" width="8" height="12"/);
  assert.match(logo, /x="16" y="18" width="8" height="28"/); assert.match(logo, /x="40" y="18" width="8" height="28"/);
  assert.doesNotMatch(html, /Replaceable vector placeholder/);
});
test('delivery UI excludes demo data and keeps simplified Settings copy', () => {
  assert.doesNotMatch(app, /demoMode|demoPapers|demoRuleSuggestions|radar-demo|weekly-demo|体验示例|示例模式|演示内容/);
  assert.doesNotMatch(css, /demo-banner|experience-grid|runtime-example|weekly-flow|radar-signal/);
  assert.match(app, /'sources\.domain'/); assert.match(app, /\['pubmed\.days', 'openalex\.days'\]/);
  assert.match(app, /保存本组/); assert.doesNotMatch(html, /本地研究工作空间 · XLSX \/ DOCX 继续兼容 · 反馈不会直接生成永久排除规则/);
});
test('compact UI hierarchy removes D and redundant review details', () => {
  assert.match(app, /function pageIntro/); assert.match(app, /view: 'summary'/);
  assert.match(app, /'review\.batch'/); assert.doesNotMatch(app, /人工复核批量大小|进入等级复审或人工复核阶段的候选条目上限/);
  assert.match(app, /keyboardHelp\('快捷键', shortcuts/); assert.match(app, /主键盘或小键盘数字键/); assert.match(app, /Numpad\[1-4\]/); assert.match(app, /el\('kbd', key\)/); assert.doesNotMatch(app, /补充原因（可选）|等级复审依据：/);
  assert.doesNotMatch(css, /\.badge\.grade-D/); assert.match(css, /\.source-options label\{min-height:48px/);
  assert.match(css, /\.settings-subgroup\+\.settings-subgroup\{border-top:1px/); assert.match(css, /\.group-save\{justify-content:flex-start/);
});
test('normal and manual review share one direct rating contract', () => {
  assert.match(app, /grade-step-\$\{tone\}/); assert.match(css, /\.grade-step-final\{/);
  assert.match(app, /manualGrades = \['A', 'B', 'C', 'D'\]/);
  assert.match(app, /expectedRevision: request.expectedRevision/); assert.match(app, /manualGrade: value/);
  assert.match(app, /人工评级/); assert.match(app, /item\.manualGrade/);
});
test('desktop workspace and shared content columns stay left aligned', () => {
  assert.match(css, /\.content-wrap\{max-width:none;margin:0;/);
  assert.match(css, /main\{width:100%;max-width:1520px;[^}]*margin:0 auto 0 0/);
  assert.match(css, /--sidebar-width:clamp\(224px,19vw,272px\)/);
  assert.match(css, /\.workspace\{margin-left:var\(--sidebar-width\)/);
  assert.match(css, /\.review-workspace\{width:100%;max-width:none/);
  assert.match(css, /\.research-form\{width:100%;max-width:none/);
  assert.match(app, /document-list page-content document-column/);
  assert.match(app, /review-workspace page-content document-column/);
  assert.match(app, /research-form page-content document-column/);
});
test('Settings exposes product controls while hiding internal LLM request batching', () => {
  assert.match(app, /'review\.batch'/);
  assert.match(app, /group-save section-actions/);
  assert.doesNotMatch(app, /`共 \$\{saves\.length\} 项`/);
  assert.match(app, /\[\.\.\.input\.querySelectorAll\('input'\)\]\.filter/);
  assert.match(css, /\.source-options label:has\(input:checked\)/);
  assert.match(css, /\.source-options label:has\(input:focus-visible\)/);
  assert.match(app, /alignedSettingField/); assert.doesNotMatch(app, /featureCollapsed|高级检索设置/); assert.match(app, /field\.row\.hidden = trigger\.read/); assert.match(app, /input\.placeholder = settingPlaceholder/);
  assert.match(app, /async function appendAiService/); assert.match(app, /id: 'ai\.enabled', value: true/); assert.match(app, /preference\.enabled/); assert.doesNotMatch(app, /\['rating', '评级设置'/);
  assert.match(app, /translation\.enabled/); assert.match(app, /const updates = values\.map/); assert.match(app, /保存启用设置/); assert.doesNotMatch(app, /查看完整设置示例|renderAdvancedSettingsDemo|advanced-demo/);
  assert.doesNotMatch(app, /input\.disabled = true; row\.append\(label\(setting\.description, input\)/);
  assert.match(app, /Zotero Web 配置/); assert.match(app, /个人文库/); assert.doesNotMatch(app, /群组文库|Group ID/); assert.match(app, /Zotero 数字 User ID/); assert.match(app, /API v3/); assert.match(app, /写入权限/); assert.match(app, /button\('修改'/); assert.match(app, /button\('保存'/); assert.match(app, /清除/);
  assert.doesNotMatch(app, /runtimePathFields[\s\S]{0,400}web\.apiBase/); assert.match(app, /PaperEcho 本地工作区/);
  assert.match(app, /基础配置：不完整/); assert.match(app, /连接状态：运行前检测尚未执行/); assert.doesNotMatch(app, /Web 连接将在运行时验证/);
});
test('UI renders untrusted content through text nodes and keeps credentials write-only', () => {
  assert.doesNotMatch(app, /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write\(/);
  assert.match(app, /node\.textContent = text/);
  assert.match(app, /input\.type = 'password'/);
  assert.match(app, /persisted = true; input\.value = ''/);
  assert.doesNotMatch(app, /input\.value\s*=\s*item\.(?:value|secret|password)/);
  assert.match(app, /连接测试尚未开放/);
});
test('UI feedback and responsive contracts retain fail-closed messaging and accessible state', () => {
  assert.match(app, /aria-label', '逐篇文献导航'/);
  assert.match(app, /此前的接受意向未应用/);
  assert.match(app, /接受成功后立即写入正式规则/);
  assert.match(app, /humanApproval: true/);
  assert.match(app, /aria-describedby/); assert.match(app, /aria-invalid/);
  assert.match(css, /--focus:/); assert.match(css, /:focus-visible/);
  assert.match(css, /\[hidden\]\{display:none!important\}/);
  assert.match(css, /@media\(max-width:760px\)[^\n]*#navigation-backdrop:not\(\[hidden\]\)\{display:block;position:fixed/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(app, /aria-modal', 'true'/); assert.match(app, /event\.key === 'Escape'/); assert.match(css, /\.completion-backdrop/);
});
test('rule review and typography support the desktop hierarchy without demo branches', () => {
  assert.match(app, /async function suggestions/); assert.match(app, /api\('\/api\/decision'/); assert.doesNotMatch(app, /data\.demo|demoRuleSuggestions|示例决策/);
  assert.match(css, /font-size:16px; line-height:1\.65/); assert.match(css, /h2\{font-size:clamp\(29px,2vw,32px\)/); assert.match(css, /\.primary-nav>button[^}]*font-size:18px/);
  assert.match(css, /\.secondary-nav button[^}]*font-size:16px/); assert.match(css, /\.tertiary-nav button[^}]*font-size:16px/); assert.match(css, /\.keyboard-help kbd/);
  assert.match(css, /\.review-navigation\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/); assert.match(css, /\.review-navigation button[^}]*min-height:54px/);
});
