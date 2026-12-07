'use strict';
const main = document.querySelector('#content');
const notice = document.querySelector('#notice');
let csrf = '';
const embeddedSession = document.querySelector('meta[name="paperecho-embed-session"]')?.content;
const embeddedHeaders = embeddedSession ? { 'X-PaperEcho-Embed-Session': embeddedSession } : {};
let supportExportBusy = false;
let page = 'home';
let feedbackView = 'rating';
let researchDraft = '';
let researchRequestId = crypto.randomUUID();
let settingsGroup = 'common';
let settingsView = 'sources';
let systemView = 'health';
let activeReview = null;
let currentRender = null;
let navigationRevision = 0;
let disposeManualRunView = () => {};
let manualRunExpanded = false;
let selectedNotificationChannel = null;
let dismissCompletionModal = null;
let setupState = null;
let setupStep = 0;
const setupDraft = new Map(); // Non-secret unsaved fields only; no browser persistence.
const notificationChannelIds = ['email', 'qq', 'wechat', 'feishu', 'wecom'];
const decisionReceipts = new Map();
const pageNames = { home: '概览 · Overview', weekly: '文献 · Literature', feedback: '反馈 · Feedback', settings: '设置 · Settings', system: '系统 · System', setup: '首次配置 · Setup' };
const errorMessages = { SHARED_MODEL_PROVIDER_MISMATCH: '请检查 AI 服务地址；API Key 未保存。', SETTING_VALUE_INVALID: '请检查字段格式或允许范围，原设置未改变。', SEARCH_KEYWORD_OWNER_REQUIRED: '请使用检索词分组修改检索式。', CREDENTIAL_VALUE_INVALID: '请输入有效单行凭据（最多 4096 字符）；请勿同时包含两种引号。', CREDENTIAL_EXTERNALLY_MANAGED: '该凭据由外部环境管理，请在原入口修改。', CREDENTIAL_WRITE_FAILED: '凭据未保存，请检查本地配置权限后重试。', CREDENTIAL_ENV_FORMAT_UNSUPPORTED: '凭据文件格式无法安全编辑，原文件未改变。', WEEKLY_CHANGED_RELOAD: '当前文献已更新，请刷新页面后重试。' };
// Keep the existing API/canonical values; the stored learning action is unchanged.
Object.assign(errorMessages, { WORKBENCH_RESOURCE_CHANGED: '工作台已切换版本，请刷新页面后重试。', SETTING_REVISION_CONFLICT: '配置已由其他入口更新。请刷新页面，核对最新设置后再保存。', SETTING_REVISION_REQUIRED: '请刷新配置页面后再保存。', SESSION_REQUIRED: '会话已失效，请刷新页面后重试。', CSRF_REQUIRED: '安全校验未通过，请刷新页面后重试。', ORIGIN_REJECTED: '请求来源未通过安全校验。', CREDENTIAL_ACL_UNSAFE: '文件权限无法安全确认，凭据未保存，请在原配置入口检查权限。', CREDENTIAL_CONCURRENT_CHANGE: '凭据文件已被其他操作更改，请重新读取后重试。', CREDENTIAL_RECOVERY_REQUIRED: '凭据恢复未完成，请通过原配置入口检查后再继续。', CREDENTIAL_KEY_NOT_ALLOWED: '此凭据字段不允许修改。' });
Object.assign(errorMessages, {
  CREDENTIAL_ACL_RUNTIME_UNAVAILABLE: '安全校验运行时不可用，未保存。请完整解压官方程序包后重试；无需修改目录权限。',
  CREDENTIAL_ACL_CHECK_FAILED: '安全校验未能完成，未保存。请关闭并重启程序后重试；不要放宽目录权限。',
});
const manualGrades = ['A', 'B', 'C', 'D'];
const statusLabels = { pending: '待确认', candidate: '候选', accepted: '已接受', revised: '已修改接受', rejected: '已拒绝', superseded: '已被替代', expired: '已过期' };
const riskLabels = { low: '低', medium: '中', high: '高' };
const settingGroups = [
  ['common', '常用设置', ['General', 'Sources', 'Search', 'RSS']],
  ['review', 'AI 功能配置', ['Models', 'Ranking / Review']],
  ['runtime', '运行路径', ['Runtime']],
  ['automation', '自动化', ['Radar', 'Weekly', 'Integrity']],
  ['connections', '通知与推送', ['Zotero', 'Notifications', 'Credentials']],
];
const settingViews = {
  common: [['databases', '文献数据库', ['Sources', 'Source APIs', 'Crossref API', 'Europe PMC API', 'arXiv API', 'Semantic Scholar API']], ['rss', 'RSS 订阅', ['Sources', 'RSS']], ['period', '检索周期', ['General', 'Search']]],
  review: [['ai', 'AI 功能配置', ['Models', 'Ranking / Review']]],
  runtime: [['path', '运行路径', ['Runtime']]],
  automation: [['radar', '自动化', ['Radar', 'Weekly', 'Integrity']]],
  connections: [['notifications', '通知偏好', ['Notifications']], ['credentials', '凭据', ['Credentials']]],
};
function el(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function controlButton(text) { const node = el('button', text); node.type = 'button'; return node; }
function button(text, action) { const node = controlButton(text); node.addEventListener('click', async () => {
  node.disabled = true; node.setAttribute('aria-busy', 'true'); notice.dataset.kind = 'success';
  const scope = node.closest('.setting, article, .research-form, .settings-subgroup, .settings-section');
  const feedback = node.formFeedback;
  if (feedback) notice.textContent = '';
  const previousNotice = notice.textContent;
  const previousErrors = new Set([...(scope?.querySelectorAll('.field-error') || [])].map(entry => entry.id));
  scope?.querySelectorAll('.field-error,.save-state').forEach(entry => entry.remove());
  scope?.querySelectorAll('[aria-invalid]').forEach(entry => {
    entry.removeAttribute('aria-invalid');
    const descriptions = (entry.getAttribute('aria-describedby') || '').split(' ').filter(id => id && !previousErrors.has(id));
    if (descriptions.length) entry.setAttribute('aria-describedby', descriptions.join(' '));
    else entry.removeAttribute('aria-describedby');
  });
  try {
    await action();
    if (scope?.isConnected && notice.textContent && notice.textContent !== previousNotice) {
      const state = el('p', notice.textContent, 'save-state meta');
      state.setAttribute('role', 'status');
      (feedback || scope).append(state);
      if (feedback) notice.textContent = '';
    }
  } catch (error) {
    const fields = [...(scope?.querySelectorAll('input,select,textarea') || [])];
    const field = fields.includes(error.field) ? error.field : null;
    notice.dataset.kind = 'error';
    notice.textContent = field || feedback ? '' : error.message;
    if (scope) {
      const message = el('p', error.message, 'field-error');
      message.id = `error-${crypto.randomUUID()}`;
      message.setAttribute('role', 'alert');
      message.tabIndex = -1;
      const fieldRow = field?.closest('.credential-field, .setting, .automation-controls');
      (fieldRow?.querySelector('.field-feedback') || fieldRow || feedback || scope).append(message);
      if (field) {
        field.setAttribute('aria-invalid', 'true');
        field.setAttribute('aria-describedby', [field.getAttribute('aria-describedby'), message.id].filter(Boolean).join(' '));
      }
      if (field) field.focus();
      else if (feedback) message.focus();
    }
  } finally { node.disabled = false; node.removeAttribute('aria-busy'); }
  node.syncDisabled?.();
}); return node; }
function select(values, selected) { const node = el('select'); for (const [value, label] of values) { const option = el('option', label); option.value = value; node.append(option); } node.value = selected || ''; return node; }
function settingsEditorLayout(container, name) {
  const layout = el('div', undefined, 'settings-editor-layout');
  const picker = el('nav', undefined, 'settings-editor-picker');
  picker.setAttribute('aria-label', name);
  const compactPicker = el('select');
  const compactField = label(name, compactPicker);
  compactField.className = 'settings-compact-picker';
  compactPicker.addEventListener('change', () => picker.querySelector(`[aria-controls="${compactPicker.value}"]`)?.click());
  const panels = el('div', undefined, 'settings-editor-panels');
  layout.append(picker, compactField, panels);
  container.append(layout);
  return { picker, compactPicker, panels };
}
function settingsEditorChoice(picker, compactPicker, panel, name, selectPanel) {
  const selector = controlButton();
  selector.addEventListener('click', selectPanel);
  selector.setAttribute('aria-controls', panel.id);
  const status = el('small', '', 'settings-editor-status');
  const dirty = el('small', '有未保存修改', 'settings-editor-dirty');
  selector.append(el('span', name), status, dirty);
  picker.append(selector);
  const option = el('option', name);
  option.value = panel.id;
  compactPicker.append(option);
  const syncCompact = () => {
    if (!panel.hidden) compactPicker.value = option.value;
    option.textContent = [name, status.textContent, dirty.hidden ? '' : dirty.textContent].filter(Boolean).join(' · ');
  };
  return { selector, status, dirty, syncCompact };
}
function settingsActionRow() {
  const root = el('footer', undefined, 'settings-action-row');
  const buttons = el('div', undefined, 'actions settings-action-buttons');
  const feedback = el('div', undefined, 'settings-action-feedback');
  root.append(buttons, feedback);
  return { root, buttons, feedback, clearReceipt: () => feedback.querySelector('.save-state')?.remove() };
}
function label(text, input) { const node = el('label', text); input.id ||= `field-${crypto.randomUUID()}`; input.setAttribute('aria-label', text); node.htmlFor = input.id; node.append(input); return node; }
function fieldNote(container, input, text) {
  const note = el('small', text, 'field-note');
  note.id = `hint-${crypto.randomUUID()}`;
  container.append(note);
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), note.id].filter(Boolean).join(' '));
  return note;
}
function pageIntro(title, text) { const intro = el('header', undefined, 'page-intro page-header'); intro.append(el('h2', title)); if (text) intro.append(el('p', text, 'lead')); return intro; }
function tertiaryNav(label, entries, current, routePrefix) {
  const nav = el('nav', undefined, 'tertiary-nav page-toolbar'); nav.setAttribute('aria-label', label);
  for (const [key, text] of entries) { const item = button(text, () => navigate(`${routePrefix}/${key}`)); item.setAttribute('aria-current', current === key ? 'page' : 'false'); nav.append(item); }
  return nav;
}
function contextCard(title, rows) {
  const card = el('aside', undefined, 'context-card'); card.append(el('h3', title));
  for (const row of rows.filter(Boolean)) card.append(el('p', row));
  return card;
}
const flowName = (flow) => flow === 'weekly' ? '研究简报' : flow === 'radar' ? '每日雷达' : '待确认';
const reportDay = (value) => value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' }).format(new Date(value)) : '待确认';
function taskIssue(plan) {
  if (plan.status === 'unsupported') return ['本地运行路径不支持定时任务', '请切换至 Zotero Desktop 或 Zotero Web。', 'settings/runtime/path', '前往运行路径'];
  if (plan.status === 'invalid') {
    const cause = plan.reason === 'SCHEDULE_WEEKLY_MODE_INVALID' ? '研究简报运行配置不兼容'
      : plan.reason === 'SCHEDULE_INTERVAL_UNSUPPORTED' ? '研究简报周期配置不受支持'
        : plan.reason === 'SCHEDULE_STATE_UNREADABLE' ? '计划记录暂无法读取'
          : plan.reason?.startsWith('SCHEDULE_DAY_DECISION_') ? '当日计划记录异常' : '计划记录格式或内容不一致';
    const route = plan.reason === 'SCHEDULE_WEEKLY_MODE_INVALID' ? 'settings/automation/weekly' : 'system';
    return ['计划状态异常', `${cause}；已暂停自动选择流程。`, route, route === 'system' ? '查看运行状态' : '前往研究简报设置'];
  }
  if (plan.currentRun?.state === 'unconfirmed') return ['上次运行结果尚未确认', '已暂停开启新的写入流程。', 'system', '查看运行状态'];
  if (plan.currentRun?.flow === 'weekly' && plan.currentRun.business === 'completed' && plan.notification === 'pending') return ['研究简报已完成，通知待恢复', '研究简报主体已成功；通知按现有收据恢复。', 'system', '查看运行状态'];
  if (plan.currentRun?.state === 'recovery_required') {
    if (plan.currentRun.flow === 'weekly' && plan.currentRun.business === 'not_completed') return ['研究简报未完成，等待恢复', '周期尚未推进；下次仍将优先处理研究简报。', 'system', '查看运行状态'];
    return ['需要恢复上次运行', '上次任务仍待处理。', 'system', '查看运行状态'];
  }
  if (plan.status === 'radar_disabled') return ['每日雷达 未启用', '今日任务无法运行，也不会改为研究简报。', 'settings/automation/radar', '前往自动化设置'];
  return null;
}
function taskCard(plan) {
  const issue = plan ? taskIssue(plan) : null;
  const card = el('section', undefined, `card daily-plan${issue ? ' daily-plan-warning' : ''}`);
  const copy = el('div', undefined, 'plan-copy');
  copy.append(el('h3', '今日任务')); card.append(copy);
  if (!plan) {
    copy.append(el('p', '暂时无法确认今日计划', 'plan-headline'), button('重试读取状态', render));
    return card;
  }
  if (issue) {
    const action = button(issue[3], () => navigate(issue[2]));
    if (plan.status === 'unsupported' || plan.currentRun?.state === 'unconfirmed') action.className = 'primary';
    copy.append(el('p', issue[0], 'plan-headline'), el('p', issue[1], 'meta'), action);
    return card;
  }
  if (!plan.weekly.lastSuccessfulPlannedSlot && !plan.currentRun) copy.append(el('p', '尚未建立研究简报周期', 'plan-headline'), el('p', '首次计划任务将生成研究简报。', 'meta'));
  else copy.append(el('p', flowName(plan.today.selectedFlow), 'plan-headline'));
  const facts = el('div', undefined, 'plan-facts');
  facts.append(el('span', `今天 ${plan.scheduledTime} · 北京时间`));
  if (plan.weekly.nextDuePlannedSlot) facts.append(el('span', `${!plan.weekly.lastSuccessfulPlannedSlot ? '首次研究简报' : '下次研究简报'}：${plan.weekly.nextDuePlannedSlot === plan.today.plannedSlot ? `今天 ${plan.scheduledTime}` : reportDay(plan.weekly.nextDuePlannedSlot)}`));
  copy.append(facts);
  if (plan.status === 'before_slot') copy.append(el('p', '尚未到时间', 'plan-state'));
  else if (plan.currentRun?.state === 'completed') copy.append(el('p', '已完成', 'plan-state'));
  else if (plan.currentRun?.state === 'running') copy.append(el('p', '运行中', 'plan-state'));
  return card;
}
function keyboardHelp(title, rows, note = '在输入框中输入文字时，快捷键会自动暂停。') {
  const card = el('details', undefined, 'keyboard-help review-shortcuts');
  card.append(el('summary', title));
  card.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !card.open) return;
    card.open = false;
    card.querySelector('summary').focus();
    event.stopPropagation();
  });
  const list = el('dl');
  for (const [key, description] of rows) { const item = el('div'); const term = el('dt'); term.append(el('kbd', key)); item.append(term, el('dd', description)); list.append(item); }
  card.append(list, el('p', note, 'keyboard-note'));
  return card;
}
function confirmWorkbench(message) {
  if (!embeddedSession) return Promise.resolve(confirm(message));
  return new Promise(resolve => {
    const previous = document.activeElement;
    const dialog = el('dialog', undefined, 'completion-dialog');
    const text = el('p', message);
    text.id = 'workbench-confirmation';
    dialog.setAttribute('aria-labelledby', text.id);
    const actions = el('div', undefined, 'completion-actions');
    const cancel = button('取消', () => dialog.close());
    const accept = button('确认', () => dialog.close('confirm'));
    accept.classList.add('primary');
    actions.append(cancel, accept);
    dialog.append(text, actions);
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previous?.isConnected) previous.focus();
      resolve(dialog.returnValue === 'confirm');
    }, { once:true });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}
async function api(url, value, { announce = true, settings } = {}) {
  const headers = typeof paperechoAssetBuild === 'string' ? { 'X-PaperEcho-Resource-Build': paperechoAssetBuild } : {};
  if (url === '/api/settings' && settings?.revision) headers['If-Match'] = JSON.stringify(settings.revision);
  if (url === '/api/settings' && value && (value.updates || [value]).some(update => settings?.find(row => row.id === update.id)?.requiresConfirmation)) {
    if (!await confirmWorkbench('保存这些设置会改变后续任务的运行方式或目标。确认保存？')) throw new Error('已取消保存。');
    value = { ...value, confirmed:true };
  }
  Object.assign(headers,embeddedHeaders);
  const response = await fetch(url, value === undefined ? { headers } : { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(value) }).catch(() => { throw new Error('无法连接本地服务，请检查服务是否仍在运行。'); });
  const result = await response.json().catch(() => { throw new Error('服务响应暂不可用，请刷新页面后重试。'); });
  if (!response.ok) {
    const message = result.error === 'CORE_WORKSPACE_BUSY' ? '工作区正在运行任务或维护，请完成后再保存。' : errorMessages[result.error];
    const error = new Error(message || '操作未完成。请检查输入或刷新页面后重试；安全限制仍然有效。');
    if (response.status === 409 && result.error === 'RATING_REVISION_CONFLICT') error.rating = result.rating;
    throw error;
  }
  if (url === '/api/settings' && value === undefined && Array.isArray(result)) {
    result.revision = /^"([a-f0-9]{64})"$/.exec(response.headers?.get?.('etag') || '')?.[1];
  }
  if (url === '/api/settings' && settings && result.revision) settings.revision = result.revision;
  if (value !== undefined && ['/api/settings', '/api/credentials'].includes(url)) {
    if (announce) notice.textContent = '配置保存成功，诊断重新检查中…';
    await refreshConfigurationDiagnostics();
    if (announce) notice.textContent = diagnosticState === 'current' ? '配置保存成功，相关诊断已更新。' : '配置保存成功；诊断结果未知，保留上次问题。';
  }
  return result;
}
let diagnosticCache = null;
let diagnosticFull = false;
let diagnosticState = 'unknown';
let configurationRequest = null;
async function refreshConfigurationDiagnostics() {
  if (configurationRequest) { await configurationRequest; return refreshConfigurationDiagnostics(); }
  diagnosticState = 'checking';
  configurationRequest = api('/api/doctor/configuration').then(report => {
    if (!Array.isArray(report.configurationIssues)) throw new Error('UNKNOWN');
    diagnosticCache = { ...(diagnosticCache || { checks: [] }), configurationIssues: report.configurationIssues };
    diagnosticState = 'current';
  }).catch(() => { diagnosticState = 'unknown'; }).finally(() => { configurationRequest = null; });
  await configurationRequest;
}
const settingDestinations = {
  'ai.key': ['settings/models/ai', '[data-credential="PAPERECHO_MODEL_API_KEY"]'],
  'ai.endpoint': ['settings/models/ai', '[data-ai-field="endpoint"]'],
  'ai.model': ['settings/models/ai', '[data-ai-field="model"]'],
};
let pendingSettingTarget = null;
function goToSetting(target) { if (!settingDestinations[target]) return; pendingSettingTarget = target; navigate(settingDestinations[target][0]); }
function focusSettingTarget() {
  const destination = settingDestinations[pendingSettingTarget]; pendingSettingTarget = null;
  const node = destination && main.querySelector(destination[1]); if (!node) return;
  for (const details of node.querySelectorAll('details')) details.open = true;
  const details = node.closest('details'); if (details) details.open = true;
  const edit = node.querySelector('.credential-actions button'); if (edit && !edit.hidden) edit.click();
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  node.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }); node.classList.add('setting-highlight');
  node.tabIndex = -1; node.focus({ preventScroll: true });
  const field = node.querySelector('input:not([disabled]):not([readonly]),select'); if (field) field.focus({ preventScroll: true });
  setTimeout(() => node.classList.remove('setting-highlight'), 2500);
}
async function appendAiService(container, data, refreshModel, credentials) {
  const value = id => data.find(row => row.id === id)?.value;
  const section = el('section', undefined, 'settings-section section ai-service'); container.append(section);
  section.append(el('h3', 'AI 服务配置'));
  const grid = el('div', undefined, 'ai-grid');
  grid.setAttribute('role', 'group'); grid.setAttribute('aria-label', '服务与模型');
  section.append(grid);
  const providers = [['compatible', 'OpenAI 兼容服务'], ['openai', 'OpenAI'], ['anthropic', 'Anthropic']];
  const defaults = { compatible: '', openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1' };
  let saved = { provider: value('ai.provider') || 'compatible', endpoint: value('ai.endpoint') || '', model: value('ai.model') || '' };
  let selected = saved.provider, saving = false, credentialBusy = false;
  const drafts = new Map();
  const provider = select(providers, selected);
  const endpoint = el('input'); endpoint.type = 'url'; endpoint.required = true; endpoint.value = value('ai.endpoint') || '';
  const model = el('input'); model.required = true; model.value = value('ai.model') || '';
  for (const [key, title, input] of [['provider', '服务提供商', provider], ['model', '模型', model], ['endpoint', 'API 地址', endpoint]]) {
    const row = el('div', undefined, 'setting'); row.dataset.aiField = key; row.append(label(title, input)); grid.append(row);
  }
  const shared = credentials.find(row => row.id === 'PAPERECHO_MODEL_API_KEY');
  const credential = el('section', undefined, 'ai-credentials');
  credential.setAttribute('aria-label', '服务凭据');
  const keyRow = shared && appendCredentialEditor(credential, shared, async () => { await refreshModel(); sync(); }, { compact: true,
    canUpdate: () => !saving && savedBinding(),
    onBusyChange: busy => { credentialBusy = busy; },
  });
  const keyHint = el('p', '', 'meta ai-key-hint');
  if (keyRow) section.append(credential, keyHint);
  const state = el('p', '', 'meta'); state.setAttribute('role', 'status');
  const savedBinding = () => selected === saved.provider && endpoint.value.trim() === saved.endpoint;
  const sync = () => {
    if (!keyRow) return;
    const bound = savedBinding();
    credential.hidden = !bound;
    credential.inert = saving;
    keyHint.textContent = !bound ? '保存服务配置后可管理该服务的 API Key。'
      : shared?.configured && !shared?.effectiveConfigured ? 'API Key 与当前服务不匹配，请重新配置。' : '';
  };
  const updateOptions = () => {
    for (const option of provider.children) {
      const name = providers.find(([id]) => id === option.value)[1];
      option.textContent = `${name}${drafts.get(option.value)?.changed ? ' · 有未保存修改' : ''}`;
    }
  };
  provider.addEventListener('change', () => {
    if (provider.value === selected) return;
    const original = selected === saved.provider ? saved : { endpoint: defaults[selected], model: '' };
    drafts.set(selected, { endpoint: endpoint.value, model: model.value, changed: endpoint.value !== original.endpoint || model.value !== original.model });
    selected = provider.value;
    const draft = drafts.get(selected) || (selected === saved.provider ? saved : { endpoint: defaults[selected], model: '' });
    endpoint.value = draft.endpoint; model.value = draft.model;
    state.textContent = draft.changed || selected !== saved.provider ? '编辑中，尚未保存。' : '';
    testState.textContent = '';
    updateOptions(); sync();
  });
  section.addEventListener('paperecho:preview-key-saved', async () => { await refreshModel(); keyRow?.refreshCredential?.(); sync(); });
  const fields = () => ({ api_version: value('ai.api_version') || '2023-06-01', provider: provider.value, endpoint: endpoint.value.trim(), model: model.value.trim() });
  const validate = () => {
    if (!endpoint.checkValidity()) throw Object.assign(new Error('请输入有效的 API 地址。'), { field: endpoint });
    if (!model.value.trim()) throw Object.assign(new Error('请输入模型名称。'), { field: model });
  };
  for (const input of [endpoint, model]) input.addEventListener('input', () => { state.textContent = '编辑中，尚未保存。'; testState.textContent = ''; sync(); });
  const testState = el('p', '', 'meta'); testState.setAttribute('role', 'status');
  const actions = el('div', undefined, 'actions ai-service-actions');
  actions.append(button('测试连接', async () => {
    validate(); testState.textContent = '正在验证模型调用（可能产生少量费用）…';
    const keyInput = !credential.hidden ? keyRow?.querySelector('input[type=password]') : null;
    const request = fields();
    const sameDraft = () => Object.entries(request).every(([key, value]) => fields()[key] === value);
    let result;
    try { result = await api('/api/ai/test', { ...request, ...(keyInput?.value ? { apiKey: keyInput.value } : {}) }); }
    catch (error) {
      if (!sameDraft()) return;
      testState.textContent = '测试未完成，请检查本地服务后重试。';
      throw error;
    }
    if (!sameDraft()) return;
    testState.textContent = ({ preview: '模拟预览：未联网，未验证真实 API。', reachable: '服务已响应，但未确认模型能返回有效结果。', callable: '连接成功，认证与模型调用已通过。', authentication: '认证失败，请检查 API Key。', model_or_address: '模型或 API 地址不存在，请检查模型名称、权限和接口路径。', model: '模型不可用，请检查模型名称或权限。', address: 'API 地址无效。', protocol: '服务响应不完整或协议不匹配，未确认调用成功。', network: '网络故障或请求超时，未确认模型可调用。', configuration: '配置不完整或模型参数不受支持。', limited: '服务限流或额度不足，未确认模型可调用。' })[result.status] || '结果未知，请稍后重试。';
  }));
  actions.append(button('保存 AI 配置', async () => {
    if (credentialBusy) throw new Error('密钥操作进行中，请完成后再保存服务配置。');
    validate(); state.textContent = '正在保存…';
    const submitted = fields();
    const updates = Object.entries(submitted).map(([key, value]) => ({ id: `ai.${key}`, value }));
    updates.push({ id: 'ai.enabled', value: true });
    const previousBinding = savedBinding();
    saving = true;
    for (const input of [provider, endpoint, model]) input.disabled = true;
    sync();
    let persisted = false;
    try {
      await api('/api/settings', { updates }, { announce: false, settings:data });
      persisted = true;
      if (!previousBinding) clearCredentialInputs(credential);
      saved = submitted; drafts.delete(saved.provider); updateOptions();
      await refreshModel(); keyRow?.refreshCredential?.();
      state.textContent = diagnosticState === 'current' ? '已保存，诊断已更新。' : '已保存，诊断结果待确认。';
    } catch (error) {
      state.textContent = persisted ? '已保存，页面状态待确认。' : '保存失败，请重试。';
      if (!persisted) throw error;
    } finally {
      saving = false;
      for (const input of [provider, endpoint, model]) input.disabled = false;
      sync();
    }
  }));
  actions.lastElementChild.classList.add('primary');
  const footer = el('footer', undefined, 'ai-form-footer');
  footer.append(actions, el('p', '测试连接可能产生少量费用。', 'meta ai-test-note'), testState, state);
  section.append(footer); sync();
}
// Presentation-only queue: source grades/order are never mutated. Saving is
// serialized; failed or uncertain requests reuse their id until acknowledged.
function createReviewQueue(items, done, eligible = () => true) {
  const first = items.findIndex((item) => !done(item) && eligible(item));
  const state = { items, index: Math.max(0, first), busy: false, back: [], requests: new Map() };
  state.move = (direction) => {
    if (state.busy) return;
    if (direction < 0 && state.back.length) state.index = state.back.pop();
    else { const next = Math.max(0, Math.min(items.length - 1, state.index + direction)); if (next !== state.index) { if (direction > 0) state.back.push(state.index); state.index = next; } }
  };
  state.submit = async (action, save, apply) => {
    const item = items[state.index];
    if (state.busy || !item || !eligible(item)) return null;
    state.busy = true;
    const key = `${state.index}:${action}`;
    if (!state.requests.has(key)) state.requests.set(key, crypto.randomUUID());
    try {
      const result = await save(item, state.requests.get(key));
      apply(item, result); state.requests.delete(key);
      const next = items.findIndex((entry, i) => i > state.index && !done(entry) && eligible(entry));
      const wrapped = next >= 0 ? next : items.findIndex((entry) => !done(entry) && eligible(entry));
      if (wrapped >= 0 && wrapped !== state.index) { state.back.push(state.index); state.index = wrapped; }
      return { item, result };
    } finally { state.busy = false; }
  };
  return state;
}
function shortcutAction(event, mode) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  if (event.target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="dialog"],dialog,[data-editor]')) return null;
  const key = /^Numpad[1-4]$/.test(event.code || '') ? event.code.slice(-1) : event.key;
  if (key === 'ArrowUp') return 'previous';
  if (key === 'ArrowDown') return 'next';
  return (mode === 'rules' ? { 1: 'accepted', 2: 'rejected', 3: 'edit' } : mode === 'manual' ? { 1: 'A', 2: 'B', 3: 'C', 4: 'D' } : { 1: 'highly_relevant', 2: 'relevant', 3: 'maybe', 4: 'irrelevant' })[key] || null;
}
const pendingRuleCount = (rows = []) => rows.filter((entry) => ['pending', 'candidate'].includes(entry.status)).length;
async function loadPendingSummary() { return api('/api/pending-summary'); }
function completionPlan(kind, counts = { normal: 0, manual: 0, rules: 0 }) {
  const values = { normal: Number(counts.normal || 0), manual: Number(counts.manual || 0), rules: Number(counts.rules || 0) };
  const pending = [
    { key: 'normal', text: `${values.normal} 篇文献等待常规评级`, label: '前往常规评级', route: 'feedback/rating/normal' },
    { key: 'manual', text: `${values.manual} 篇文献需要人工复核`, label: '前往人工复核', route: 'feedback/rating/manual' },
    { key: 'rules', text: `${values.rules} 条规则建议等待处理`, label: '前往规则建议', route: 'feedback/rules' },
  ].filter((entry) => values[entry.key] > 0);
  if (!values.normal && !values.manual && !values.rules) return { title: '全部人工处理已完成', body: '本次文献评级与规则建议均已处理完成。', remaining: [], actions: [] };
  const title = kind === 'normal' ? (!values.manual && values.rules ? '文献评级已完成' : '常规评级已完成') : kind === 'manual' ? '人工复核已完成' : '规则建议已处理';
  return {
    title,
    body: pending.length > 1 ? '还有：' : `还有 ${pending[0].text}。`,
    remaining: pending.length > 1 ? pending.map((entry) => entry.text) : [],
    actions: pending.map(({ label, route }) => ({ label, route })),
  };
}
function showCompletionModal(plan) {
  dismissCompletionModal?.();
  const previous = document.activeElement;
  const background = [...document.body.children].map(node => [node, node.inert]);
  const backdrop = el('div', undefined, 'completion-backdrop');
  const dialog = el('section', undefined, 'completion-dialog'); dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'completion-title');
  const title = el('h2', plan.title); title.id = 'completion-title'; dialog.append(title, el('p', plan.body));
  if (plan.remaining?.length) { const list = el('ul', undefined, 'completion-summary'); for (const item of plan.remaining) list.append(el('li', item)); dialog.append(list); }
  const actions = el('div', undefined, 'completion-actions');
  const close = (restoreFocus = true) => {
    backdrop.remove();
    background.forEach(([node, inert]) => { node.inert = inert; });
    dismissCompletionModal = null;
    if (restoreFocus && previous?.isConnected) previous.focus();
  };
  dismissCompletionModal = () => close(false);
  background.forEach(([node]) => { node.inert = true; });
  for (const [index, action] of plan.actions.entries()) {
    const control = button(action.label, () => { close(); navigate(action.route); });
    if (index === 0) control.className = 'primary';
    actions.append(control);
  }
  actions.append(button(plan.actions.length ? '稍后处理' : '完成', () => close())); dialog.append(actions); backdrop.append(dialog); document.body.append(backdrop);
  const focusable = () => [...dialog.querySelectorAll('button:not([disabled])')];
  backdrop.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key !== 'Tab') return;
    const nodes = focusable(); if (!nodes.length) return; const first = nodes[0]; const last = nodes.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  focusable()[0]?.focus?.();
}
async function showQueueCompletion(kind, workspace) {
  const counts = await loadPendingSummary();
  if (workspace.isConnected) showCompletionModal(completionPlan(kind, counts));
}
function displayGrade(item) { return Object.hasOwn(item, 'effectiveGrade') ? item.effectiveGrade : item.finalGrade ?? item.grade; }
function gradeBadge(value, compact = false) {
  const text = { A: 'A级 · 核心相关', B: 'B级 · 明确相关', C: 'C级 · 潜在相关', D: 'D级 · 低相关' }[value] || '最终等级 · 未提供';
  const badge = el('span', compact ? `${value}级` : text, `badge grade-${['A', 'B', 'C'].includes(value) ? value : 'unknown'}`);
  if (compact) badge.title = text;
  return badge;
}
function paperHeading(card, item, { showGrade = true, compactGrade = false } = {}) {
  card.append(el('h3', item.title || '原始标题未提供', 'paper-title'));
  if (item.translatedTitle && item.translatedTitle !== item.title) card.append(el('p', item.translatedTitle, 'translated-title'));
  const identity = item.doi ? `DOI：${item.doi}` : !String(item.title || '').trim() && (item.pmid ? `PMID：${item.pmid}` : item.url && `来源链接：${item.url}`);
  const byline = [item.journal || item.feedDisplayName, item.year, item.source].filter(Boolean);
  if (byline.length || identity) {
    const metadata = el('div', undefined, 'paper-metadata');
    if (byline.length) metadata.append(el('p', byline.join(' · '), 'meta'));
    if (identity) metadata.append(el('span', identity, 'paper-identifier'));
    card.append(metadata);
  }
  if (showGrade) { const badges = el('div', undefined, 'badge-row'); badges.append(gradeBadge(displayGrade(item), compactGrade)); card.append(badges); }
  if (item.recommendationReason) card.append(el('p', `推荐理由：${item.recommendationReason}`, 'recommendation-reason'));
}
function updateGradeEvidence(chain, item) {
  const semantic = item.semanticGrade || { skipped: '未执行', disabled: '已关闭', model_unconfigured: '模型未配置', budget_exhausted: '未送评（预算不足）', insufficient: '文献证据不足', failed: '评级失败', missing: '未返回有效评级' }[item.semanticStatus];
  const steps = [
    ['规则评级', item.ruleGrade || '未知', 'rule'],
    ['语义评级', semantic, 'semantic'],
    ['自动评级', item.automaticGrade || (item.manualReviewPending ? '待定' : '未核实'), 'final'],
  ];
  if (item.manualGrade) steps.push(['人工评级', item.manualGrade, 'manual']);
  chain.replaceChildren(...steps.map(([name, grade, tone]) => {
    const group = el('div', undefined, `grade-step grade-step-${tone}`);
    group.append(el('dt', name), el('dd', grade || '未提供', `grade-value grade-value-${tone}`));
    return group;
  }));
}
async function home() {
  const [statusResult, scheduleResult] = await Promise.allSettled([api('/api/status'), api('/api/schedule-status')]);
  const status = statusResult.value;
  const literatureCount = status?.literatureCount;
  main.append(pageIntro('研究工作空间'));
  const task = taskCard(scheduleResult.value);
  task.append(...manualRunView(scheduleResult.value || {}));
  main.append(task);

  const pending = el('section', undefined, 'home-section home-pending');
  pending.append(el('h3', '待你处理'));
  const work = el('ul', undefined, 'home-task-list');
  for (const [label, count, unit, route, actionLabel] of [
    ['文献反馈', status?.needsRating, '篇', 'feedback/rating/normal', '开始文献评级'],
    ['人工复核', status?.needsReview, '篇', 'feedback/rating/manual', '前往人工复核'],
    ['规则建议', status?.pendingSuggestions, '条', 'feedback/rules', '前往规则建议'],
  ]) {
    if (!(count > 0)) continue;
    const row = el('li');
    const action = button('', () => navigate(route)); action.className = 'home-task-action';
    action.setAttribute('aria-label', `${actionLabel}，待处理 ${count} ${unit}`);
    const arrow = el('span', '→', 'home-task-arrow'); arrow.setAttribute('aria-hidden', 'true');
    action.append(el('strong', label), el('span', `${count} ${unit}`, 'home-task-count'), arrow);
    row.append(action);
    work.append(row);
  }
  if (work.children.length) pending.append(work);
  if (status?.needsRating == null || status?.needsReview == null || status?.pendingSuggestions == null) {
    pending.append(el('p', '部分待办暂无法核实，可打开反馈页重试。', 'meta'));
  } else if (!work.children.length) pending.append(el('p', '当前没有待处理事项。', 'meta'));
  const research = el('div', undefined, 'home-card-actions');
  research.append(button('提交研究方向反馈', () => navigate('feedback/research')));
  pending.append(research);
  const overview = el('div', undefined, 'home-overview');
  overview.append(pending);

  const results = el('section', undefined, 'home-section home-results');
  results.append(el('h3', '最近成果'));
  const date = (value) => Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '时间待确认';
  const facts = el('dl', undefined, 'home-result-facts');
  const fact = (label, value) => { const row = el('div'); row.append(el('dt', label), el('dd', value)); facts.append(row); };
  if (status?.lastRun) {
    const labels = { completed: '已完成', failed: '未完成，请检查运行报告', interrupted: '运行中断，请检查运行报告', running: '运行中' };
    fact(status.historyUnavailable ? '最近可读取的记录' : '最近一次记录', labels[status.lastRun.status] || '状态待确认，请查看运行报告');
  }
  if (status?.lastWeekly) fact('研究简报（北京时间）', date(status.lastWeekly));
  if (status?.lastRadar) fact('每日雷达（北京时间）', date(status.lastRadar));
  if (facts.children.length) results.append(facts);
  else if (!status?.historyUnavailable) results.append(el('p', status ? '暂无运行记录。' : '运行记录暂不可用。', 'meta'));
  if (status?.historyUnavailable) results.append(el('p', '部分历史记录无法读取，可查看运行诊断。', 'meta'));
  if (literatureCount > 0) {
    const summary = el('div', undefined, 'home-literature');
    summary.append(el('strong', `本次文献 ${literatureCount} 篇`));
    results.append(summary);
  }
  if (status?.integrity) {
    const { newlyConfirmedRetractions = 0, newCorrections = 0, newExpressionsOfConcern = 0 } = status.integrity;
    if (newlyConfirmedRetractions || newCorrections || newExpressionsOfConcern) {
      const alert = el('p', `完整性提醒：新撤稿 ${newlyConfirmedRetractions} · 更正 ${newCorrections} · 关注声明 ${newExpressionsOfConcern}`, 'plan-alert');
      alert.setAttribute('role', 'status');
      results.append(alert);
    }
  }
  if (literatureCount > 0 || literatureCount == null) {
    const actions = el('div', undefined, 'home-card-actions');
    actions.append(button(literatureCount != null ? '查看文献' : '重新读取文献', () => navigate('weekly')));
    results.append(actions);
  }
  overview.append(results);
  main.append(overview);
}
// Preview and real execution use separate controllers with the same view.
function workflowPreview() {
  const preview = window.paperEchoWorkflowPreview;
  return preview?.kind === 'PAPERECHO_MEMORY_RUN_PREVIEW' && typeof preview.start === 'function' && typeof preview.snapshot === 'function' && typeof preview.subscribe === 'function' ? preview : null;
}
function liveRunController() {
  let state = {status:'unknown', stages:[], products:[], elapsed:0, current:-1}, listener, timer, active = true;
  const publish = () => listener?.();
  const read = async () => {
    try { const next = await api('/api/run'); if (active) state = next; }
    catch { if (active) state = {...state,status:'unknown',error:'连接中断，运行结果尚未确认。'}; }
    if (!active) return;
    publish();
    if (state.status === 'running') timer = setTimeout(read, 3000);
  };
  return { snapshot: () => state,
    subscribe(fn) { listener = fn; void read(); return () => {active = false; clearTimeout(timer);}; },
    async start() {
      if (['running','unknown'].includes(state.status)) return;
      state = {...state,status:'running',error:null}; publish(); clearTimeout(timer);
      try { state = await api('/api/run', {}); }
      catch { state = {...state,status:'unknown',error:'无法确认启动结果，请刷新状态；不会自动重试启动。'}; }
      if (active) {publish(); if(state.status === 'running')timer = setTimeout(read,3000);}
    },
  };
}
function manualRunView(plan) {
  const preview = workflowPreview();
  const controller = preview || liveRunController();
  const allowed = Boolean(preview) || ['desktop', 'web'].includes(plan.runtimePath);
  const unconfirmed = plan.currentRun?.state === 'unconfirmed';
  let previousStatus;
  const view = el('section', undefined, 'manual-run-entry');
  const heading = el('div', undefined, 'manual-run-heading');
  const copy = el('div', undefined, 'manual-run-copy'); const stateText = el('p', undefined, 'manual-run-state'); stateText.setAttribute('role', 'status');
  const description = el('p', preview ? '模拟演示，不执行真实业务。' : '运行可能调用 AI、生成文件并写入 Zotero。关闭本地服务可能中断任务。', 'meta');
  const phase = el('p', '', 'meta manual-run-phase');
  copy.append(el('h3', preview ? '工作流运行' : '手动运行'), stateText, phase);
  if (allowed && !unconfirmed) copy.append(description);
  const actions = el('div', undefined, 'actions manual-run-actions');
  const start = button('立即运行', async () => { manualRunExpanded = true; syncExpanded(); await controller.start(); }); start.className = 'primary';
  start.syncDisabled = () => { start.disabled = !allowed || unconfirmed || ['running', 'unknown'].includes(controller.snapshot().status); };
  const toggle = button('展开详情', () => { manualRunExpanded = !manualRunExpanded; syncExpanded(); });
  if (allowed && !unconfirmed) actions.append(start);
  actions.append(toggle); heading.append(copy, actions); view.append(heading);
  const labels = { idle: '未运行', running: '运行中', success: '成功', failed: '失败', unknown: '状态未知' };
  const recent = el('span', undefined, 'meta'); view.append(recent);
  const detail = el('div', undefined, 'manual-run-details'); detail.id = 'manual-run-detail';
  toggle.setAttribute('aria-controls', detail.id);
  const syncExpanded = () => { detail.hidden = !manualRunExpanded; toggle.textContent = manualRunExpanded ? '收起详情' : '展开详情'; toggle.setAttribute('aria-expanded', String(manualRunExpanded)); };
  const facts = el('dl', undefined, 'manual-run-facts'); const values = {};
  {
    for (const [key, title] of [['elapsed', '已运行耗时'], ['startedAt', '开始时间'], ['endedAt', '结束时间']]) { const pair = el('div'); values[key] = el('dd', '—'); pair.append(el('dt', title), values[key]); facts.append(pair); }
    detail.append(facts);
  }
  const stageRows = []; let progress; const current = el('p', undefined, 'manual-run-current');
  const output = el('div', undefined, 'manual-run-output'); const error = el('p', undefined, 'field-error'); error.setAttribute('role', 'alert'); error.hidden = true;
  {
    if (preview) detail.append(el('p', '研究简报分支演示 · 各阶段及耗时均为模拟；每日雷达不执行后续写回与简报导出。', 'meta'), el('p', '运行前检查：模拟通过。实际入口另有配置、间隔及后端就绪检查，失败会阻断后续步骤。', 'meta'));
    progress = el('progress'); progress.max = Math.max(1, controller.snapshot().stages.length); progress.setAttribute('aria-label', '模拟阶段完成进度');
    detail.append(current, progress);
    const stages = el('ol', undefined, 'manual-run-stages');
    for (const [i, stage] of controller.snapshot().stages.entries()) {
      const row = el('li'); const marker = el('span', String(i + 1), 'manual-stage-marker'); const body = el('div');
      const status = el('span', undefined, 'manual-stage-status'); body.append(el('strong', stage.name), el('p', stage.description, 'meta')); row.append(marker, body, status); stages.append(row); stageRows.push({ row, marker, status });
    }
    detail.append(stages, output);
    view.append(error);
  }
  const time = value => value ? new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—';
  const refresh = () => {
    const state = controller.snapshot(); start.syncDisabled();
    if (!preview && state.status === 'running' && previousStatus !== 'running') manualRunExpanded = true;
    previousStatus = state.status;
    const idleStatus = allowed ? '当前空闲' : plan.runtimePath ? '当前路径不可手动运行' : '可运行性待确认';
    stateText.textContent = state.status === 'idle' && !preview ? idleStatus : `${labels[state.status] || '状态未知'}${preview ? ' · 模拟运行' : ''}`;
    phase.textContent = state.status === 'running' ? state.phase || '正在执行，请稍候。' : '';
    phase.hidden = !phase.textContent;
    toggle.hidden = !allowed && state.status === 'idle' && !state.startedAt;
    view.classList.toggle('manual-run-readonly', toggle.hidden);
    view.dataset.state = state?.status || 'unavailable';
    recent.textContent = state?.startedAt ? `最近${preview ? '模拟' : '手动'}运行：${time(state.startedAt)}` : '';
    syncExpanded();
    values.elapsed.textContent = state.startedAt && Number.isFinite(state.elapsed) ? `${Math.floor(state.elapsed / 60)} 分 ${state.elapsed % 60} 秒` : '—'; values.startedAt.textContent = time(state.startedAt); values.endedAt.textContent = time(state.endedAt);
    current.hidden = state.status === 'running';
    current.textContent = state.status === 'idle' ? '尚未开始' : `${state.status === 'failed' ? '失败阶段' : '最后阶段'}：${state.phase || state.stages[state.current]?.name || '尚未确认'}`;
    progress.hidden = !preview;
    const list = detail.querySelector('ol');
    if (stageRows.length !== state.stages.length) {
      stageRows.length = 0; list.replaceChildren();
      state.stages.forEach((stage, i) => {
        const row = el('li'), marker = el('span', String(i + 1), 'manual-stage-marker'), body = el('div'), status = el('span', '', 'manual-stage-status');
        body.append(el('strong', stage.name)); row.append(marker, body, status); list.append(row); stageRows.push({row,marker,status});
      });
    }
    progress.value = state.stages.filter(stage => ['completed', 'skipped'].includes(stage.status)).length;
    const stageLabels = { pending: '待执行', running: '进行中', completed: '完成', failed: '失败', skipped: '跳过' };
    state.stages.forEach((stage, i) => { const item = stageRows[i]; item.row.dataset.state = stage.status; item.status.textContent = `${stageLabels[stage.status] || '未确认'}${Number.isFinite(stage.elapsed) ? ` · ${preview ? '模拟 ' : ''}${Math.round(stage.elapsed * 10) / 10} 秒` : ''}`; item.marker.textContent = stage.status === 'completed' ? '✓' : String(i + 1); });
    error.hidden = !state.error; error.textContent = state.error || '';
    output.replaceChildren(); if (preview) output.append(el('p', '结果通知：模拟未配置，跳过；仅在导出成功后按通知配置执行。', 'meta'));
    if (state.settingTarget) output.append(button('前往设置', () => state.settingTarget === 'runtime.path' ? navigate('settings/runtime/path') : goToSetting(state.settingTarget))); output.append(el('strong', preview && state.status === 'success' ? '模拟产物 · 未创建文件' : '本次运行产物'), el('p', state.status === 'failed' && !state.products.length ? (preview ? '本次模拟未生成最终产物。' : '尚无已确认产物。') : state.products.length ? '' : '尚无产物。', 'meta'));
    for (const product of state.products) output.append(el('p', product.name), el('code', product.path));
  };
  refresh(); disposeManualRunView = controller.subscribe(refresh); return [view, detail];
}
function empty(title, text) { const box = el('section', undefined, 'empty-state'); box.append(el('h3', title), el('p', text)); main.append(box); }
async function downloadSupportBundle() {
  const name = 'paperecho-support.zip'; let handle;
  if (!navigator.userAgent.includes('Electron/') && typeof window.showSaveFilePicker === 'function') handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PaperEcho 诊断包', accept: { 'application/zip': ['.zip'] } }] });
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch('/api/support-bundle', { method: 'POST', headers: { ...embeddedHeaders, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: '{}', signal: controller.signal });
    const length = Number(response.headers.get('content-length'));
    if (!response.ok || response.headers.get('content-type') !== 'application/zip' || !Number.isSafeInteger(length) || length < 1 || length > 65536) throw new Error('SUPPORT_EXPORT_FAILED');
    const blob = await response.blob();
    if (blob.size !== length) throw new Error('SUPPORT_EXPORT_FAILED');
    if (handle) {
      const writable = await handle.createWritable();
      try { await writable.write(blob); await writable.close(); }
      catch (error) { await writable.abort().catch(() => {}); throw error; }
      return '诊断包已保存。';
    }
    const url = URL.createObjectURL(blob); const link = el('a'); link.href = url; link.download = name;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
    return '诊断包下载已发起，请在浏览器或桌面保存对话框确认；取消保存不会上传文件。';
  } finally { clearTimeout(timer); }
}
function applicationVersionLabel({ version }) {
  if (!version) return '版本未标定';
  const name = version.replace(/^v/, '').split('+', 1)[0].replace(/^(\d+\.\d+)(?=-|$)/, '$1.0');
  return `v${name}`;
}
let applicationBuildRequest;
function loadApplicationBuild() {
  return applicationBuildRequest ||= api('/api/version').catch(error => {
    applicationBuildRequest = null;
    throw error;
  });
}
function updateCheckPanel(facts) {
  const panel = el('section', undefined, 'settings-section system-update');
  const status = el('p', '', 'meta');
  status.setAttribute('role', 'status');
  const actions = el('div');
  const failure = '检查失败，请重试。';
  let busy = false;
  const check = button('检查更新', async () => {
    if (busy) return;
    busy = true;
    status.textContent = '正在检查更新…';
    actions.replaceChildren();
    try {
      const { status: outcome, latest } = await api('/api/update-check', {});
      if (outcome === 'available' && latest?.version) {
        status.textContent = `发现新版本 ${applicationVersionLabel(latest)}。`;
        if (latest.requiresMigrationReview === true) status.textContent += '升级前请备份工作区，并确认旧数据可迁移。';
        const link = el('a', latest.downloadUrl ? '下载更新' : '查看下载页面', 'update-download');
        link.href = latest.downloadUrl || latest.pageUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        actions.append(link);
      } else if (outcome === 'latest') {
        status.textContent = '已是最新版本。';
      } else if (outcome === 'none' || outcome === 'ahead') {
        status.textContent = '暂无可用正式版本。';
      } else {
        status.textContent = failure;
      }
    } catch {
      status.textContent = failure;
    } finally {
      busy = false;
    }
  });
  panel.setAttribute('aria-label', '软件更新');
  if (facts) panel.append(facts);
  panel.append(check, status, actions);
  return panel;
}
async function system() {
  const view = systemView;
  main.append(tertiaryNav('系统功能', [['health', '本地诊断'], ['update', '软件更新'], ['support', '诊断包']], view, 'system'));
  if (view === 'support') {
    const support = el('section', undefined, 'settings-section system-support');
    const supportState = el('p', '', 'meta'); supportState.setAttribute('role', 'status'); supportState.setAttribute('aria-live', 'polite'); supportState.dataset.supportStatus = 'idle';
    const exportButton = button('导出诊断包', async () => {
      if (supportExportBusy) return;
      const restoreFocus = document.activeElement === exportButton;
      supportExportBusy = true; exportButton.disabled = true; supportState.dataset.supportStatus = 'busy'; support.setAttribute('aria-busy', 'true');
      supportState.textContent = '正在生成安全诊断包…';
      try { supportState.textContent = await downloadSupportBundle(); supportState.dataset.supportStatus = 'success'; }
      catch (error) { supportState.dataset.supportStatus = 'failed'; supportState.textContent = error.name === 'AbortError' ? '已取消选择或导出超时；没有上传文件，可稍后重试。' : '无法安全导出或保存诊断包；请检查本地凭据安全状态、保存权限后重试。原健康检查结果保持不变。'; }
      finally {
        supportExportBusy = false; exportButton.disabled = false; main.querySelectorAll('[data-support-export]').forEach(node => { node.disabled = false; }); support.removeAttribute('aria-busy');
        if (restoreFocus && exportButton.isConnected && document.activeElement === document.body) exportButton.focus({ preventScroll: true });
      }
    });
    exportButton.dataset.supportExport = ''; exportButton.disabled = supportExportBusy;
    support.append(el('h2', '本地诊断包'), el('p', '保存脱敏的本地诊断信息，不自动上传。'), exportButton, supportState);
    main.append(support);
    return;
  }
  const facts = el('dl', undefined, 'status-list');
  const build = await loadApplicationBuild();
  facts.append(el('dt', '应用版本'), el('dd', applicationVersionLabel(build)));
  if (view === 'update') {
    main.append(updateCheckPanel(facts));
    return;
  }
  if (build.license === 'AGPL-3.0-or-later') {
    const terms = el('dd');
    const link = el('a', 'AGPL-3.0-or-later');
    link.href = 'https://www.gnu.org/licenses/agpl-3.0.html';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    terms.append(link);
    if (build.sourceUrl) {
      const source = el('a', '对应源码');
      source.href = build.sourceUrl;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      terms.append(el('span', ' · '), source);
    }
    facts.append(el('dt', '许可证'), terms);
  }
  const statusPanel = el('section', undefined, 'settings-section system-status');
  statusPanel.append(facts);
  const results = el('section', undefined, 'settings-section doctor-results');
  const checkStatus = el('p', '诊断重新检查中…', 'meta'); checkStatus.setAttribute('role', 'status');
  const refreshResults = async (full = false) => {
    results.setAttribute('aria-busy', 'true');
    try {
      checkStatus.textContent = '诊断重新检查中…';
      if (full || !diagnosticFull) { const fresh = await api('/api/doctor'); if (!Array.isArray(fresh.checks) || !Array.isArray(fresh.configurationIssues)) throw new Error('UNKNOWN'); diagnosticCache = fresh; diagnosticFull = true; diagnosticState = 'current'; }
      else await refreshConfigurationDiagnostics();
      if (diagnosticState === 'unknown') { checkStatus.textContent = '诊断结果未知，保留上次问题；请稍后刷新。'; if (!diagnosticCache) return; }
      const report = diagnosticCache; results.replaceChildren();
      const labels = { WARN: '建议处理', FAIL: '需要处理', UNKNOWN: '待确认' };
      results.dataset.doctorStatus = report.status;
      const checks = report.checks.filter(check => check.status !== 'PASS' && (!check.checkId.startsWith('secret.') || ['FAIL', 'UNKNOWN'].includes(check.status)) && (!['preflight.optional', 'runtime.platform'].includes(check.checkId) || check.blocking || check.status === 'FAIL'));
      const groups = [['配置问题', report.configurationIssues || []], ['运行与数据', checks]];
      const count = groups.reduce((n, [, rows]) => n + rows.length, 0);
      if (diagnosticState === 'current') checkStatus.textContent = '';
      results.append(el('h3', count ? `需要关注 ${count} 项` : '未发现需要处理的问题'), el('p', '仅检查本地状态；外部服务未实测。', 'meta'));
      for (const [title, rows] of groups) {
        if (!rows.length) continue;
        const group = el('section', undefined, 'doctor-group'); group.append(el('h4', title));
        const grid = el('div', undefined, 'doctor-grid');
        for (const check of rows) {
          const item = el('article', undefined, 'doctor-check'); item.dataset.checkId = check.checkId;
          const copy = el('div', undefined, 'doctor-check-copy');
          const severity = el('span', labels[check.status] || '待确认', 'doctor-severity');
          severity.dataset.status = check.status;
          copy.append(severity, el('h5', check.summary));
          if (check.actionableHint) copy.append(el('p', check.actionableHint, 'meta'));
          item.append(copy);
          if (settingDestinations[check.settingTarget]) item.append(button('前往设置', () => goToSetting(check.settingTarget)));
          grid.append(item);
        }
        group.append(grid); results.append(group);
      }
    } catch { diagnosticState = 'unknown'; checkStatus.textContent = '诊断结果未知，保留上次问题；请稍后刷新。'; } finally { results.setAttribute('aria-busy', 'false'); }
  };
  const refresh = button('刷新诊断', () => refreshResults(true));
  refresh.className = 'system-refresh'; statusPanel.append(refresh, checkStatus); main.append(statusPanel, results);
  await refreshResults();
}
async function feedback() {
  main.append(pageIntro({ rating: '文献评级', research: '研究方向反馈', rules: '规则建议' }[feedbackView]));
  if (feedbackView === 'rating') await paperReview(location.hash === '#feedback/rating/manual');
  else await (feedbackView === 'research' ? research(false) : suggestions(false));
}
async function weekly() {
  const pageSize = 50;
  const requestPage = (offset, grade, query) => api('/api/weekly?' +
    new URLSearchParams({ view: 'summary', offset, limit: pageSize, grade, query }));
  const initial = await requestPage(0, 'all', '');
  main.append(pageIntro(initial.historyUnavailable ? '可读取的文献汇总' : '本次文献汇总'));
  if (initial.historyUnavailable) main.append(el('p', '部分历史记录无法读取，可查看运行诊断。', 'meta'));
  if (initial.historyUnavailable && !initial.runId) return;
  if (!initial.total) { empty('暂时没有可查看的文献', '当前实例尚无可用的 A、B、C 级文献。'); return; }
  const toolbar = el('div', undefined, 'literature-toolbar page-toolbar');
  const filters = el('nav', undefined, 'grade-filters'); filters.setAttribute('aria-label', '按最终等级筛选');
  const search = el('input');
  search.type = 'search';
  search.maxLength = 400;
  search.placeholder = '标题、期刊或 DOI';
  search.setAttribute('aria-label', '查找本次文献');
  const list = el('section', undefined, 'document-list page-content document-column');
  list.setAttribute('aria-label', '文献结果');
  const range = el('span', undefined, 'literature-range');
  range.tabIndex = -1;
  range.setAttribute('role', 'status');
  const pages = el('div', undefined, 'actions literature-pagination');
  const previous = button('上一页', () => move(-pageSize));
  const next = button('下一页', () => move(pageSize));
  pages.append(previous, next);
  toolbar.append(filters, search, range, pages);
  main.append(toolbar, list);

  let data = initial;
  let selected = 'all';
  let searchQuery = '';
  let start = 0;
  let sequence = 0;
  let debounce;
  const choices = new Map();
  for (const grade of ['all', 'A', 'B', 'C']) {
    const choice = controlButton();
    choice.addEventListener('click', () => load(0, grade, search.value.trim()));
    choices.set(grade, choice);
    filters.append(choice);
  }
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    sequence += 1;
    list.setAttribute('aria-busy', 'true');
    syncPages();
    debounce = setTimeout(() => { void load(0, selected, search.value.trim()); }, 180);
  });
  const syncPages = () => {
    const busy = list.getAttribute('aria-busy') === 'true';
    previous.disabled = busy || start === 0;
    next.disabled = busy || start + pageSize >= data.total;
  };
  previous.syncDisabled = next.syncDisabled = syncPages;
  function move(step) {
    const trigger = step < 0 ? previous : next;
    return load(Math.max(0, start + step), selected, searchQuery, trigger);
  }
  async function load(offset, grade, query, trigger) {
    clearTimeout(debounce);
    const id = ++sequence;
    const focused = document.activeElement === trigger;
    if (!toolbar.isConnected) return;
    list.setAttribute('aria-busy', 'true');
    syncPages();
    try {
      let result = await requestPage(offset, grade, query);
      if (id !== sequence || !toolbar.isConnected) return;
      if (offset && (result.runId !== data.runId || offset >= result.total)) {
        offset = 0;
        result = await requestPage(offset, grade, query);
        if (id !== sequence || !toolbar.isConnected) return;
      }
      data = result;
      start = offset;
      selected = grade;
      searchQuery = query;
      draw();
    } catch {
      if (id === sequence && toolbar.isConnected) range.textContent = '读取失败，请重试。';
    } finally {
      if (id === sequence && toolbar.isConnected) {
        list.removeAttribute('aria-busy');
        syncPages();
        if (focused && trigger.disabled) range.focus();
      }
    }
  }
  function draw() {
    const { counts, items, total } = data;
    for (const [grade, choice] of choices) {
      choice.textContent = grade === 'all' ? `全部 ${counts.A + counts.B + counts.C}` : `${grade}级 ${counts[grade]}`;
      choice.setAttribute('aria-pressed', String(grade === selected));
    }
    const cards = items.map(item => {
      const card = el('article', undefined, 'literature-item paper-card');
      paperHeading(card, item, { compactGrade: true });
      return card;
    });
    list.replaceChildren(...(cards.length ? cards : [el('p', searchQuery ? '没有匹配的文献。可调整查询词或选择其他等级。' : '该等级暂无文献。', 'empty-state')]));
    range.textContent = `${total ? start + 1 : 0}–${start + items.length} / ${total}`;
    pages.hidden = total <= pageSize;
    syncPages();
  }
  draw();
}
function reviewNavigation(workspace, queue, draw, unit = '篇') {
  const controls = el('div', undefined, 'actions review-navigation');
  controls.setAttribute('aria-label', `${unit === '篇' ? '文献' : '建议'}浏览`);
  const previous = button(`上一${unit} ↑`, () => { queue.move(-1); draw(true); }); previous.disabled = queue.busy || (!queue.back.length && queue.index === 0);
  const next = button(`下一${unit} ↓`, () => { queue.move(1); draw(true); }); next.disabled = queue.busy || queue.index >= queue.items.length - 1;
  controls.append(previous, next); workspace.append(controls);
}
function bindReview(workspace, mode, queue, draw, choose, isEditing = () => false) {
  activeReview = { workspace, queue };
  workspace.addEventListener('keydown', (event) => {
    if (queue.busy || isEditing()) return;
    const action = shortcutAction(event, mode); if (!action) return;
    event.preventDefault();
    if (action === 'previous' || action === 'next') { queue.move(action === 'previous' ? -1 : 1); draw(true); }
    else choose(action);
  });
}
function reviewColumns(workspace, ...cards) {
  const layout = el('div', undefined, 'review-columns');
  const aside = el('aside', undefined, 'review-context');
  aside.setAttribute('aria-label', '审阅辅助信息');
  aside.append(...cards);
  layout.append(workspace, aside);
  main.append(layout);
}
function reviewToolbar(workspace, shortcuts, note) {
  const toolbar = el('div', undefined, 'review-toolbar');
  const progress = el('p', '', 'queue-progress');
  progress.setAttribute('role', 'status');
  toolbar.append(progress, keyboardHelp('快捷键', shortcuts, note));
  main.append(toolbar, workspace);
  return progress;
}
function focusReviewResult(target) {
  target.focus({ preventScroll: true });
  (target.closest('.paper-card') || target).scrollIntoView({ block: 'start', behavior: 'instant' });
}
async function paperReview(focusManual) {
  const workspace = el('section', undefined, 'review-workspace page-content document-column');
  workspace.tabIndex = -1;
  workspace.setAttribute('aria-label', '文献审阅工作区');
  const toolbar = el('div', undefined, 'rating-toolbar');
  const status = el('p', '', 'receipt queue-receipt');
  status.setAttribute('role', 'status');
  const list = el('div', undefined, 'document-list');
  list.tabIndex = -1;
  list.setAttribute('role', 'region');
  list.setAttribute('aria-label', '文献评级结果');
  const navigation = el('nav', undefined, 'actions review-navigation rating-navigation');
  navigation.setAttribute('aria-label', '逐篇文献导航');
  const range = el('span', '', 'literature-range');
  const positionLabel = el('span');
  positionLabel.setAttribute('role', 'status');
  const navigationError = el('span', '', 'field-error');
  navigationError.setAttribute('role', 'status');
  navigationError.hidden = true;
  range.append(positionLabel, navigationError);
  const state = { busy: false };
  const review = { workspace, queue: state, routeTarget: null };
  activeReview = review;
  const limit = 25;
  const batches = new Map();
  const revision = navigationRevision;
  const isCurrent = () => revision === navigationRevision && workspace.isConnected;
  let orderAt = 'latest';
  let runId;
  let scopeRunId;
  let total = 0;
  let unratedTotal = 0;
  let current;
  let readVisibleSync;
  const previous = controlButton('上一篇');
  const next = controlButton('下一篇');
  previous.addEventListener('click', () => move(-1, previous));
  next.addEventListener('click', () => move(1, next));
  function syncNavigation() {
    navigation.hidden = !current;
    previous.hidden = next.hidden = total <= 1;
    previous.disabled = state.busy || !current || current.position === 0;
    next.disabled = state.busy || !current || current.position >= total - 1;
    positionLabel.textContent = current ? `第 ${current.position + 1} / ${total} 篇` : '';
  }
  navigation.append(previous, range, next);
  const batchPath = '/api/feedback/zotero/batch';
  const syncAll = controlButton('同步至 Zotero');
  syncAll.addEventListener('click', () => refreshBatch(true));
  const batchStatus = el('p', '', 'meta rating-sync-status');
  batchStatus.setAttribute('role', 'status');
  syncAll.hidden = batchStatus.hidden = true;
  let batchEpoch = 0, batchTimer, requestingBatch = false, wasRunning = false;
  async function refreshVisibleSync() {
    const apply = readVisibleSync?.();
    if (!apply || !current) return;
    const paperId = current.item.id;
    const epoch = batchEpoch;
    try {
      const result = await api('/api/feedback/zotero', { action:'statuses', runId, paperIds:[paperId] });
      if (epoch === batchEpoch) {
        const receipt = result.items?.find(item => item.paperId === paperId);
        if (receipt) apply(receipt);
      }
    } catch {
      if (epoch === batchEpoch && workspace.isConnected) batchStatus.textContent += ' · 暂时无法刷新文献同步状态。';
    }
  }
  async function refreshBatch(start = false, remaining = 12) {
    if (syncAll.hidden || !workspace.isConnected || requestingBatch) return;
    const epoch = ++batchEpoch;
    if (batchTimer) clearTimeout(batchTimer);
    if (start) {
      requestingBatch = true;
      syncAll.disabled = true;
      syncAll.setAttribute('aria-busy', 'true');
    }
    try {
      const result = start ? await api(batchPath, {}) : await api(batchPath);
      if (epoch !== batchEpoch || !workspace.isConnected) return;
      const { batch, outstanding, pending } = result;
      if (!result.available) {
        syncAll.hidden = batchStatus.hidden = true;
        return;
      }
      syncAll.disabled = Boolean(result.recoveryBlocked || batch?.running || !outstanding);
      syncAll.setAttribute('aria-busy', String(Boolean(batch?.running)));
      if (result.recoveryBlocked) batchStatus.textContent = '请先在本地诊断中核验历史运行，再同步 Zotero。';
      else if (result.unavailable) batchStatus.textContent = '暂时无法确认当前 Zotero 文库。';
      else if (batch?.running) batchStatus.textContent = `正在同步 ${batch.total} 篇文献`;
      else if (batch?.total) batchStatus.textContent = batch.unfinished
        ? `已同步 ${batch.synced} 篇，${batch.unfinished} 篇未完成`
        : `已同步 ${batch.synced} 篇文献`;
      else batchStatus.textContent = outstanding ? `${outstanding} 篇文献待同步` : '';
      if (!result.unavailable && batch?.total && !batch.running && pending) batchStatus.textContent += ` · ${pending} 篇待同步`;
      batchStatus.hidden = !batchStatus.textContent;
      if ((wasRunning || start) && !batch?.running) void refreshVisibleSync();
      wasRunning = Boolean(batch?.running);
      if (remaining && (batch?.running || pending)) {
        batchTimer = setTimeout(() => refreshBatch(false, remaining - 1), 900);
      } else if (batch?.running) {
        batchStatus.textContent = 'Zotero 正在后台同步。';
        batchTimer = setTimeout(() => refreshBatch(false, 0), 12000);
      }
    } catch {
      if (epoch === batchEpoch && workspace.isConnected) {
        syncAll.disabled = false;
        syncAll.setAttribute('aria-busy', 'false');
        batchStatus.textContent = '暂时无法读取 Zotero 同步状态。';
        batchStatus.hidden = false;
      }
    } finally {
      if (start) requestingBatch = false;
    }
  }
  const shortcuts = keyboardHelp('快捷键', manualGrades.map((grade, i) => [String(i + 1), `评为 ${grade} 级`]),
    '文献卡片内可用主键盘或小键盘数字键。');
  shortcuts.classList.add('rating-shortcuts');
  toolbar.append(syncAll, shortcuts, batchStatus);
  workspace.append(toolbar, status, list, navigation);
  main.append(workspace);
  main.querySelector('.loading')?.remove();

  function cardFor(item, runId) {
    const card = el('article', undefined, 'focused-card paper-card');
    paperHeading(card, item, { showGrade: false });
    const badges = el('div', undefined, 'badge-row');
    const details = el('details');
    details.append(el('summary', '评级依据'));
    const chain = el('dl', undefined, 'grade-evidence grade-chain');
    const evidence = el('div');
    details.append(evidence);
    const actions = el('div', undefined, 'actions feedback-actions');
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', '人工评级');
    const receipt = el('p', '', 'receipt');
    receipt.setAttribute('role', 'status');
    const grades = new Map();
    let request;
    let syncTimer;
    let syncEpoch = 0;
    let showZoteroSuccess = false;
    const syncStatus = el('p', '', 'meta');
    syncStatus.setAttribute('role', 'status');
    const retrySync = button('重试 Zotero 同步', () => refreshZotero('retry'));
    function renderZotero() {
      const { status, reason, retryable } = item.zoteroSync || {};
      const messages = {
        failed:'Zotero 同步失败',
        synced:showZoteroSuccess ? '已同步至 Zotero' : '', unchanged:'',
        blocked:({ not_written:'尚未交付 Zotero。', no_grade:'当前没有生效等级，Zotero 分类待确认。',
          historical_recovery:'需先核验历史运行，Zotero 同步暂缓。',
          collection:'找不到可安全使用的 Zotero 分类。', library:'无法确认当前 Zotero 文库。',
          delivery_hold:'文献交付受限，Zotero 分类保持原状。' })[reason] || '无法确认这篇文献的 Zotero 对应记录。',
      };
      const failure = ({ auth:'请检查连接凭据。', busy:'服务繁忙，请稍后重试。', conflict:'文献分类同时发生变化。',
        timeout:'Zotero 响应超时。', unverified:'未能核验分类结果。', identity:'对应文献已无法确认。' })[reason];
      syncStatus.textContent = [messages[status], status === 'failed' && failure].filter(Boolean).join(' · ');
      syncStatus.hidden = !syncStatus.textContent;
      retrySync.hidden = !(status === 'blocked' && reason === 'identity' && retryable);
    }
    function watchZotero(remaining = 7, delay = 500) {
      if (syncTimer) clearTimeout(syncTimer);
      if (!remaining || !['pending','syncing'].includes(item.zoteroSync?.status)) return;
      syncTimer = setTimeout(() => refreshZotero('status', remaining - 1, delay), delay);
    }
    async function refreshZotero(action, remaining = 7, delay = 500) {
      if (!card.isConnected) return;
      const epoch = ++syncEpoch;
      const revision = item.decisionRevision;
      retrySync.disabled = true;
      try {
        const result = await api('/api/feedback/zotero', { action, runId, paperId:item.id });
        if (!card.isConnected || syncEpoch !== epoch || item.decisionRevision !== revision) return;
        if (result.decisionRevision !== revision) {
          syncStatus.textContent = '评级已在其他页面更新，请刷新查看同步结果。';
          syncStatus.hidden = false;
          retrySync.hidden = true;
          return;
        }
        item.zoteroSync = result.zoteroSync;
        showZoteroSuccess = result.zoteroSync?.status === 'synced';
        if (showZoteroSuccess) setTimeout(() => {
          if (epoch !== syncEpoch || !card.isConnected) return;
          showZoteroSuccess = false;
          renderZotero();
        }, 5000);
        renderZotero();
        watchZotero(remaining, Math.min(delay * 2, 4000));
      } catch {
        if (syncEpoch === epoch) {
          syncStatus.textContent = '暂时无法读取 Zotero 同步状态。';
          syncStatus.hidden = false;

        }
      } finally {
        retrySync.disabled = false;
      }
    }
    const undo = controlButton('撤销人工评级');
    const undoControls = el('div', undefined, 'actions');
    undoControls.append(undo);
    undo.addEventListener('click', () => save('undo'));
    for (const grade of manualGrades) {
      const choice = controlButton(grade);
      choice.dataset.action = grade;
      if (grade === 'D') choice.className = 'danger';
      choice.addEventListener('click', (event) => { if (!(event.detail > 1)) return save(grade); });
      choice.setAttribute('aria-label', `人工评级 ${grade}`);
      grades.set(grade, choice);
      actions.append(choice);
    }
    function sync() {
      badges.replaceChildren();
      if (item.manualReviewPending) badges.append(el('span', '待人工复核', 'badge warning review-badge'));
      if (item.reviewBucket === 'blocked') badges.append(el('span', '交付受限', 'badge'));
      badges.hidden = !badges.children.length;
      updateGradeEvidence(chain, item);
      evidence.replaceChildren();
      if (item.manualReviewPending && item.provisionalGrade) evidence.append(el('p', `系统暂定：${item.provisionalGrade}`, 'meta'));
      if (item.runGrade && item.runGrade !== displayGrade(item) && item.runGrade !== item.automaticGrade && !item.manualReviewPending) evidence.append(el('p', `运行时等级：${item.runGrade}`, 'meta'));
      if (item.pendingReview) evidence.append(el('p', '尚未交付 Zotero。', 'meta'));
      if (item.reviewReason) evidence.append(el('p', item.reviewReason, 'meta'));
      details.hidden = !evidence.children.length;
      for (const [grade, choice] of grades) choice.setAttribute('aria-pressed', String(item.manualGrade === grade));
      undo.hidden = undoControls.hidden = !item.canUndoRating;
      renderZotero();
    }
    async function save(value) {
      if (!isCurrent() || !card.isConnected || current?.item !== item || state.busy || value === 'undo' && !item.canUndoRating) return;
      state.busy = true;
      navigationError.hidden = true;
      syncNavigation();
      card.setAttribute('aria-busy', 'true');
      for (const choice of [...grades.values(), undo]) choice.setAttribute('aria-disabled', 'true');
      const same = request?.value === value && request.expectedRevision === (item.decisionRevision ?? null);
      if (!same) request = { value, expectedRevision: item.decisionRevision ?? null, id: crypto.randomUUID() };
      receipt.textContent = '正在保存…';
      try {
        const result = await api('/api/feedback', { runId, paperId: item.id, expectedRevision: request.expectedRevision,
          requestId: request.id, ...(value === 'undo' ? { undo: true } : { manualGrade: value }) });
        if (!result.saved) throw new Error('未确认保存，请重试。');
        ++syncEpoch;
        showZoteroSuccess = false;
        applyRating(item, result);
        watchZotero();
        if (result.zoteroSync) void refreshBatch();
        request = null;
        receipt.textContent = value === 'undo' ? '已清除人工评级。' : '人工评级已保存。';
        sync();
        if (value !== 'undo' && isCurrent()) {
          try { await advance(); }
          catch { showNavigationError('评级已保存，未能打开下一篇。可重试或手动切换。'); }
        }
      } catch (error) {
        if (error.rating) {
          ++syncEpoch;
          showZoteroSuccess = false;
          applyRating(item, error.rating);
          watchZotero();
          request = null;
          receipt.textContent = '评级已在其他页面更新。已显示最新状态，请重新选择。';
        } else receipt.textContent = error.message;
      } finally {
        state.busy = false;
        syncNavigation();
        card.setAttribute('aria-busy', 'false');
        for (const choice of [...grades.values(), undo]) choice.removeAttribute('aria-disabled');
        const hadUndoFocus = document.activeElement === undo;
        sync();
        if (hadUndoFocus && undo.hidden) grades.get(item.manualGrade || 'A').focus({ preventScroll: true });
      }
    }
    card.addEventListener('keydown', (event) => {
      const grade = shortcutAction(event, 'manual');
      if (!grades.has(grade)) return;
      event.preventDefault();
      save(grade);
    });
    card.append(badges, chain, details, el('h4', '人工评级'), actions, undoControls, receipt, syncStatus, retrySync);
    readVisibleSync = () => {
      if (!item.zoteroSync || !card.isConnected) return;
      const epoch = syncEpoch;
      const revision = item.decisionRevision;
      return result => {
        if (!card.isConnected || epoch !== syncEpoch || result.decisionRevision !== revision) return;
        ++syncEpoch;
        item.zoteroSync = result.zoteroSync;
        showZoteroSuccess = false;
        renderZotero();
        watchZotero();
      };
    };
    sync();
    watchZotero();
    return { card, refreshZotero };
  }

  const batchStart = position => Math.floor(position / limit) * limit;
  const itemAt = position => batches.get(batchStart(position))?.[position % limit];
  function showNavigationError(message) {
    navigationError.textContent = message;
    navigationError.hidden = false;
  }
  function showCompletion() {
    status.textContent = current && !unratedTotal ? '本次文献评级已完成。' : '';
  }
  const needsRating = item => item.ratingPending ?? !item.manualGrade;
  function applyRating(item, result) {
    const wasPending = needsRating(item);
    Object.assign(item, { zoteroSync: undefined, ratingPending: undefined }, result);
    unratedTotal = Math.max(0, unratedTotal + Number(needsRating(item)) - Number(wasPending));
    showCompletion();
  }
  async function getBatch(offset, focus) {
    const result = await api(`/api/weekly?view=all&offset=${offset}&limit=${limit}&orderAt=${orderAt}${focus ? `&focus=${focus}` : ''}`);
    if (!isCurrent()) return null;
    if (orderAt !== 'latest' && (runId !== result.runId || scopeRunId !== result.scopeRunId || total !== result.total || orderAt !== result.orderAt)) {
      throw new Error('文献范围已更新，请重新打开反馈页。');
    }
    orderAt = result.orderAt;
    runId = result.runId;
    scopeRunId = result.scopeRunId;
    total = result.total;
    unratedTotal = result.unratedTotal;
    const start = focus ? result.offset : offset;
    const cached = batches.get(start);
    const items = result.items.map((item, index) => {
      const previous = cached?.[index];
      if (!previous) return item;
      if (previous.id !== item.id) throw new Error('文献范围已更新，请重新打开反馈页。');
      return (previous.decisionRevision ?? 0) > (item.decisionRevision ?? 0) ? previous : item;
    });
    batches.set(start, items);
    const index = focus ? items.findIndex(item => item.id === result.focusPaperId) : 0;
    return { position: start + Math.max(0, index), found: !focus || index >= 0, canSync: result.zoteroSyncAvailable };
  }
  const rendered = new Set();
  function show(position, { initial = false } = {}) {
    const item = itemAt(position);
    if (!item) return;
    current = { item, position };
    const { card, refreshZotero } = cardFor(item, runId);
    const title = card.querySelector('.paper-title');
    list.replaceChildren(card);
    if (rendered.has(item.id) && item.zoteroSync && !['pending','syncing'].includes(item.zoteroSync.status)) {
      void refreshZotero('status');
    }
    rendered.add(item.id);
    syncNavigation();
    showCompletion();
    const target = initial && !unratedTotal ? status : title;
    target.tabIndex = -1;
    if (initial && main.getAttribute('aria-busy') === 'true') review.routeTarget = target;
    else focusReviewResult(target);
  }
  async function move(direction, trigger) {
    const position = current.position + direction;
    if (state.busy || position < 0 || position >= total) return;
    const restoreFocus = document.activeElement === trigger;
    state.busy = true;
    syncNavigation();
    navigationError.hidden = true;
    try {
      if (!itemAt(position)) await getBatch(batchStart(position));
      if (isCurrent() && itemAt(position)) show(position);
    } catch (error) {
      if (isCurrent()) showNavigationError(`无法切换文献。${error.message}`);
    } finally {
      state.busy = false;
      syncNavigation();
      if (restoreFocus && document.activeElement === document.body) trigger.focus({ preventScroll: true });
    }
  }
  async function advance() {
    if (!unratedTotal) return;
    // Walk only cached batches. At the first gap let the server locate the next
    // unrated identity in the pinned order, including skipped earlier papers.
    for (let step = 1; step < total; step++) {
      const position = (current.position + step) % total;
      const item = itemAt(position);
      if (!item) {
        const target = await getBatch(position, 'unrated');
        if (target?.found && isCurrent()) show(target.position);
        else showCompletion();
        return;
      }
      if (needsRating(item)) { show(position); return; }
    }
  }
  async function open() {
    state.busy = true;
    syncNavigation();
    status.textContent = '正在读取文献…';
    try {
      const first = await getBatch(0, focusManual ? 'manual' : 'unrated');
      if (!first) return;
      syncAll.hidden = !first.canSync;
      if (total) {
        show(first.position, { initial: true });
        if (focusManual && !first.found && unratedTotal) status.textContent = '当前没有待人工复核文献。';
      } else {
        status.textContent = '';
        list.replaceChildren(el('p', '暂无可评级文献。', 'empty-state'));
      }
      if (!syncAll.hidden) await refreshBatch();
    } catch (error) {
      if (!isCurrent()) return;
      list.replaceChildren(button('重新读取', open));
      status.textContent = error.message;
    } finally {
      state.busy = false;
      syncNavigation();
    }
  }
  await open();
}

async function research(showIntro = true) {
  if (showIntro) main.append(pageIntro('研究方向反馈', '告诉 PaperEcho 最近推荐结果哪里与你的研究需求不一致。'));
  const form = el('section', undefined, 'research-form page-content document-column');
  const input = el('textarea'); input.maxLength = 20000; input.rows = 8; input.value = researchDraft; input.placeholder = '例如：推荐范围偏宽，希望更多关注具有机制验证的纵向研究，减少纯描述性研究。';
  const receipt = el('p', '', 'receipt'); receipt.setAttribute('role', 'status');
  input.addEventListener('input', () => { researchDraft = input.value; researchRequestId = crypto.randomUUID(); });
  const submit = button('提交研究反馈', async () => {
    if (!input.value.trim()) throw new Error('请先描述你的研究需求或推荐质量反馈。');
    input.disabled = true; receipt.textContent = '正在保存，请稍候…';
    try {
      const result = await api('/api/research', { text: input.value, requestId: researchRequestId });
      if (!result.saved) throw new Error('反馈保存未确认，请重试。');
      notice.textContent = '';
      receipt.textContent = result.status === 'processed' || result.status === 'consumed' ? '该反馈已处理，可在规则建议中查看。' : '已保存，等待下一次工作流处理；业务成功后发布待审核建议。';
      viewRules.hidden = !['processed', 'consumed'].includes(result.status);
      input.value = ''; researchDraft = ''; researchRequestId = crypto.randomUUID();
    } catch (error) { receipt.textContent = '提交未完成，输入已保留。'; throw error; } finally { input.disabled = false; }
  }); submit.className = 'primary';
  form.append(label('你的评价', input), el('p', '生成的建议会先进入人工确认，不会直接修改正式规则。', 'meta'), submit, receipt); const viewRules = button('查看规则建议', () => navigate('feedback/rules')); viewRules.hidden = true; form.append(viewRules);
  reviewColumns(form, contextCard('提交后会发生什么', ['反馈立即保存。', '下次每日雷达或研究简报成功后，建议进入规则审核。接受前不会修改正式规则。']));
}
async function suggestions(showIntro = true) {
  if (showIntro) main.append(pageIntro('规则建议审阅'));
  const rows = await api('/api/suggestions');
  if (!rows.length) { empty('目前没有规则建议', '可以先提交研究方向反馈，生成的建议会显示在这里。'); return; }
  const idOf = (item) => item.id || item.suggestion_id;
  decisionReceipts.clear();
  for (const item of rows) if (item.decision_receipt) decisionReceipts.set(idOf(item), item.decision_receipt);
  const pending = (item) => ['pending', 'candidate'].includes(item.status);
  const revisionIssueText = (item) => ({
    missing_rule_before: '改写建议缺少原规则',
    missing_rule_after: '改写建议缺少修改内容',
    missing_rule_before_and_after: '改写建议缺少原规则和修改内容',
    invalid_rule_revision_format: '改写建议的原规则或修改内容无法识别',
  })[item.content_issue];
  const ruleTitle = (item) => {
    const issue = revisionIssueText(item);
    if (issue) return issue;
    const raw = item.rule_text || item.suggested_rule || '';
    const keyword = /^Add (required|optional|negative) search keyword: (.+)$/i.exec(raw);
    if (keyword) return `添加${({ required: '必含', optional: '可选', negative: '排除' })[keyword[1].toLowerCase()]}检索词：${keyword[2]}`;
    const negative = /^Add negative search keyword: (.+)$/i.exec(raw);
    if (negative) return `添加排除检索词：${negative[1]}`;
    const removed = /^Remove search keyword: (.+)$/i.exec(raw);
    if (removed) return `移除检索词：${removed[1]}`;
    return item.content_issue ? '这条旧建议内容不完整，请修改或拒绝。' : raw || '待确认变更';
  };
  const plainReason = value => {
    const text = String(value || '').trim();
    return /\b(?:delta|rule_gap|interest_change|classifier_error|semantic_error|research_value|paper_specific|quality_or_scope|unknown)\b|差值|计算权重|模型置信度|规则指纹|修订\s*ID/i.test(text) ? '' : text;
  };
  const isShort = (text, limit) => text.length <= limit && text.split(/[。！？!?]+/).filter(part => part.trim()).length <= 2;
  const briefReason = (reason, support) => {
    if (reason.startsWith('Proposed ')) return '根据研究方向反馈提出，待确认。';
    if (reason && isShort(reason, 100)) return reason;
    if (!support.length) return reason ? '建议核对现有规则，具体依据可展开查看。' : '';
    const changes = support.map(({ automatic_grade, human_grade }) => /^[ABCD]$/.test(automatic_grade) && /^[ABCD]$/.test(human_grade)
      ? 'ABCD'.indexOf(automatic_grade) - 'ABCD'.indexOf(human_grade) : 0);
    if (changes.every(change => change > 0)) return `${support.length} 篇支持文献获人工提级，现有规则可能低估了这类文献的价值。`;
    if (changes.every(change => change < 0)) return `${support.length} 篇支持文献获人工降级，现有规则可能高估了这类文献的价值。`;
    return `${support.length} 篇文献的评级反馈支持核对这项规则。`;
  };
  const labelEvidence = ({ title, automatic_grade, human_grade }) => {
    if (!/^[ABCD]$/.test(human_grade)) return title || '';
    const grading = `${/^[ABCD]$/.test(automatic_grade) ? `自动 ${automatic_grade} → ` : ''}人工 ${human_grade}`;
    return title ? `${title} · ${grading}` : grading;
  };
  const queue = createReviewQueue(rows, (item) => !pending(item), pending);
  let editing = false; let draft = ''; let message = ''; let messageKind = 'success';
  const workspace = el('section', undefined, 'review-workspace page-content document-column'); workspace.tabIndex = -1; workspace.setAttribute('aria-label', '规则建议审阅工作区');
  const progress = reviewToolbar(workspace, [['1', '接受当前建议'], ['2', '拒绝当前建议'], ['3', '修改当前建议'], ['↑', '返回上一条'], ['↓', '前往下一条']], '编辑建议时快捷键会暂停。');
  const draw = (focus = false) => {
    workspace.replaceChildren();
    const item = rows[queue.index]; const id = idOf(item); const receipt = decisionReceipts.get(id);
    const remaining = pendingRuleCount(rows);
    progress.textContent = `本次已处理 ${rows.length - remaining} / 共 ${rows.length} · 待处理 ${remaining}`;
    if (message) { const state = el('p', message, `queue-receipt ${messageKind}`); state.setAttribute('role', 'status'); workspace.append(state); }
    const card = el('article', undefined, 'focused-card rule-card');
    if (!pending(item) && statusLabels[item.status]) {
      const badges = el('div', undefined, 'badge-row');
      badges.append(el('span', statusLabels[item.status], 'badge'));
      card.append(badges);
    }
    const learning = item.rating_learning;
    const { support = [], counterexamples = [], exceptions, attributions = [] } = learning || {};
    const rule = ruleTitle(item);
    const topic = learning && ({ add_rule: '补充筛选规则', add_downgrade_signal: '降低筛选优先级', revise_rule: '修改筛选规则' })[item.change_type];
    const reason = plainReason(item.rationale);
    const brief = briefReason(reason, support);
    card.append(el('h3', topic || rule));
    if (brief) card.append(el('p', `${learning ? '建议理由（系统推断）' : '建议理由'}：${brief}`));
    if (topic) card.append(el('p', rule));
    const retrievalTarget = ({ 'pubmed_pmc_search.json': 'PubMed 检索条件', 'openalex_search.json': 'OpenAlex 检索条件' })[item.target];
    if (retrievalTarget) card.append(el('p', `目标：${retrievalTarget}`, 'meta'));

    const cautions = [];
    if (counterexamples.length) cautions.push('存在反向证据');
    if (exceptions && !rule.includes(exceptions)) cautions.push('有适用例外');
    if (item.application_boundary && !rule.includes(item.application_boundary)) cautions.push('仅适用于特定范围');
    if (item.risk_level === 'high') cautions.push('采纳风险较高，接受成功后立即写入正式规则');
    if (item.risk) cautions.push(isShort(item.risk, 60) ? item.risk.replace(/[。；]$/, '') : '有潜在误伤风险');
    if (cautions.length) card.append(el('p', `审核提示：${cautions.join('；')}。`, 'meta'));
    if (item.stale_reason) card.append(el('p', '建议依据已变化，需要重新分析。', 'warning'));
    if (pending(item) && item.content_issue && !revisionIssueText(item)) card.append(el('p', '旧建议原文需要核对。请修改为清晰中文，或拒绝。', 'meta'));

    const details = el('details');
    const notes = [...new Set(attributions.map(entry => plainReason(entry.reason)).filter(text => text && text !== reason))];
    if (reason && reason !== brief && !reason.startsWith('Proposed ')) notes.unshift(reason);
    if (notes.length) details.append(el('p', `进一步分析（系统推断）：${notes.join('；')}`));
    for (const [heading, entries] of [['支持文献', support], ['反向证据', counterexamples]]) {
      const labels = entries.map(labelEvidence).filter(Boolean);
      if (!labels.length) continue;
      const list = el('ul');
      for (const label of labels) list.append(el('li', label));
      details.append(el('p', heading), list);
    }
    if (item.application_boundary) details.append(el('p', `适用范围：${item.application_boundary}`));
    if (exceptions) details.append(el('p', `例外：${exceptions}`));
    if (item.risk && !isShort(item.risk, 60)) details.append(el('p', `潜在风险：${item.risk}`));
    if (item.feedback_event_ids?.length) details.append(el('p', `关联研究反馈 ${item.feedback_event_ids.length} 条`));
    const legacyEvidence = !learning && (item.evidence_text_excerpt || (item.evidence_titles || []).join('；'));
    if (legacyEvidence) details.append(el('p', legacyEvidence));
    if (details.children.length) {
      details.prepend(el('summary', '查看支持依据'));
      card.append(details);
    }
    if (receipt?.application_status === 'requires_manual_action' && pending(item)) card.append(el('p', '此前的接受意向未应用。可再次接受以尝试写入，或拒绝。', 'meta'));
    else if (!pending(item)) card.append(el('p', '已处理。', 'meta'));
    if (pending(item) && !item.can_apply && !item.stale_reason) card.append(el('p', revisionIssueText(item) ? '请核对原始反馈。可拒绝此建议。' : '此建议没有可验证的自动写入位置，无法接受；可拒绝。', 'meta'));
    const actions = el('div', undefined, 'actions feedback-actions');
    for (const [action, text] of [['accepted', '接受 1'], ['rejected', '拒绝 2'], ['edit', '修改后接受 3']]) {
      const control = button(text, () => choose(action)); control.disabled = queue.busy || !pending(item) || editing || (action !== 'rejected' && (!item.can_apply || (action === 'accepted' && Boolean(item.content_issue)))); control.setAttribute('aria-pressed', String(item.status === (action === 'edit' ? 'revised' : action))); actions.append(control);
    }
    card.append(actions);
    if (editing) {
      const editor = el('section'); editor.dataset.editor = 'true';
      const input = el('textarea'); input.maxLength = 4000; input.value = draft; input.addEventListener('input', () => { draft = input.value; }); input.disabled = queue.busy;
      const submit = button('提交修改并接受', () => choose('revised')); const cancel = button('取消修改', () => { editing = false; draw(true); }); submit.disabled = cancel.disabled = queue.busy;
      editor.append(label('修改建议内容', input), submit, cancel); card.append(editor);
    }
    workspace.append(card);
    if (!editing) reviewNavigation(workspace, queue, draw, '条');
    if (focus) { if (editing) workspace.querySelector('textarea')?.focus(); else workspace.focus(); }
  };
  const choose = async (action) => {
    const item = rows[queue.index]; if (queue.busy || !pending(item)) return;
    if (action !== 'rejected' && !item.can_apply) { message = '这条建议没有安全的自动写入位置，可拒绝；正式规则未修改。'; messageKind = 'error'; draw(true); return; }
    if (action === 'accepted' && item.content_issue) { message = '这条建议内容异常，请修改为中文或拒绝。'; messageKind = 'error'; draw(true); return; }
    if (action === 'edit') { editing = true; const original = item.rule_text || item.suggested_rule || ''; draft = item.revision?.after ?? (item.content_issue ? (ruleTitle(item).startsWith('这条旧建议') ? '' : ruleTitle(item)) : original); draw(true); return; }
    if (action === 'revised' && !draft.trim()) { message = '请填写修改后的建议内容。'; messageKind = 'error'; draw(true); return; }
    const pendingBefore = rows.filter(pending).length;
    const work = queue.submit(action + (action === 'revised' ? ':' + draft : ''),
      (entry) => api('/api/decision', { id: idOf(entry), decision: action, revisedRule: action === 'revised' ? draft : '', humanApproval: true }),
      (entry, result) => {
        if (['pending', 'candidate', 'accepted', 'rejected', 'revised', 'superseded', 'expired'].includes(result.status)) entry.status = result.status;
        if (pending(entry)) { entry.decision_receipt = result; decisionReceipts.set(idOf(entry), result); }
        else { if (action === 'revised') entry.rule_text = draft; delete entry.decision_receipt; decisionReceipts.delete(idOf(entry)); }
      });
    draw();
    let saved = null;
    try {
      saved = await work;
      if (saved) {
        editing = false;
        const superseded = saved.item.status === 'superseded';
        messageKind = pending(saved.item) || superseded ? 'error' : 'success';
        message = superseded ? '建议依据已变化，未写入正式规则。' : pending(saved.item) ? '处理尚未完成，建议仍在待处理队列，请核对后重试。' : action === 'rejected' ? '已记录：拒绝。' : '已写入正式规则，下一次运行会读取。';
      }
    } catch (error) {
      const explanations = {
        SUGGESTION_CONTENT_INVALID: '建议内容需使用清晰中文，请修改后再提交。',
        FORMAL_RULE_EXACT_MATCH_REQUIRED: '无法在正式规则中唯一定位这条原规则，请核对原文。',
        FORMAL_RULE_REVISION_UNCLEAR: '这条修改建议没有明确写出原规则与新规则。',
        SEARCH_MUTATION_UNCLEAR: '检索词建议缺少明确的操作或词语，请修改后再提交。',
        SEARCH_TERM_EXACT_MATCH_REQUIRED: '无法在当前检索配置中唯一定位该词，请核对。',
        SEARCH_TERM_ALREADY_PRESENT: '该检索词已存在，请核对当前配置。',
        SEARCH_REQUIRED_TERMS_EMPTY: '不能移除最后一组必含检索词。',
        SEARCH_QUERY_CUSTOM_UNVERIFIED: '当前检索式含自定义内容，无法安全自动改写。',
        FORMAL_MUTATION_OWNER_UNVERIFIED: '此类变更没有安全的自动写入位置。',
        NO_FORMAL_RULE_APPLY: '当前运行策略禁止修改正式规则。',
      };
      message = `正式规则未修改：${explanations[error.message] || '请核对建议内容与配置后重试。'}`;
      messageKind = 'error';
    }
    if (!workspace.isConnected) return;
    draw(true);
    const pendingAfter = rows.filter(pending).length;
    if (saved && pendingBefore > 0 && pendingAfter === 0) await showQueueCompletion('rules', workspace);
  };
  bindReview(workspace, 'rules', queue, draw, choose, () => editing); draw();
}
function rssEditor(setting, container, changed = () => {}) {
  let entries = structuredClone(setting.value || []);
  const list = el('div');
  const draw = () => {
    list.replaceChildren();
    return entries.map((entry, index) => {
      const row = el('div', undefined, 'rss-row'); const name = el('input'); name.value = entry.name; name.placeholder = '例如：期刊或机构名称'; const url = el('input'); url.type = 'url'; url.value = entry.url; url.placeholder = '例如：https://example.com/feed.xml'; const enabled = el('input'); enabled.type = 'checkbox'; enabled.checked = entry.enabled;
      const publicationTitle = el('input'); publicationTitle.value = entry.publicationTitle ?? ''; publicationTitle.maxLength = 200; publicationTitle.placeholder = '综合来源可留空';
      name.oninput = () => { entry.name = name.value; }; url.oninput = () => { entry.url = url.value; }; enabled.onchange = () => { entry.enabled = enabled.checked; }; publicationTitle.oninput = () => { entry.publicationTitle = publicationTitle.value; };
      const feed = el('div', undefined, 'setting');
      const venue = el('div', undefined, 'setting');
      const address = el('div', undefined, 'setting rss-url-field');
      alignedField(feed, 'Feed 名称（订阅源显示名称）', name);
      alignedField(venue, '期刊名称 / Publication Title（可选）', publicationTitle);
      alignedField(address, 'RSS URL', url);
      const remove = button('删除该订阅', async () => {
        if (!await confirmWorkbench('删除这条 RSS 订阅？保存本组后生效。')) return;
        entries.splice(index, 1);
        const names = draw();
        changed();
        (names[index] || names.at(-1) || add).focus();
      });
      remove.className = 'danger';
      const actions = el('div', undefined, 'rss-row-actions');
      actions.append(label('启用', enabled), remove);
      row.append(feed, venue, address, actions);
      list.append(row);
      return name;
    });
  };
  const add = button('添加 RSS', () => {
    entries.push({ name: '', url: '', enabled: false });
    const names = draw();
    changed();
    names.at(-1).focus();
  });
  draw(); container.append(list, add);
  return () => structuredClone(entries);
}
const settingGroupNames = { General: '运行方式', Models: '模型与 AI', Sources: '文献数据库', Search: '检索周期', RSS: 'RSS 期刊订阅', 'Ranking / Review': '评审体验', Radar: '每日雷达', Weekly: '研究简报', Integrity: '撤稿与更正监测', Runtime: '运行路径', Notifications: '邮件与提醒', Credentials: '凭据' };
const backendQuerySettings = new Set([
  'pubmed.query', 'pubmed.required', 'pubmed.optional', 'pubmed.negative', 'openalex.query',
  'crossref.query', 'europe_pmc.query', 'arxiv.query', 'semantic_scholar.query',
]);
function alignedField(row, title, input, note) {
  row.classList.add('aligned-field');
  const caption = label(title, input);
  const feedback = el('div', undefined, 'field-feedback');
  row.append(caption, input, feedback);
  if (note) return fieldNote(feedback, input, note);
}
function alignedSettingField(row, entry, input, context = '') {
  return alignedField(row, entry.description, input, settingNoteText(entry, context));
}
function visibleSetting(setting) {
  if (backendQuerySettings.has(setting.id)) return false;
  if (['sources.domain', 'review.master', 'review.batch', 'general.profile', 'weekly.email', 'feedback.enabled', 'zotero.batch'].includes(setting.id)) return false;
  if (setting.category === 'Search') return ['pubmed.days', 'openalex.days'].includes(setting.id);
  return setting.category !== 'Advanced';
}
function currentSettingText(setting) {
  if (setting.id === 'wechat.uid') return setting.configured || setting.value ? '已配置（接收标识已隐藏）' : '未配置';
  if (setting.value === null || setting.value === undefined || setting.value === '') return '未配置';
  const prefix = setting.ownerPresent === false ? '默认值 · ' : '';
  if (setting.type === 'url') { try { return `${prefix || '已配置 · '}${new URL(setting.value).hostname}`; } catch { return prefix ? `${prefix}已提供` : '已配置'; } }
  if (['runtime.projectRoot', 'local.input', 'local.output', 'desktop.zoteroExe', 'translation.model', 'preference.model', 'web.userId'].includes(setting.id)) return `${prefix}${String(setting.value)}`;
  return `${prefix}${['number', 'integer'].includes(setting.type) ? String(setting.value) : '已配置'}`;
}
function settingNoteText(entry, context = '') {
  const range = entry.validation?.min !== undefined || entry.validation?.max !== undefined
    ? `允许范围：${entry.validation.min ?? '不限'}–${entry.validation.max ?? '不限'}` : '';
  return [`当前：${currentSettingText(entry)}`, range, context].filter(Boolean).join(' · ');
}
function settingControl(setting) {
  let input;
  if (setting.id === 'sources.override') {
    input = el('fieldset', undefined, 'setting-options source-options');
    input.setAttribute('aria-label', setting.description);
    const labels = { rss: 'RSS 订阅', pubmed_pmc: 'PubMed / PMC', openalex: 'OpenAlex', crossref: 'Crossref', europe_pmc: 'Europe PMC', arxiv: 'arXiv', semantic_scholar: 'Semantic Scholar' };
    for (const value of setting.validation.values) { const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.value = value; checkbox.checked = (setting.value || []).includes(value); input.append(label(labels[value] || value, checkbox)); }
    Object.defineProperty(input, 'value', { get: () => {
      const selected = new Set([...input.querySelectorAll('input')].filter(entry => entry.checked).map(entry => entry.value));
      const saved = (setting.sourceEntry?.value || setting.value || []).filter(id => selected.delete(id));
      return [...saved, ...selected];
    } });
  } else if (setting.type === 'enum' && setting.validation.values.length <= 5) {
    input = el('fieldset', undefined, 'setting-options'); input.append(el('legend', setting.description)); const name = `option-${crypto.randomUUID()}`;
    for (const value of setting.validation.values) { const radio = el('input'); radio.type = 'radio'; radio.name = name; radio.value = value; radio.checked = value === setting.value; const text = setting.id === 'qq.targetType' ? ({ user: '单聊用户', group: '群聊' })[value] : ({ local: '本地', desktop: '桌面', web: '网页', disabled: '停用', enabled: '启用', strict: '严格', warn: '提醒', off: '关闭', on: '开启', auto: '自动', standard: '标准运行', complete: '完整运行', radar: '每日速览' })[value] || value; input.append(label(text, radio)); }
    Object.defineProperty(input, 'value', { get: () => input.querySelector('input:checked')?.value });
  } else if (setting.type === 'enum') input = select(setting.validation.values.map((value) => [value, value]), setting.value);
  else if (setting.type === 'boolean') { input = el('input'); input.type = 'checkbox'; input.setAttribute('role', 'switch'); input.checked = setting.value === true; }
  else { input = el('input'); input.type = ['integer', 'number'].includes(setting.type) ? 'number' : setting.type === 'email' ? 'email' : setting.type === 'url' ? 'url' : 'text'; input.value = ''; input.dataset.replacement = 'true'; input.placeholder = settingPlaceholder(setting); if (setting.validation.min !== undefined) input.min = setting.validation.min; if (setting.validation.max !== undefined) input.max = setting.validation.max; if (setting.type === 'number') input.step = 'any'; }
  return input;
}
function settingPlaceholder(setting) {
  const exact = {
    'translation.model': '例如：deepseek-flash', 'preference.model': '例如：deepseek-flash',
    'translation.endpoint': '例如：https://api.example.com/v1/chat/completions', 'preference.endpoint': '例如：https://api.example.com/v1/chat/completions',
    'email.recipient': '例如：name@example.com', 'smtp.host': '例如：smtp.example.com', 'smtp.port': '例如：465', 'smtp.user': '例如：name@example.com', 'smtp.from': '默认使用登录邮箱',
    'web.userId': '例如：1234567', 'zotero.batch': '例如：25', 'pubmed.days': '例如：10', 'openalex.days': '例如：10',
    'runtime.projectRoot': '例如：C:\\Research\\PaperEcho', 'local.input': '例如：input', 'local.output': '例如：output', 'desktop.zoteroExe': '例如：C:\\Program Files\\Zotero\\zotero.exe',
    'translation.temperature': '例如：0.1', 'preference.temperature': '例如：0.1', 'translation.timeout': '例如：30000', 'preference.timeout': '例如：30000',
    'review.batch': '例如：20', 'pubmed.limit': '例如：500', 'openalex.page_size': '例如：100', 'weekly.interval': '例如：7',
  };
  return exact[setting.id] || (['integer', 'number'].includes(setting.type) ? '请输入数值' : '请输入内容');
}
function settingValue(setting, input) {
  if (setting.id === 'sources.override') return input.value;
  if (setting.type === 'boolean') return input.checked;
  if (input.dataset.replacement === 'true' && !input.value.trim()) return undefined;
  if (['integer', 'number'].includes(setting.type)) return Number(input.value);
  return input.value;
}
function appendCredentialEditor(section, item, onStatusChange = () => {}, { compact = false, canUpdate = () => true, onBusyChange = () => {}, onDraftChange = () => {} } = {}) {
  const names = { OPENALEX_API_KEY: 'OpenAlex API Key（可选）', PAPERECHO_MODEL_API_KEY: 'API Key', TITLE_TRANSLATION_API_KEY: '智能翻译 API 密钥', PREFERENCE_LEARNING_API_KEY: '智能评审 API 密钥', SEMANTIC_SCHOLAR_API_KEY: 'Semantic Scholar API 密钥', EASYSCHOLAR_SECRET_KEY: '期刊指标密钥', SMTP_PASS: '邮件 SMTP 密码', ZOTERO_API_KEY: 'Zotero Web API Key', QQ_BOT_APP_SECRET: 'QQ 机器人 AppSecret', WXPUSHER_APP_TOKEN: 'WxPusher appToken', WECOM_WEBHOOK_URL: '企业微信群机器人 Webhook', FEISHU_WEBHOOK_URL: '飞书机器人 Webhook', FEISHU_SIGNING_SECRET: '飞书签名密钥（可选；开启签名校验时必填）' };
  if (!item || !Object.hasOwn(names, item.id)) return null;
  const writable = () => item.writable === true && ['local-managed', 'unconfigured'].includes(item.storageClass);
  const row = el('div', undefined, 'setting credential-setting'); row.dataset.credential = item.id;
  const header = el('div', undefined, 'credential-header');
  const title = el(writable() ? 'label' : 'span', names[item.id]);
  const status = el('span', undefined, 'credential-status'); status.setAttribute('role', 'status');
  const showStatus = () => {
    status.textContent = item.storageClass === 'external-managed' ? '由外部环境管理' : !writable() ? '来源无法确认（只读）' : item.configured ? '已配置' : '未配置';
    status.dataset.configured = String(item.configured === true);
  };
  showStatus(); header.append(title, status); row.append(header); section.append(row);
  if (!writable()) { row.append(el('p', item.reason || '请在原配置入口维护并重启；此处不允许写入。', 'field-note')); return row; }
  let editing = !item.configured, busy = false, focusTarget = null;
  const input = el('input'); input.type = 'password'; input.value = ''; input.autocomplete = 'new-password'; input.maxLength = 4096; input.placeholder = '输入新密钥';
  input.id = `field-${crypto.randomUUID()}`; title.htmlFor = input.id;
  input.setAttribute('aria-label', names[item.id]);
  const editor = el('div', undefined, 'credential-editor');
  const sync = () => {
    showStatus();
    if (!writable()) input.value = '';
    editor.hidden = !writable() || !editing && !compact;
    if (compact) { input.readOnly = !editing; input.placeholder = item.configured && !editing ? '密钥已保存' : '输入 API Key'; save.hidden = !editing; }
    configure.hidden = !writable() || editing || !item.configured;
    clear.hidden = !writable() || editing || !item.configured;
    cancel.hidden = !item.configured || !editing;
    save.disabled = busy || !writable() || input.value.length === 0;
    input.disabled = busy;
  };
  const update = async action => {
    if (busy || !writable() || action === 'replace' && !input.value.length) return;
    if (!canUpdate()) throw new Error('请先保存当前服务配置，再修改密钥。');
    if (action === 'clear' && !await confirmWorkbench(`清除 ${item.id}？依赖该凭据的功能可能暂不可用。`)) return;
    busy = true; onBusyChange(true); sync(); let persisted = false;
    try {
      const result = await api('/api/credentials', { id: item.id, action, ...(action === 'replace' ? { value: input.value } : {}) });
      if (result.id !== item.id || !result.savedToFile || !result.currentServiceUpdated || result.status !== (action === 'clear' ? 'cleared' : 'replaced')) throw new Error();
      persisted = true; input.value = '';
      const fresh = (await api('/api/credentials')).find(entry => entry.id === item.id);
      if (!fresh) throw new Error();
      Object.assign(item, fresh);
      if (fresh.configured !== (action === 'replace') || fresh.storageClass !== (action === 'clear' ? 'unconfigured' : 'local-managed') || !fresh.writable) throw new Error();
      editing = !item.configured; await onStatusChange();
      notice.textContent = action === 'clear' ? '已清除此凭据。历史配置未删除。' : '凭据已保存。';
      if (row.isConnected) focusTarget = item.configured ? configure : input;
    } catch (error) {
      const message = persisted ? '写入已返回，但状态刷新未完成；请重新读取后确认，不要重复提交。' : Object.values(errorMessages).includes(error.message) ? error.message : '凭据操作未完成，请检查连接、会话与权限后重试或取消。';
      throw Object.assign(new Error(message), { field: action === 'replace' ? input : undefined });
    } finally { busy = false; onBusyChange(false); sync(); }
  };
  const restoreControls = () => { sync(); if (focusTarget && !busy) { const target = focusTarget; focusTarget = null; target.focus(); } };
  const save = button('保存密钥', () => update('replace')); save.className = 'primary'; save.syncDisabled = restoreControls;
  const cancel = button('取消', () => { input.value = ''; editing = false; sync(); onDraftChange(); focusTarget = configure; }); cancel.syncDisabled = restoreControls;
  const configure = button('修改', () => { input.value = ''; editing = true; sync(); input.focus(); }); configure.setAttribute('aria-label', `修改${names[item.id]}`);
  const clear = button(item.id === 'ZOTERO_API_KEY' ? '清除' : '清除凭据', () => update('clear')); clear.syncDisabled = restoreControls;
  input.oninput = sync;
  const field = el('div', undefined, 'credential-field');
  field.append(input); fieldNote(field, input, '已保存的密钥不会回显。');
  const editActions = el('div', undefined, 'actions credential-actions'); editActions.append(save, cancel);
  editor.append(field, editActions);
  const actions = el('div', undefined, 'actions credential-actions'); actions.append(configure, clear); row.append(editor, actions); sync();
  row.refreshCredential = sync;
  return row;
}
function clearCredentialInputs(scope = document) {
  scope.querySelectorAll('.credential-editor').forEach(editor => {
    editor.querySelectorAll('input').forEach(input => { input.value = ''; input.oninput?.(); });
  });
}
const runtimePaths = {
  local: { title: '本地运行', summary: '不使用 Zotero，直接使用 PaperEcho 本地研究目录。', fit: '适合希望以本地目录作为输入与输出的工作方式。', data: '从配置的 JSON / JSONL 文件或目录读取。', result: '写入配置的本地输出目录；反馈文件可选。', needs: '不需要 Zotero Desktop，也不需要 Zotero Web API 凭据。' },
  desktop: { title: 'Zotero Desktop', summary: '让 PaperEcho 与当前电脑上的 Zotero Desktop 配合工作。', fit: '适合已经安装 Zotero Desktop，并希望使用本机文献库的人。', data: '由既有 Desktop owner 连接本机 Zotero 工作流。', result: '按正式 Desktop owner 写入本机 Zotero 集合与本地报告。', needs: '需要 Zotero Desktop；不需要 Zotero Web API Key。' },
  web: { title: 'Zotero Web', summary: '通过 Zotero 官方 Web API v3 访问个人文库。', fit: '适合不依赖本机 Zotero Desktop，或需要远程访问个人文库的场景。', data: '提供数字 User ID 与写入凭据。', result: '由既有 Web backend owner 完成读取与写入。', needs: '不需要 Zotero Desktop；需要具有个人文库写权限的 API Key。' },
};
const runtimePathFields = {
  local: [{ id: 'local.input', required: true }, { id: 'local.output', required: true }],
  desktop: [{ id: 'desktop.zoteroExe', required: false }],
  web: [{ id: 'web.userId', required: true }],
};
function runtimePathOptions(selected, onChange) {
  const fieldset = el('fieldset', undefined, 'runtime-path-options');
  fieldset.setAttribute('aria-labelledby', 'runtime-path-heading');
  const name = `runtime-path-${crypto.randomUUID()}`;
  for (const [key, path] of Object.entries(runtimePaths)) {
    const input = el('input'); input.type = 'radio'; input.name = name; input.value = key; input.checked = selected === key; input.id = `runtime-${key}-${crypto.randomUUID()}`; input.setAttribute('aria-label', path.title); input.addEventListener('change', () => onChange(key));
    const copy = el('span', undefined, 'runtime-path-copy'); copy.append(el('strong', path.title), el('span', path.summary));
    const card = el('label', undefined, 'runtime-path-card'); card.htmlFor = input.id; card.append(input, copy);
    const details = el('details', undefined, 'runtime-path-details'); details.append(el('summary', '适用场景与说明'));
    for (const text of [path.fit, path.data, path.result, path.needs]) details.append(el('p', text, 'meta'));
    const choice = el('div', undefined, 'runtime-path-choice'); choice.append(card, details); fieldset.append(choice);
  }
  Object.defineProperty(fieldset, 'value', { get: () => fieldset.querySelector('input:checked')?.value });
  return fieldset;
}
const emailResultLabels = { success: '发送成功', failed: '发送失败', pending: '待恢复', none: '尚未发送', busy: '发送中', blocked: '暂时无法发送' };
const emailErrorLabels = { authentication_failed: '认证失败', authorization_failed: '发送权限不可用', destination_unavailable: '目标不可用', rate_limited: '发送频率受限', payload_invalid: '消息不符合平台要求', connection_failed: '连接失败', configuration_invalid: '配置错误', configuration_incomplete: '配置不完整', temporarily_unavailable: '暂时无法发送', test_in_progress: '测试通知正在发送', historical_recovery: '请先核查历史运行的外部操作结果，再发送测试通知' };
function emailDeliveryText(delivery) {
  const time = delivery.at && Number.isFinite(Date.parse(delivery.at)) ? ` · ${new Date(delivery.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}` : '';
  return `最近发送：${emailResultLabels[delivery.status] || '尚未发送'}${delivery.kind === 'test' ? '（测试通知）' : ''}${time}${delivery.error ? ` · ${emailErrorLabels[delivery.error] || '暂时无法发送'}` : ''}`;
}
async function appendLoginStartup(container) {
  if (!window.paperEchoLoginStartup) { container.append(el('p', '登录启动请在桌面应用中设置。', 'meta')); return; }
  const section = el('section', undefined, 'settings-section section login-startup');
  const label = el('label', '登录时启动 PaperEcho');
  const input = el('input'); input.type = 'checkbox'; input.disabled = true;
  label.prepend(input);
  const notice = el('p', '正在读取系统登录项…', 'meta'); notice.setAttribute('role', 'status');
  section.append(label, notice, el('p', '默认关闭，仅在当前用户登录后启动，可随时关闭。', 'meta'));
  container.append(section);
  const messages = {
    LOGIN_STARTUP_APPROVAL_REQUIRED: '系统尚未批准。请在 macOS“系统设置 → 通用 → 登录项”中确认后重新读取。',
    LOGIN_STARTUP_NOT_CONFIRMED: '系统未确认此设置，请检查系统登录项后重试。',
    LOGIN_STARTUP_UNAVAILABLE: '当前运行方式不支持登录启动，请使用安装后的桌面应用。',
    LOGIN_STARTUP_FAILED: '无法读取或修改系统登录项；请检查系统登录项设置。',
  };
  const show = state => {
    input.indeterminate = typeof state.enabled !== 'boolean';
    if (typeof state.enabled === 'boolean') input.checked = state.enabled;
    input.disabled = state.available !== true || state.enabled === undefined;
    notice.textContent = state.error ? (messages[state.error] || '系统登录项设置失败。') : state.enabled ? '系统已确认：登录时启动。' : state.status === 'requires-approval' ? messages.LOGIN_STARTUP_APPROVAL_REQUIRED : '系统已确认：登录时不启动。';
  };
  const refresh = async () => {
    input.disabled = true;
    try { show(await window.paperEchoLoginStartup.status()); }
    catch { show({ error: 'LOGIN_STARTUP_FAILED' }); }
  };
  input.addEventListener('change', async () => {
    const enabled = input.checked; input.disabled = true;
    try { show(await window.paperEchoLoginStartup.set(enabled)); }
    catch { await refresh(); notice.textContent = messages.LOGIN_STARTUP_FAILED; }
  });
  section.append(button('重新读取系统状态', refresh));
  await refresh();
}
async function appendModelSettings(container, data, credentials) {
  const section = el('section', undefined, 'settings-section section model-settings');
  section.append(el('h3', '功能开关')); section.classList.add('ai-toggles');
  const shared = credentials.find(row => row.id === 'PAPERECHO_MODEL_API_KEY');
  const controls = []; const toggleGroup = el('div', undefined, 'ai-toggle-controls'); section.append(toggleGroup);
  for (const [id, title] of [['translation.enabled', '启用智能翻译'], ['preference.enabled', '启用自适应学习']]) {
    const item = data.find(row => row.id === id);
    const label = el('label', title, 'model-toggle'); const input = el('input'); input.type = 'checkbox';
    const master = data.find(row => row.id === 'review.master');
    input.checked = id === 'translation.enabled' ? item?.value === true : item?.value === true && master?.value === true;
    const before = input.checked; label.prepend(input); toggleGroup.append(label); controls.push({ id, input, before });
  }
  const missingHint = () => controls.filter(c => c.input.checked).map(c => {
    const name = c.id === 'translation.enabled' ? 'translation' : 'preference';
    const own = credentials.find(row => row.id === (name === 'translation' ? 'TITLE_TRANSLATION_API_KEY' : 'PREFERENCE_LEARNING_API_KEY'));
    const missing = [!String(data.find(row => row.id === `${name}.model`)?.value || '').trim() && '模型名称', !String(data.find(row => row.id === `${name}.endpoint`)?.value || '').trim() && 'API 地址', !(shared?.effectiveConfigured || (own?.effectiveConfigured ?? own?.configured)) && 'API Key'].filter(Boolean);
    return missing.length ? `${name === 'translation' ? '智能翻译' : '自适应学习'}仍需配置：${missing.join('、')}` : '';
  }).filter(Boolean).join('；');
  const status = el('p', '', 'meta ai-toggle-status'); status.setAttribute('role', 'status');
  section.append(button('保存功能开关', async () => {
    const updates = controls.filter(c => c.input.checked !== c.before).flatMap(c => {
      const rows = [{ id: c.id, value: c.input.checked }];
      if (c.id === 'preference.enabled' && c.input.checked && data.find(row => row.id === 'review.master')?.value !== true) {
        rows.push({ id: 'review.master', value: true });
        // Preserve the effective grade-review state when enabling its shared master.
        if (data.find(row => row.id === 'review.enabled')?.value === true) rows.push({ id: 'review.enabled', value: false });
      }
      return rows;
    });
    if (!updates.length) { status.textContent = '开关未改变。'; return; }
    await api('/api/settings', { updates }, { announce: false, settings:data }); controls.forEach(c => { c.before = c.input.checked; });
    for (const update of updates) { const item = data.find(row => row.id === update.id); if (item) item.value = update.value; }
    status.textContent = `开关已保存，下次工作流生效。${missingHint()}`;
  }), status);
  container.append(section);
  const refreshModel = async () => {
    const [freshData, freshCredentials] = await Promise.all([api('/api/settings'), api('/api/credentials')]);
    for (const row of data) Object.assign(row, freshData.find(item => item.id === row.id));
    for (const row of credentials) Object.assign(row, freshCredentials.find(item => item.id === row.id));
    status.textContent = missingHint();
  };
  section.addEventListener('paperecho:preview-key-saved', () => refreshModel().catch(() => { status.textContent = '配置状态未知，请重新读取。'; }));
  return refreshModel;
}
const sourceSettings = [
  { id: 'openalex', name: 'OpenAlex', category: 'Source APIs', credential: 'OPENALEX_API_KEY', path: 'openalex', docs: 'https://help.openalex.org/api/authentication/', help: '匿名访问仅能获取第一页。免费 Key 支持分页，仍有额度限制。按发表日期检索可能遗漏晚收录论文及旧论文的更新。' },
  { id: 'crossref', name: 'Crossref', category: 'Crossref API', path: 'crossref', docs: 'https://www.crossref.org/documentation/retrieve-metadata/rest-api/', help: '无需 Key。填写联系邮箱可使用限额更高的 Polite 模式，邮箱仅发送给 Crossref。' },
  { id: 'europe_pmc', name: 'Europe PMC', category: 'Europe PMC API', path: 'europe-pmc', docs: 'https://europepmc.org/RestfulWebService', help: '无需 Key。按数据库更新或收录日期查找新记录，可能包含较早发表的文献。' },
  { id: 'arxiv', name: 'arXiv', category: 'arXiv API', path: 'arxiv', docs: 'https://info.arxiv.org/help/api/user-manual.html', help: '无需 Key。多个实例访问时需共同遵守每三秒最多一次请求的限制。按提交日期检索可能遗漏旧论文的新版本。' },
  { id: 'semantic_scholar', name: 'Semantic Scholar', category: 'Semantic Scholar API', credential: 'SEMANTIC_SCHOLAR_API_KEY', path: 'semantic-scholar', docs: 'https://www.semanticscholar.org/product/api', help: 'Key 选填。匿名访问共用限额，注册 Key 后仍有限流。按发表日期检索可能遗漏旧论文的更新。' },
];
let selectedSourceEditor = 'pubmed_pmc';

function appendSourceSettings(body, data, credentials, appendControls, view) {
  const sourceEntry = data.find(row => row.id === 'sources.override');
  const available = sourceSettings.filter(source => data.some(row => row.category === source.category && visibleSetting(row)));
  const editors = new Map();
  let saving = false;
  const persist = async (panel, updates) => {
    if (saving) throw new Error('另一项来源设置正在保存，请稍候。');
    saving = true;
    const focused = document.activeElement;
    panel.inert = true;
    try {
      await api('/api/settings', { updates }, { announce: false, settings:data });
      return updates;
    } finally {
      saving = false; panel.inert = false;
      if (!panel.hidden && panel.contains?.(focused) && document.activeElement === document.body) focused?.focus?.();
    }
  };
  const enabled = id => (sourceEntry?.value || []).includes(id);
  const syncSelectionStatus = () => {
    for (const [id, { panel, status, syncCompact }] of editors) {
      panel.dataset.enabled = String(enabled(id));
      status.textContent = sourceEntry?.available ? enabled(id) ? '已启用' : '未启用' : '状态待确认';
      syncCompact();
    }
  };
  if (sourceEntry?.available) {
    const selection = el('section', undefined, 'settings-section source-enablement');
    selection.append(el('h3', '启用检索来源'));
    const controls = appendControls(selection, [sourceEntry], '检索来源', '保存启用设置', {
      persist: updates => {
        const selected = updates[0].value;
        const flags = available.filter(({ id }) => id === 'openalex' || data.some(row => row.id === `${id}.enabled`))
          .map(({ id }) => ({ id: `${id}.enabled`, value: selected.includes(id) }));
        return persist(selection, [...updates, ...flags]);
      },
      saved: syncSelectionStatus,
    });
    const options = selection.querySelector('.source-options');
    const dirty = el('p', '有未保存修改', 'settings-editor-dirty');
    dirty.setAttribute('role', 'status');
    const sync = () => {
      const settingsChanged = options.value.length !== (sourceEntry.value || []).length || options.value.some(id => !enabled(id));
      dirty.hidden = cancel.hidden = controls.save.hidden = !settingsChanged;
      controls.save.disabled = !settingsChanged;
    };
    const cancel = button('取消修改', () => {
      for (const input of options.querySelectorAll('input')) input.checked = enabled(input.value);
      options.querySelector('input')?.focus();
    });
    controls.actions.buttons.append(cancel, dirty);
    controls.save.syncDisabled = cancel.syncDisabled = sync;
    options.addEventListener('change', () => { controls.actions.clearReceipt(); sync(); });
    sync(); body.append(selection);
  }

  const { picker, compactPicker, panels } = settingsEditorLayout(body, '选择要编辑的来源');
  if (view === 'rss') selectedSourceEditor = 'rss';
  if (view === 'period') selectedSourceEditor = 'pubmed_pmc';
  const refresh = () => {
    for (const [id, { panel, selector, dirty, baseline, controls, cancel, syncCompact }] of editors) {
      panel.hidden = id !== selectedSourceEditor;
      selector.setAttribute('aria-pressed', String(!panel.hidden));
      const changed = [...baseline].some(([field, initial]) => fieldValue(field) !== initial) || controls?.rssChanged();
      dirty.hidden = cancel.hidden = !changed;
      cancel.syncDisabled();
      syncCompact();
    }
  };
  const fieldValue = field => field.type === 'password' ? Boolean(field.value.length)
    : ['checkbox', 'radio'].includes(field.type) ? field.checked : field.validity?.badInput ? null : field.value;
  const add = (id, title, render) => {
    const panel = el('section', undefined, 'settings-section section settings-editor source-editor');
    panel.id = `source-editor-${id}`; panel.dataset.sourceEditor = id;
    const heading = el('h3', title, 'section-header'); heading.id = `source-title-${id}`; heading.tabIndex = -1;
    panel.setAttribute('aria-labelledby', heading.id);
    const { selector, status, dirty, syncCompact } = settingsEditorChoice(picker, compactPicker, panel, title, () => { selectedSourceEditor = id; refresh(); });
    panels.append(panel);
    let credentialBusy = false;
    const cancel = button('取消修改', () => {
      clearCredentialInputs(panel);
      mount();
      notice.textContent = '';
      heading.focus();
      refresh();
    });
    cancel.syncDisabled = () => { cancel.disabled = credentialBusy || saving; };
    const mount = () => {
      panel.replaceChildren(heading);
      const fields = el('div', undefined, 'feature-fields');
      panel.append(fields);
      const baseline = new Map();
      const controls = render(panel, {
        fields,
        persist: updates => persist(panel, updates),
        saved: () => {
          for (const [field] of baseline) if (field.type !== 'password' && !field.disabled) baseline.set(field, fieldValue(field));
          refresh();
        },
        changed: refresh,
        credentialBusy: busy => { credentialBusy = busy; cancel.syncDisabled(); },
      });
      if (id !== 'rss') for (const field of panel.querySelectorAll('input,select,textarea')) baseline.set(field, fieldValue(field));
      editors.set(id, { panel, selector, status, dirty, controls, baseline, cancel, syncCompact });
      controls?.actions.buttons.append(cancel);
    };
    mount();
    const updateDraft = () => {
      editors.get(id).controls?.actions.clearReceipt();
      refresh();
    };
    panel.addEventListener('input', updateDraft);
    panel.addEventListener('change', updateDraft);
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      const details = event.target.closest('details[open]');
      if (details) { details.open = false; details.querySelector('summary').focus(); }
      else (selector.getClientRects?.().length === 0 ? compactPicker : selector).focus();
      event.preventDefault();
    });
  };
  const rss = data.filter(row => row.category === 'RSS' && visibleSetting(row));
  if (rss.length) add('rss', 'RSS 订阅', (panel, options) => appendControls(panel, rss, 'RSS 订阅', '保存本组', options));
  const pubmed = data.filter(row => row.id === 'pubmed.days' && visibleSetting(row));
  if (pubmed.length) add('pubmed_pmc', 'PubMed / PMC', (panel, options) => appendControls(panel, pubmed, 'PubMed / PMC', '保存 PubMed / PMC', options));
  for (const source of available) add(source.id, source.name, (panel, options) => {
    const entries = data.filter(row => (row.category === source.category || source.id === 'openalex' && row.id === 'openalex.days') && row.id !== `${source.id}.enabled` && visibleSetting(row));
    const controls = appendControls(panel, entries, source.name, `保存 ${source.name}`, options);
    if (!controls) return;
    const key = credentials.find(row => row.id === source.credential);
    const result = el('p', '', 'settings-test-state meta'); result.setAttribute('role', 'status');
    const fields = controls.fields;
    const credential = el('div', undefined, 'source-credential');
    if (appendCredentialEditor(credential, key, () => { result.textContent = ''; refresh(); }, {
      onBusyChange: options.credentialBusy, onDraftChange: refresh,
    })) fields.prepend(credential);
    const details = el('details', undefined, 'source-help');
    const link = el('a', source.credential ? '官方 API 与 Key 申请说明' : '官方 API 文档');
    link.href = source.docs; link.target = '_blank'; link.rel = 'noopener noreferrer';
    details.append(el('summary', '使用说明'), el('p', source.help, 'meta'), link);
    fields.append(details);
    const { actions, save } = controls;
    if (source.id === 'crossref') {
      const clear = button('清除联系邮箱', async () => {
        await options.persist([{ id: 'crossref.mailto', value: '' }]);
        controls.syncValue('crossref.mailto', '');
        result.textContent = '';
        notice.textContent = '联系邮箱已清除。';
        refresh();
      });
      clear.formFeedback = actions.feedback;
      fields.append(clear);
    }
    const test = button(`测试 ${source.name} 连接`, async () => {
      result.textContent = '正在测试已保存的配置…';
      save.disabled = true;
      try {
        const response = await api(`/api/sources/${source.path}/test`, {});
        const mode = source.id === 'crossref' ? (response.accessMode === 'polite' ? 'Polite：' : 'Public：')
          : source.id === 'semantic_scholar' ? (response.accessMode === 'key' ? 'Key：' : '匿名：') : '';
        const time = response.checkedAt && source.id === 'openalex' ? ` ${new Date(response.checkedAt).toLocaleString()}` : '';
        result.textContent = `${mode}${response.message}${time}`;
      } catch (error) {
        result.textContent = `连接测试未完成。${error.message}`;
      } finally { save.disabled = false; }
    });
    actions.buttons.prepend(test);
    actions.feedback.prepend(result);
    fields.addEventListener('change', () => { result.textContent = ''; });
    return controls;
  });
  if (!editors.has(selectedSourceEditor)) selectedSourceEditor = editors.keys().next().value;
  syncSelectionStatus();
  refresh();
}

async function appendAutomationSettings(body, data) {
  const registrationText = registration => {
    if (registration?.state === 'registered') return `系统任务已注册：北京时间 ${registration.time || '15:00'} 自动运行，退出工作台后仍有效。`;
    if (registration?.state === 'paused') return '自动化配置已保留，系统定时执行尚未启用。请重新保存自动化设置。';
    if (registration?.state === 'disabled' && registration.enabled === false && registration.taskPresent === false) return '系统自动化已关闭，任务已注销。';
    const reasons = { SCHEDULER_MODE_UNSUPPORTED: '当前本地运行模式不支持系统自动化，请在运行路径中配置 Zotero Desktop 或 Web。', SCHEDULER_LAUNCHCTL_FAILED: '无法连接 macOS 任务服务，请在当前用户桌面会话中重试。', SCHEDULER_PATH_UNSAFE: '任务路径权限不符合安全要求。', SCHEDULER_REGISTER_UNCONFIRMED: 'macOS 未确认任务注册，请检查系统状态后重试。', SCHEDULER_PREVIEW_ONLY: '当前为模拟预览，不会创建系统任务。', SCHEDULER_HOST_TIMEZONE_REQUIRED: '当前 macOS 时区不受支持，需使用 Asia/Shanghai 时区。', SCHEDULER_PREFLIGHT_BLOCKED: '配置或运行状态未通过安全检查。', SCHEDULER_GUI_SESSION_REQUIRED: '需要在当前用户的桌面会话中启动。', SCHEDULER_TASK_RUNNING: '任务正在执行，请完成后重新保存。', SCHEDULER_PACKAGED_LAYOUT_REQUIRED: '当前启动方式不支持系统任务，请使用安装后的桌面应用。' };
    return `${registration?.state === 'failed' ? '系统任务注册失败。' : '系统任务注册尚未确认。'}${reasons[registration?.code] || '请检查配置后重新保存，或重新启动应用。'}`;
  };
  const taskStatus = el('p', '正在核对系统任务…', 'meta'); taskStatus.setAttribute('aria-live', 'polite');
  const card = el('section', undefined, 'settings-section automation-settings');
  card.append(el('h3', '总体任务与调度'));
  for (const [id, title, description] of [
    ['radar.enabled', '每日雷达', '在研究简报间隔期间运行每日检索。'],
    ['weekly.interval', '研究简报', '按设定间隔汇总文献。'],
    ['integrity.enabled', '撤稿检测', '运行时检查文献的撤稿与更正状态。'],
    ['scheduler.time', '自动执行时间', '北京时间（Asia/Shanghai），每日雷达与研究简报共用。'],
  ]) {
    const entry = data.find(item => item.id === id);
    const row = el('div', undefined, 'automation-row setting'); row.dataset.setting = id;
    const controlId = `automation-${id.replaceAll('.', '-')}`;
    const titleLabel = el('label', title); titleLabel.htmlFor = controlId;
    row.append(titleLabel, el('p', description, 'automation-description meta'));
    const controls = el('div', undefined, 'automation-controls');
    row.append(controls); card.append(row);
    if (!entry?.available) { controls.append(el('p', '配置暂不可用，请稍后重试。', 'field-error')); continue; }
    const input = ['weekly.interval', 'scheduler.time'].includes(id) ? el('input') : settingControl(entry);
    input.id = controlId;
    const field = el('div', undefined, 'automation-field');
    const valueRow = el('div', undefined, 'automation-value');
    const fieldFeedback = el('div', undefined, 'field-feedback');
    field.append(valueRow, fieldFeedback);
    valueRow.append(input);
    let hint;
    if (id === 'weekly.interval') {
      input.type = 'number'; input.min = entry.validation.min; input.max = entry.validation.max;
      input.step = '1'; input.required = true; input.value = entry.value;
      const unit = el('span', '天'); unit.id = `${controlId}-unit`; valueRow.append(unit);
      input.setAttribute('aria-describedby', unit.id);
      hint = fieldNote(fieldFeedback, input, entry.enabled === false
        ? '已停用，保存新间隔后启用。'
        : `允许范围：${input.min}–${input.max} 天`);
    } else if (id === 'scheduler.time') {
      input.type = 'time'; input.step = '60'; input.required = true; input.value = entry.value;
    }
    const feedback = el('div', undefined, 'automation-feedback');
    const save = button('保存', async () => {
      const value = id === 'scheduler.time' ? input.value : id === 'weekly.interval' ? Number(input.value) : input.checked;
      if (id === 'scheduler.time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        throw Object.assign(new Error('请输入有效的 HH:mm 时间。'), { field: input });
      }
      if (id === 'weekly.interval' && (!input.value.trim() || !Number.isInteger(value) || value < Number(input.min) || value > Number(input.max))) {
        throw Object.assign(new Error(`请输入 ${input.min}–${input.max} 之间的正整数天数。`), { field: input });
      }
      save.textContent = '保存中…';
      try {
        const result = await api('/api/settings', { id, value }, { announce: false, settings:data });
        entry.value = value;
        if (hint) { entry.enabled = true; hint.textContent = `允许范围：${input.min}–${input.max} 天`; }
        taskStatus.textContent = registrationText(result.scheduling);
        notice.textContent = `${title}配置已保存。`;
      } finally { save.textContent = '保存'; }
    });
    save.formFeedback = feedback;
    controls.append(field, save, feedback);
  }
  taskStatus.classList.add('automation-status');
  card.append(taskStatus);
  body.append(card);
  try { taskStatus.textContent = registrationText((await api('/api/schedule-status')).registration); }
  catch { taskStatus.textContent = '系统任务注册状态未知，请重新读取。'; }
}

async function settings(group = settingsGroup, view = settingsView) {
  clearCredentialInputs();
  settingsGroup = Object.hasOwn(settingViews, group) ? group : 'common';
  const requestedChannel = settingsGroup === 'connections' && notificationChannelIds.includes(view) ? view : null;
  settingsView = requestedChannel ? 'notifications' : view;
  main.append(pageIntro(settingGroups.find(([key]) => key === settingsGroup)[1], settingsGroup === 'review' ? '智能翻译与自适应学习共用一个模型服务。' : undefined));
  if (settingsGroup === 'common') await appendLoginStartup(main);
  const [data, credentials] = await Promise.all([api('/api/settings'), api('/api/credentials')]);
  const groupPath = { common: 'general', review: 'models', runtime: 'runtime', automation: 'automation', connections: 'connections' }[settingsGroup];
  const hasContent = ([key, , categories]) => ['ai', 'path'].includes(key) || (key === 'credentials' ? credentials.length > 0 : categories.some((category) => data.some((entry) => entry.category === category && visibleSetting(entry) && (category !== 'Models' || entry.id.startsWith(`${key}.`)))));
  const views = settingViews[settingsGroup].filter(hasContent);
  if (settingsGroup !== 'common' && !views.some(([key]) => key === settingsView)) settingsView = views[0]?.[0] || settingViews[settingsGroup][0][0];
  if (settingsGroup !== 'common' && views.length > 1) main.append(tertiaryNav('设置任务', views.map(([key, title]) => [key, title]), settingsView, `settings/${groupPath}`));
  const body = el('div', undefined, 'settings-body page-content');
  main.append(body);
  if (settingsGroup === 'automation') {
    await appendAutomationSettings(body, data);
    return;
  }
  const appendSettingsControls = (container, entries, saveName, saveLabel = '保存本组', options = {}) => {
    container.classList.add('settings-form-grid');
    const saves = [];
    let unavailable = 0;
    for (const entry of entries) {
      const rowContainer = options.fields || container;
      const description = ({ 'pubmed.days': 'PubMed / PMC 检索天数', 'openalex.days': 'OpenAlex 检索天数',
        'sources.override': '选择参与工作流的来源' })[entry.id] || entry.description.replace(/translation/g, '智能翻译').replace(/preference/g, '自适应学习').replace(/owner/g, '配置服务').replace(/workflow/g, '工作流').replace(/Weekly/g, '研究简报');
      const setting = { ...entry, sourceEntry: entry, description };
      const row = el('div', undefined, 'setting');
      if (!setting.available) { unavailable += 1; continue; }
      if (setting.readOnly) { row.append(el('p', `${setting.description}：${setting.value}（只读）`)); rowContainer.append(row); continue; }
      if (setting.type === 'rss') {
        const read = rssEditor(setting, row, options.changed);
        saves.push({ setting, read, input: row, row }); rowContainer.append(row); continue;
      }
      const input = settingControl(setting);
      if (setting.synthetic) input.addEventListener('change', () => { setting.changed = true; });
      if (input.className.includes('setting-options')) row.append(input);
      else if (setting.type === 'boolean') {
        const state = el('p', '', 'meta');
        setting.syncSwitchStatus = () => {
          const saved = setting.value === true;
          state.textContent = options.compactSwitches ? input.checked !== saved ? '未保存' : '' : saved ? '当前已开启' : '当前已关闭';
        };
        if (options.compactSwitches) {
          state.setAttribute('role', 'status');
          input.addEventListener('change', setting.syncSwitchStatus);
        }
        setting.syncSwitchStatus();
        row.append(label(setting.description, input), state);
      } else if (options.fields) setting.currentValue = alignedSettingField(row, setting, input);
      else {
        row.append(label(`${setting.description}（留空不变）`, input));
        setting.currentValue = fieldNote(row, input, settingNoteText(setting));
      }
      saves.push({ setting, input, row, read: () => settingValue(setting, input) });
      rowContainer.append(row);
    }
    if (options.fields && saves.some(({ input }) => input.dataset.replacement === 'true')) {
      options.fields.append(el('p', '留空保留当前值。', 'meta source-form-note'));
    }
    for (const [id, triggerId, expected] of [
      ['semantic_scholar.page_size', 'semantic_scholar.search_mode', 'search'],
      ['arxiv.update_id_limit', 'arxiv.update_checks_enabled', true],
    ]) {
      const field = saves.find(item => item.setting.id === id);
      const trigger = saves.find(item => item.setting.id === triggerId);
      if (!field || !trigger) continue;
      const sync = () => { field.input.disabled = field.row.hidden = trigger.read() !== expected; };
      trigger.input.addEventListener('change', sync);
      sync();
    }
    const rssChanged = entry => JSON.stringify(entry.read()) !== JSON.stringify(entry.setting.sourceEntry.value || []);
    if (unavailable) container.append(el('p', '当前配置未提供此组的部分常用字段；已有值仍由原配置维护。', 'meta'));
    if (!saves.length) return;
    const actions = settingsActionRow();
    const save = button(saveLabel, async () => {
      const values = saves.flatMap(entry => {
        const { input, setting } = entry;
        if (input.disabled) return [];
        const fields = setting.type === 'rss' ? input.querySelectorAll('input') : [input];
        for (const field of fields) if (field.checkValidity?.() === false) {
          throw Object.assign(new Error('请按字段要求输入有效值，原设置未改变。'), { field });
        }
        const value = entry.read();
        if (value === undefined || setting.synthetic && !setting.changed) return [];
        if (setting.type === 'rss' && !rssChanged(entry)) return [];
        return (setting.writeIds || [setting.id]).map(id => [id, value]);
      });
      if (!values.length) { notice.textContent = '没有需要修改的设置。留空字段保持原值。'; return; }
      const updates = values.map(([id, value]) => ({ id, value }));
      const committed = options.persist
        ? await options.persist(updates)
        : (await api('/api/settings', { updates }, { announce: false, settings:data }), updates);
      for (const entry of saves) {
        const submitted = updates.find(update => update.id === entry.setting.id);
        if (!submitted && !(entry.setting.writeIds || []).some(id => updates.some(update => update.id === id))) continue;
        const value = submitted ? submitted.value : entry.read();
        if (['rss', 'enum', 'list'].includes(entry.setting.type)) entry.setting.sourceEntry.value = value;
        if (entry.setting.type === 'boolean') { entry.setting.value = entry.input.checked; entry.setting.sourceEntry.value = entry.input.checked; entry.setting.syncSwitchStatus?.(); }
        else if (value !== undefined && entry.input.dataset?.replacement === 'true') { entry.setting.value = value; entry.setting.sourceEntry.value = value; entry.input.value = ''; if (entry.setting.currentValue) entry.setting.currentValue.textContent = settingNoteText(entry.setting); }
      }
      options.saved?.(committed);
      notice.textContent = `“${saveName}”已保存，下次运行生效。`;
    });
    save.className = 'primary'; save.formFeedback = actions.feedback;
    actions.buttons.append(save); container.append(actions.root);
    return {
      actions, save, fields: options.fields,
      rssChanged: () => saves.some(entry => entry.setting.type === 'rss' && rssChanged(entry)),
      syncValue(id, value) {
        const entry = saves.find(row => row.setting.id === id);
        if (!entry) return;
        entry.setting.value = entry.setting.sourceEntry.value = value;
        entry.input.value = '';
        if (entry.setting.currentValue) entry.setting.currentValue.textContent = settingNoteText(entry.setting);
      },
    };
  };
  const active = (views.find(([key]) => key === settingsView) || settingViews[settingsGroup][0]);
  if (settingsGroup === 'review') {
    body.classList.add('ai-workspace');
    const refreshModel = await appendModelSettings(body, data, credentials);
    await appendAiService(body, data, refreshModel, credentials); return;
  }
  if (settingsGroup === 'runtime') {
    const section = el('section', undefined, 'settings-section runtime-settings');
    const heading = el('h3', '选择运行路径', 'section-header');
    heading.id = 'runtime-path-heading';
    section.append(heading, el('p', '三种路径互斥；只显示当前路径需要的设置。固定启动入口仍会校验路径一致性。', 'meta'));
    const mode = data.find((entry) => entry.id === 'runtime.mode');
    if (!mode?.available) { section.append(el('p', '当前配置尚未提供运行路径字段。', 'empty-state')); body.append(section); return; }
    let selectedMode = mode.value || mode.effectiveValue;
    const current = el('p', `当前运行路径：${runtimePaths[mode.value || mode.effectiveValue]?.title || '未配置'}${mode.ownerPresent === false ? '（当前启动路径；统一配置尚未保存）' : ''}`, 'runtime-current');
    const options = runtimePathOptions(selectedMode, (value) => { clearCredentialInputs(section); selectedMode = value; current.textContent = `正在配置：${runtimePaths[value].title}（尚未保存）`; current.className = 'runtime-current unsaved'; sync(); }); section.append(options, current);
    const panels = {}; const records = []; const readinessFor = {}; let save;
    for (const pathName of Object.keys(runtimePathFields)) {
      const panel = el('div', undefined, 'runtime-path-panel'); panel.dataset.path = pathName;
      panel.append(el('h4', pathName === 'web' ? 'Zotero Web 配置' : `${runtimePaths[pathName].title} · 当前路径配置`));
      if (pathName === 'web') panel.append(el('p', 'Zotero 官方接口固定使用 https://api.zotero.org，并由 PaperEcho 通过 API v3 请求；无需手工填写 API 地址或版本。', 'meta'));
      const specs = runtimePathFields[pathName];
      const runtimeReadiness = () => { const missingRequired = specs.filter((spec) => spec.required && !String(data.find((item) => item.id === spec.id)?.value || '').trim()).map((spec) => data.find((item) => item.id === spec.id)?.description || spec.id); if (pathName === 'local') return missingRequired.length ? `尚未完成配置：缺少${missingRequired.join('、')}。` : '基础配置完整；路径可读写性将在运行前检查。'; if (pathName === 'desktop') return '无需额外必填配置；Zotero Desktop 与 CLI bridge 将在运行前检测。'; if (!credentials.find((item) => item.id === 'ZOTERO_API_KEY')?.configured) missingRequired.push('Zotero Web API Key'); return missingRequired.length ? `基础配置：不完整。缺少：${missingRequired.join('、')}。连接状态：运行前检测尚未执行。` : '基础配置：完整。连接状态：运行前检测尚未执行。'; };
      readinessFor[pathName] = runtimeReadiness;
      const readiness = el('p', runtimeReadiness(), 'runtime-readiness'); panel.append(readiness);
      for (const spec of specs) {
        const id = spec.id; const entry = data.find((item) => item.id === id);
        if (!entry?.available) continue;
        const input = settingControl(entry); const row = el('div', undefined, 'setting'); let currentValue = null;
        if (spec.required && !String(entry.value || '').trim()) input.required = true;
        row.append(label(`${entry.description}${spec.required ? '（必填）' : '（选填）'}`, input));
        const hint = id === 'web.userId' ? 'Zotero 数字 User ID，PaperEcho 的 Web 路径使用个人文库' : '留空保留当前值';
        currentValue = fieldNote(row, input, settingNoteText(entry, hint));
        panel.append(row); records.push({ pathName, entry, input, currentValue, required: spec.required, row });
      }
      if (pathName === 'web') {
        appendCredentialEditor(panel, credentials.find((item) => item.id === 'ZOTERO_API_KEY'), () => { readiness.textContent = runtimeReadiness(); });
        panel.append(el('p', 'PaperEcho 需要一个对个人 Zotero 文库具有写入权限的 API Key；权限由 Zotero 管理，不在此处手工填写。', 'meta'));
      }
      panels[pathName] = panel; section.append(panel);
    }
    const workspace = el('div', undefined, 'runtime-shared-panel'); workspace.append(el('h4', 'PaperEcho 本地工作区'), el('p', '这是 PaperEcho 用于保存运行状态、索引与报告的本地目录，不是 Zotero Web API 配置。留空时沿用当前运行根目录。', 'meta'));
    const projectEntry = data.find((item) => item.id === 'runtime.projectRoot');
    if (projectEntry?.available) { const input = settingControl(projectEntry); const row = el('div', undefined, 'setting'); row.append(label(`${projectEntry.description}（选填）`, input)); const currentValue = fieldNote(row, input, settingNoteText(projectEntry, '留空保留当前值')); workspace.append(row); records.push({ pathName: 'shared', entry: projectEntry, input, currentValue, required: false, row }); }
    section.append(workspace);
    function sync() { for (const [name, panel] of Object.entries(panels)) panel.hidden = name !== selectedMode; workspace.hidden = selectedMode === 'local'; if (save) save.textContent = selectedMode === 'web' ? '保存 Zotero Web 配置' : '保存运行路径'; }
    sync();
    const actions = el('div', undefined, 'actions group-save section-actions'); save = button('', async () => { const selected = options.value; if (!selected) throw new Error('请先选择一种运行路径。'); const selectedRecords = records.filter((entry) => entry.pathName === selected || entry.pathName === 'shared' && selected !== 'local'); const updates = [{ id: 'runtime.mode', value: selected }]; for (const record of selectedRecords) { const value = settingValue(record.entry, record.input); if (record.required && value === undefined && !String(record.entry.value || '').trim()) throw Object.assign(new Error(`请先填写${record.entry.description}，原设置未改变。`), { field: record.input }); if (record.input.checkValidity?.() === false) throw Object.assign(new Error('请按字段要求输入有效值，原设置未改变。'), { field: record.input }); if (value !== undefined) updates.push({ id: record.entry.id, value }); } await api('/api/settings', { updates }, { settings:data }); mode.value = selected; mode.ownerPresent = true; current.textContent = `当前运行路径：${runtimePaths[selected].title}`; current.className = 'runtime-current'; for (const record of selectedRecords) { const value = settingValue(record.entry, record.input); record.entry.ownerPresent = true; if (value !== undefined) { record.entry.value = value; if (record.input.dataset?.replacement === 'true') record.input.value = ''; } if (record.currentValue) record.currentValue.textContent = settingNoteText(record.entry, record.entry.id === 'web.userId' ? 'Zotero 数字 User ID，PaperEcho 的 Web 路径使用个人文库' : '留空保留当前值'); } panels[selected].querySelector('.runtime-readiness').textContent = readinessFor[selected](); notice.textContent = selected === 'web' ? 'Zotero Web 配置已保存；下次运行生效。连接状态仍由运行前检测确认。' : '“运行路径”已保存，下次运行生效；连接与路径可用性仍由运行前检查确认。'; }); save.className = 'primary'; actions.append(save); section.append(actions); sync(); body.append(section); return;
  }
  if (settingsGroup === 'connections' && settingsView === 'notifications') {
    const preferences = el('section', undefined, 'settings-section notification-preferences');
    preferences.append(el('h3', '通知发送时机'));
    const preferenceLabels = { 'notification.radar': '每日雷达通知', 'notification.weekly': '研究简报通知' };
    const preferenceEntries = data.filter(entry => entry.id.startsWith('notification.')).map(entry => ({
      ...entry, description: preferenceLabels[entry.id] || entry.description,
    }));
    appendSettingsControls(preferences, preferenceEntries, '通知偏好', '保存通知偏好', { compactSwitches: true });
    body.append(preferences);
    const { channels } = await api('/api/notifications');
    const names = { email: 'Email', qq: 'QQ', wechat: '微信', feishu: '飞书', wecom: '企业微信' };
    const readinessLabels = { configured: '配置完整', incomplete: '配置不完整', invalid: '配置错误' };
    const { picker, compactPicker, panels } = settingsEditorLayout(body, '选择通知渠道');
    const editors = new Map();
    if (channels.some(channel => channel.id === requestedChannel)) selectedNotificationChannel = requestedChannel;
    if (!channels.some(channel => channel.id === selectedNotificationChannel)) selectedNotificationChannel = channels[0]?.id;
    const showSelectedChannel = () => {
      for (const [id, { panel, selector, syncCompact }] of editors) {
        panel.hidden = id !== selectedNotificationChannel;
        selector.setAttribute('aria-pressed', String(!panel.hidden));
        syncCompact();
      }
    };
    for (const channel of channels) {
      const name = names[channel.id] || channel.displayName;
      const panel = el('section', undefined, 'settings-section section settings-editor channel-editor');
      panel.dataset.channel = channel.id; panel.id = `channel-editor-${channel.id}`;
      const title = el('h3', `${name}通知设置`); title.id = `channel-title-${channel.id}`;
      panel.setAttribute('aria-labelledby', title.id);
      const { selector, status, dirty, syncCompact } = settingsEditorChoice(picker, compactPicker, panel, name, () => {
        selectedNotificationChannel = channel.id;
        if (notificationChannelIds.includes(parseRoute(location.hash).settingsView)) {
          window.history?.replaceState(null, '', `#settings/connections/${channel.id}`);
        }
        showSelectedChannel();
      });
      editors.set(channel.id, { panel, selector, syncCompact });
      panels.append(panel);
      function mountChannel() {
        panel.replaceChildren(title);
        const enable = el('input');
        enable.type = 'checkbox'; enable.checked = channel.enabled; enable.setAttribute('role', 'switch');
        const toggle = el('div', undefined, 'setting feature-toggle channel-enable');
        const toggleLabel = label(`启用 ${name} 通知`, enable);
        toggle.append(toggleLabel); panel.append(toggle);

        const fields = el('div', undefined, 'feature-fields channel-fields'); fields.id = `channel-fields-${channel.id}`;
        enable.setAttribute('aria-controls', fields.id);
        const credentialRegion = el('div', undefined, 'channel-credentials');
        const credentialRows = [];
        let credentialBusy = false, working = false;
        const refresh = async () => {
          const next = (await api('/api/notifications')).channels.find(entry => entry.id === channel.id);
          if (!next) throw new Error('设置已提交，但渠道状态未能读取，请重新读取后确认。');
          Object.assign(channel, next);
          sync();
        };
        for (const credential of (channel.credentials || [channel.credential]).filter(Boolean)) {
          const row = appendCredentialEditor(credentialRegion, credential, refresh, {
            onBusyChange: busy => { credentialBusy = busy; sync(); },
            onDraftChange: sync,
          });
          if (row) credentialRows.push(row);
        }
        if (credentialRows.length) fields.append(credentialRegion);
        const records = [];
        const initial = new Map();
        for (const entry of data.filter(entry => entry.category === 'Notifications' && entry.id !== `${channel.id}.enabled` && (channel.id === 'email' ? entry.id.startsWith('email.') || entry.id.startsWith('smtp.') : entry.id.startsWith(channel.id + '.')))) {
          if (!entry.available) continue;
          const row = el('div', undefined, 'setting');
          if (entry.readOnly) { row.append(el('p', `${entry.description}：${currentSettingText(entry)}（只读）`)); fields.append(row); continue; }
          const input = settingControl(entry);
          const context = entry.id === 'qq.targetId' ? '填写机器人对应的用户或群 OpenID。'
            : entry.id === 'wechat.uid' ? '请先在微信端绑定并激活 WxPusher。' : '';
          let note;
          if (input.className.includes('setting-options')) row.append(input);
          else if (entry.type === 'boolean') row.append(label(entry.description, input));
          else note = alignedSettingField(row, entry, input, context);
          fields.append(row); records.push({ entry, input, note, context });
          initial.set(input, settingValue(entry, input));
        }
        panel.append(fields);
        const actions = settingsActionRow();
        const testState = el('p', '', 'settings-test-state notification-test-state meta'); testState.setAttribute('role', 'status');
        const recent = el('p', '', 'meta delivery-status');
        actions.feedback.append(testState, recent);
        panel.append(actions.root);
        const runAction = async action => {
          if (working || credentialBusy) return;
          working = true; sync();
          try { await action(); }
          finally { working = false; sync(); }
        };
        let requestId = crypto.randomUUID();
        const test = button('发送测试通知', () => runAction(async () => {
          testState.textContent = '正在发送测试通知…';
          let result;
          try {
            result = await api('/api/notifications/test', { channel: channel.id, requestId });
          } catch (error) {
            testState.textContent = error.message;
            return;
          }
          testState.textContent = result.status === 'success' && channel.id !== 'email' ? '平台 API 已接受消息；请在目标端确认。' : emailErrorLabels[result.error] || emailResultLabels[result.status] || '暂时无法发送';
          try {
            await refresh();
            if (result.status === 'success') requestId = crypto.randomUUID();
          } catch { testState.textContent += ' · 渠道状态未刷新。'; }
        }));
        const cancel = button('取消修改', () => {
          clearCredentialInputs(panel);
          mountChannel().focus();
        });
        const save = button('保存设置', () => runAction(async () => {
          const updates = (enable.checked ? records : []).flatMap(({ entry, input }) => {
            if (input.checkValidity?.() === false) throw Object.assign(new Error('请按字段要求输入有效值，原设置未改变。'), { field: input });
            const value = settingValue(entry, input); return value === undefined ? [] : [{ id: entry.id, value }];
          });
          const enableId = `${channel.id}.enabled`;
          if (enable.checked !== channel.enabled) updates.push({ id: enableId, value: enable.checked });
          if (updates.length) await api('/api/settings', { updates }, { announce: false, settings:data });
          await refresh();
          const enableEntry = data.find(entry => entry.id === enableId);
          if (enableEntry) enableEntry.value = channel.enabled;
          for (const { entry, input, note, context } of records) {
            const update = updates.find(item => item.id === entry.id);
            if (!update) continue;
            entry.value = update.value;
            if (input.dataset.replacement === 'true') input.value = '';
            if (note) note.textContent = settingNoteText(entry, context);
            initial.set(input, settingValue(entry, input));
          }
          notice.textContent = `${name}通知设置已保存。`;
        }));
        save.className = 'primary'; save.formFeedback = actions.feedback;
        actions.buttons.append(test, save, cancel);
        function sync() {
          const enableChanged = channel.enabled !== enable.checked;
          const hasKeyDraft = credentialRows.some(row => row.querySelector('input')?.value);
          const hasDraft = enableChanged || hasKeyDraft || records.some(({ entry, input }) => settingValue(entry, input) !== initial.get(input));
          status.textContent = `${channel.enabled ? '已启用' : '未启用'} · ${readinessLabels[channel.readiness] || '配置不完整'}`;
          dirty.hidden = cancel.hidden = !hasDraft;
          fields.hidden = !enable.checked; panel.dataset.enabled = String(enable.checked);
          enable.setAttribute('aria-expanded', String(enable.checked));
          enable.disabled = working; credentialRegion.inert = working;
          for (const { input } of records) input.disabled = working;
          save.hidden = !enable.checked && !enableChanged;
          save.disabled = cancel.disabled = working || credentialBusy;
          test.hidden = !enable.checked && channel.readiness !== 'configured';
          test.disabled = working || credentialBusy || channel.readiness !== 'configured';
          testState.hidden = test.hidden;
          recent.textContent = channel.lastDelivery?.status && channel.lastDelivery.status !== 'none' ? emailDeliveryText(channel.lastDelivery) : '';
          recent.hidden = !enable.checked;
          syncCompact();
        }
        const updateDraft = () => { actions.clearReceipt(); sync(); };
        enable.addEventListener('change', updateDraft);
        save.syncDisabled = test.syncDisabled = sync;
        panel.oninput = panel.onchange = updateDraft;
        sync();
        return enable;
      }
      mountChannel();
    }
    showSelectedChannel();

    return;
  }
  if (settingsGroup === 'common') {
    appendSourceSettings(body, data, credentials, appendSettingsControls, settingsView);
    return;
  }
  for (const category of active[2]) {
    const title = settingGroupNames[category];
    const section = el('section', undefined, 'settings-section section');
    section.append(el('h3', title, 'section-header'));
    const entries = data.filter(entry => entry.category === category && visibleSetting(entry));
    appendSettingsControls(section, entries, title);
    if (category === 'Credentials') {
      section.append(el('p', '凭据是敏感操作，仍需逐项明确替换或清除；原值永不回显。', 'meta'));
      for (const item of credentials.filter((entry) => !['PAPERECHO_MODEL_API_KEY', 'ZOTERO_API_KEY', 'TITLE_TRANSLATION_API_KEY', 'PREFERENCE_LEARNING_API_KEY'].includes(entry.id))) appendCredentialEditor(section, item);
      section.append(el('p', '已配置不代表连接成功。OpenAlex 与 Semantic Scholar 可在文献数据库页测试连接；其他凭据连接测试尚未开放。', 'muted'));
    }
    if (entries.length || category === 'Credentials') body.append(section);
  }
}
async function setup() {
  const [state, entries] = await Promise.all([api('/api/setup'), api('/api/settings')]); setupState = state;
  const titles = ['欢迎使用', '确认本地工作空间', '基础配置', '服务凭据', '本地检查与摘要'];
  const section = el('section', undefined, 'settings-section setup-wizard'); section.dataset.step = setupStep;
  section.append(pageIntro(titles[setupStep], `第 ${setupStep + 1} / 5 步 · 配置保存在本机，可返回修改或下次继续。`));
  const actions = el('div', undefined, 'wizard-actions');
  const go = async step => { setupStep = step; await render(); window.scrollTo?.(0, 0); main.focus({ preventScroll: true }); };
  if (setupStep === 0) {
    section.append(el('p', 'PaperEcho 在本机运行。向导不会自动检索、调用 AI、写入 Zotero、发送通知或创建计划任务。'), el('p', '已有配置和研究历史会保留；可选服务可以稍后在 Settings 中配置。'));
    await appendLoginStartup(section);
  } else if (setupStep === 1) {
    section.append(contextCard('已选定的数据位置', [`部署模式：${{ installed: '安装模式（程序与数据分离）', portable: '可携带模式', dev: '开发模式' }[state.roots.layout] || state.roots.layout}`, `用户数据目录：${state.roots.userDataRoot}`, `缓存目录：${state.roots.cacheRoot}`]), el('p', '数据目录由启动时的路径契约确定。此处仅确认，不迁移数据，也不切换到其它工作空间。'));
    if (window.paperEchoFirstRun) {
      const availability = await window.paperEchoFirstRun.status();
      if (availability.available) {
        const notice = el('p', '首次空白配置可选择其他空目录；保存后必须重新启动。', 'meta'); notice.setAttribute('role', 'status');
        const choose = button('选择数据目录…', async () => {
          let pending = false;
          const controls = [...document.querySelectorAll('button,input,select,textarea')].map(node => [node, node.disabled]);
          controls.forEach(([node]) => { node.disabled = true; });
          try {
            const result = await window.paperEchoFirstRun.choose();
            if (['restarting', 'restart-required'].includes(result.status)) {
              pending = true;
              notice.textContent = result.status === 'restarting' ? '位置已保存，正在重新启动。新进程确认目录后才可继续。' : '位置已保存，但尚未重新启动。请关闭并重新打开 PaperEcho；不要在当前窗口继续配置。';
              document.querySelectorAll('button,input,select,textarea,a').forEach(node => { if ('disabled' in node) node.disabled = true; else node.setAttribute('aria-disabled', 'true'); });
              return;
            }
            notice.textContent = result.status === 'cancelled' ? '已取消，数据位置未改变。' : `目录未切换：${errorMessages[result.error] || '请选择独立、可写的空目录，或保留默认位置。'}`;
          } catch { pending = true; section.replaceChildren(el('h2', '需要重新启动'), el('p', '未确认重新启动。请关闭并重新打开 PaperEcho，核对实际数据位置；不要重复保存。')); }
          finally { if (!pending) controls.forEach(([node, disabled]) => { node.disabled = disabled; }); }
        });
        section.append(choose, notice);
      }
    }
  } else if (setupStep === 2) {
    const form = el('form', undefined, 'settings-subgroup');
    const saved = id => setupDraft.has(id) ? setupDraft.get(id) : entries.find(x => x.id === id)?.value;
    const mode = select([['', '请选择运行路径'], ...Object.entries(runtimePaths).map(([id, value]) => [id, value.title])], saved('runtime.mode')); mode.required = true; mode.dataset.setupField = 'runtime.mode';
    form.append(label('运行路径（必需）', mode));
    const panel = el('div'); const controls = new Map();
    const sync = () => {
      panel.replaceChildren(); controls.clear();
      const selected = mode.value;
      if (!selected) return;
      panel.append(el('p', runtimePaths[selected].summary), el('p', runtimePaths[selected].needs, 'meta'));
      for (const spec of runtimePathFields[selected]) {
        const entry = entries.find(x => x.id === spec.id); const input = settingControl(entry);
        input.value = saved(spec.id) ?? ''; input.required = spec.required; input.dataset.setupField = spec.id;
        input.addEventListener('input', () => setupDraft.set(spec.id, input.value));
        panel.append(label(`${entry.description}${spec.required ? '（必需）' : '（可选）'}`, input)); controls.set(spec.id, input);
      }
    };
    mode.addEventListener('change', () => { setupDraft.set('runtime.mode', mode.value); sync(); }); sync(); form.append(panel);
    const save = button('保存基础配置并继续', async () => {
      if (!form.reportValidity()) return;
      const updates = [{ id: 'runtime.mode', value: mode.value }];
      for (const [id, input] of controls) if (input.value.trim()) updates.push({ id, value: input.value.trim() });
      await api('/api/settings', { updates }, { settings:entries }); setupDraft.clear();
      notice.textContent = '基础配置已保存；运行路径将在下次启动时采用，当前检查读取已保存配置。';
      await go(3);
    });
    form.addEventListener('submit', event => { event.preventDefault(); save.click(); });
    form.append(save); section.append(form);
  } else if (setupStep === 3) {
    section.append(el('p', '密钥原值永不回显，也不会请求外部服务验证。可稍后配置；缺少运行必需凭据时，完成页仍会显示“仍需配置”。'));
    const credentials = await api('/api/credentials');
    const ids = [];
    if (entries.find(x => x.id === 'runtime.mode')?.value === 'web') ids.unshift('ZOTERO_API_KEY');
    for (const id of ids) appendCredentialEditor(section, credentials.find(x => x.id === id));
    const refresh = await appendModelSettings(section, entries, credentials);
    await appendAiService(section, entries, refresh, credentials);
  } else {
    section.append(el('h3', state.canRun ? '本地检查通过' : '仍需配置，尚不能正式运行'), el('p', '仅进行了本地配置与环境检查；密钥、网络连接及真实外部服务尚未验证。'), el('p', state.persisted ? '基础配置已持久保存。' : '基础配置尚未保存。'));
    section.append(contextCard('已保存配置摘要', [`运行路径：${runtimePaths[state.mode]?.title || '仍需选择'}`, `用户数据目录：${state.roots.userDataRoot}`, `当前服务路径：${runtimePaths[state.roots.activeMode]?.title || '未选择'}`]));
    if (state.mode && state.mode !== state.roots.activeMode) section.append(el('p', '已保存的新运行路径将在下次启动时采用；此处检查读取已保存配置。', 'meta'));
    const checkGroups = el('div', undefined, 'setup-check-groups'); section.append(checkGroups);
    for (const [title, values] of [['必需项目', state.requiredMissing], ['可选或稍后配置', state.optionalMissing]]) {
      const group = el('section'); group.append(el('h4', title)); const list = el('ul');
      const names = { 'Stage5 recipient': '通知收件人', 'real LLM credentials': 'AI 服务凭据', 'local.input': '本地输入文件或目录', 'local.outputRoot': '本地结果目录', ZOTERO_API_KEY: 'Zotero Web 凭据', ZOTERO_USER_ID: 'Zotero 用户 ID' };
      for (const item of values) list.append(el('li', `${names[item.name] || item.name}：${item.purpose || ''}。${title === '必需项目' ? '请返回基础配置或在设置中补充后重新检查。' : '可稍后在设置中配置。'}`));
      if (!values.length) list.append(el('li', '无未完成项目')); group.append(list); checkGroups.append(group);
    }
    const checks = { production_entry: '工作流程序', local_input: '本地输入', local_output_root: '本地结果目录', local_feedback: '本地反馈文件', project_output_root: '研究结果目录', zotero_desktop: 'Zotero Desktop', desktop_cli_bridge: 'Zotero 连接组件', zotero_web_api: 'Zotero Web 配置（尚未连接）', smtp: '邮件配置' };
    for (const item of state.readiness) section.append(el('p', `${checks[item.name] || '本地环境项目'}：${item.status === 'ready' ? '通过' : '仍需检查'}`, 'meta'));
    actions.append(button('重新检查', () => go(4)), button(state.canRun ? '完成并进入 Control Center' : '进入 Control Center 继续设置', () => navigate('home')));
  }
  if (setupStep > 0) actions.prepend(button('上一步', () => go(setupStep - 1)));
  if ([0, 1, 3].includes(setupStep)) actions.append(button(setupStep === 3 ? '继续本地检查（可跳过凭据）' : '下一步', () => go(setupStep + 1)));
  if (setupStep < 4) actions.append(button('稍后继续', () => navigate('home')));
  section.append(actions); main.replaceChildren(section);
}
async function drawPage() {
  disposeManualRunView(); disposeManualRunView = () => {};
  clearCredentialInputs();
  dismissCompletionModal?.();
  document.body.classList.toggle('ai-settings-view', page === 'settings' && settingsGroup === 'review');
  document.body.classList.toggle('workbench-view', !(page === 'settings' && settingsGroup === 'review'));
  main.dataset.workbenchPage = page;
  activeReview = null; main.setAttribute('aria-busy', 'true'); main.replaceChildren(el('p', '正在读取当前工作空间…', 'loading'));
  document.querySelector('#page-title').textContent = pageNames[page];
  document.querySelectorAll('[data-page]').forEach((node) => { node.disabled = true; node.setAttribute('aria-current', node.dataset.page === (page === 'run' ? 'home' : page) ? 'page' : 'false'); });
  document.querySelectorAll('[data-nav-group]').forEach((group) => { group.querySelector('.secondary-nav').hidden = group.dataset.navGroup !== page; });
  document.querySelectorAll('[data-nav-route]').forEach((node) => {
    const [, section] = node.dataset.navRoute.split('/');
    const active = page === 'feedback' ? section === feedbackView : page === 'settings' ? section === ({ common: 'general', review: 'models', runtime: 'runtime', automation: 'automation', connections: 'connections' }[settingsGroup]) : false;
    node.setAttribute('aria-current', active ? 'page' : 'false');
  });
  try { await ({ home, weekly, feedback, settings, system, setup })[page](); }
  catch { notice.dataset.kind = 'error'; notice.textContent = '无法读取当前页面，请检查本地服务后重试。'; empty('页面暂不可用', '没有更改你的数据。'); main.append(button('重新读取', render)); }
  finally { main.querySelector('.loading')?.remove(); main.setAttribute('aria-busy', 'false'); document.querySelectorAll('[data-page]').forEach((node) => { node.disabled = false; }); }
}
function render() {
  currentRender ||= drawPage().finally(() => { currentRender = null; });
  return currentRender;
}
function navigate(route) { if (main.getAttribute('aria-busy') === 'true' || activeReview?.queue.busy) return; location.hash = route; }
function parseRoute(hash) {
  const [next, section, task] = String(hash || '').replace(/^#/, '').split('/');
  const state = { page: Object.hasOwn(pageNames, next) ? next : 'home', feedbackView: 'rating', settingsGroup: 'common', settingsView: 'databases', systemView: 'health' };
  if (state.page === 'system' && ['update', 'support'].includes(section)) state.systemView = section;
  if (state.page === 'feedback') {
    if (section === 'research') state.feedbackView = 'research';
    else if (['rules', 'suggestions'].includes(section)) state.feedbackView = 'rules';
  }
  if (state.page === 'settings') {
    if (section === 'automation' && task === 'plan') { state.page = 'home'; return state; }
    const groups = { general: 'common', common: 'common', models: 'review', review: 'review', runtime: 'runtime', automation: 'automation', connections: 'connections' };
    state.settingsGroup = groups[section] || 'common';
    const fallback = { common: 'databases', review: 'ai', runtime: 'path', automation: 'radar', connections: 'notifications' }[state.settingsGroup];
    if (state.settingsGroup === 'automation') { state.settingsView = 'radar'; return state; }
    state.settingsView = settingViews[state.settingsGroup].some(([key]) => key === task) || state.settingsGroup === 'connections' && notificationChannelIds.includes(task) ? task : fallback;
  }
  return state;
}
function route() {
  if (location.hash === '#run') { manualRunExpanded = true; location.replace('#home'); return; }
  if (location.hash === '#content' && main.dataset.workbenchPage) { main.focus(); return; }
  return activateRoute(location.hash, ++navigationRevision);
}
async function activateRoute(hash, revision) {
  // Page renderers share the workspace and read the current route while loading.
  // Wait for the current render before applying only the most recent navigation.
  if (currentRender) await currentRender;
  if (revision !== navigationRevision) return;
  ({ page, feedbackView, settingsGroup, settingsView, systemView } = parseRoute(hash));
  notice.textContent = ''; setNavigationOpen(false);
  await render();
  if (revision !== navigationRevision) return;
  if (activeReview?.routeTarget) focusReviewResult(activeReview.routeTarget);
  else {
    window.scrollTo?.(0, 0);
    (activeReview?.workspace || main).focus({ preventScroll: true });
  }
  focusSettingTarget();
}
const defaultRoutes = { feedback: 'feedback/rating/normal', settings: 'settings/general/databases' };
document.querySelector('.skip-link')?.addEventListener('click', event => {
  event.preventDefault();
  main.focus();
});
document.querySelectorAll('[data-page]').forEach((node) => node.addEventListener('click', () => navigate(defaultRoutes[node.dataset.page] || node.dataset.page)));
document.querySelectorAll('[data-nav-route]').forEach((node) => node.addEventListener('click', () => navigate(node.dataset.navRoute)));
function setNavigationOpen(open) {
  const sidebar = document.querySelector('#sidebar');
  sidebar.dataset.open = String(open);
  document.querySelector('#menu-toggle').setAttribute('aria-expanded', String(open));
  document.querySelector('#navigation-backdrop').hidden = !open;
  document.querySelector('.workspace').inert = open;
}
function closeNavigation() {
  setNavigationOpen(false);
  document.querySelector('#menu-toggle').focus();
}
document.querySelector('#menu-toggle').addEventListener('click', () => {
  const sidebar = document.querySelector('#sidebar');
  setNavigationOpen(true);
  (sidebar.querySelector('[data-page][aria-current="page"]:not([disabled])')
    || document.querySelector('#navigation-close')).focus();
});
document.querySelector('#navigation-close').addEventListener('click', closeNavigation);
document.querySelector('#navigation-backdrop').addEventListener('click', closeNavigation);
window.matchMedia?.('(max-width: 760px)').addEventListener?.('change', ({ matches }) => {
  if (matches || document.querySelector('#sidebar').dataset.open !== 'true') return;
  setNavigationOpen(false);
  if (document.activeElement === document.querySelector('#navigation-close')) document.querySelector('#content').focus();
});
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.key !== 'Escape' || document.querySelector('#sidebar').dataset.open !== 'true' || dismissCompletionModal) return;
  event.preventDefault();
  closeNavigation();
});
window.addEventListener('hashchange', route);
window.addEventListener('paperecho:preview-configuration-saved', () => refreshConfigurationDiagnostics());
window.addEventListener('pagehide', () => clearCredentialInputs());
window.addEventListener('pageshow', () => clearCredentialInputs());
if (/^en(?:-|$)/i.test(window.navigator?.language)) {
  const footer = document.querySelector('.sidebar-footer');
  footer.lang = 'en';
  for (const text of footer.querySelectorAll('[data-text-en]')) text.textContent = text.dataset.textEn;
  const link = footer.querySelector('[data-label-en]');
  link.setAttribute('aria-label', link.dataset.labelEn);
}
api('/api/session').then(async session => {
  csrf = session.token;
  const build = await loadApplicationBuild();
  document.querySelector('#app-version').textContent = build.version ? `PaperEcho ${applicationVersionLabel(build)}` : 'PaperEcho';
  setupState = await api('/api/setup');
  if (setupState.needsSetup) history.replaceState(null, '', '#setup');
  if (setupState.restoreRequired || setupState.recoveryRequired) history.replaceState(null, '', '#system');
  return route();
}).catch(() => { main.replaceChildren(); empty('无法连接本地服务', '请确认 Control Center 正在运行，然后刷新页面。'); main.setAttribute('aria-busy', 'false'); });
