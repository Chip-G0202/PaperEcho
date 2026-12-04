import { crossrefContactValid } from './crossref_request_policy.mjs';
import { automationSetting, automationEnabled, schedulerConfig } from './automation_schedule_policy.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { readBoundedBytes, writeAtomicJson, withAtomicJsonLock } from './atomic_json.mjs';
import { assertActiveConfigContract, validateRunnerConfigObject } from '../runner/config_loader.mjs';
import { buildPubMedQueryFromKeywordGroups, loadSourceSelectionConfig } from './literature_config.mjs';
import { readApplicationConfig, applicationConfigPath, APPLICATION_SCHEMA_VERSION, DOMAIN_SECTIONS, isValidRssPublicationTitle } from './application_config.mjs';
import { sanitizeSourceUrl } from '../stage1/source_state.mjs';
import { migrateApplicationConfig, upgradeNotificationConfig, upgradeNotificationChannelsConfig, upgradeOutboundChannelsConfig } from './application_config_migration.mjs';
import { isValidSmtpHost } from '../stage5/email_sender.mjs';
import { resolveRuntimePaths } from './runtime_config.mjs';
import { acquireCoreAdmission } from './core_maintenance.mjs';
import { releaseRunLease } from '../recovery/operation_ledger.mjs';

const INITIAL_OWNER_VALUES = Object.freeze({
  'title_translation.config.json': { enabled: true },
  'preference_learning.config.json': {},
  'review-workflow-rules.json': { llm_review: { enabled: true, grade_review_enabled: true, preference_learning_enabled: false } },
});

const OWNER_PATH_ENV = Object.freeze({
  'title_translation.config.json': 'TITLE_TRANSLATION_CONFIG_PATH',
  'preference_learning.config.json': 'PREFERENCE_LEARNING_CONFIG_PATH',
});

function initialConfiguration(example) {
  const candidate = structuredClone(example);
  for (const section of ['sources', 'rss', 'pubmed', 'openalex', 'review']) delete candidate[section]?.description;
  if (candidate.review?.feedback_learning) {
    // The previous relative-feedback explanations belong in the reference, not the saved settings.
    const { enabled } = candidate.review.feedback_learning;
    candidate.review.feedback_learning = { enabled };
  }
  for (const [section, fields] of [
    ['desktop', ['zoteroExe']], ['web', ['userId']], ['local', ['input', 'outputRoot']],
  ]) for (const field of fields) if (candidate[section]?.[field] === null) delete candidate[section][field];
  return candidate;
}

const definitions = [];
function setting(id, category, file, key, type, description, validation = {}) {
  definitions.push({ id, category, file, key, type, description, validation, secret: false, advanced: category === 'Advanced', reload: 'next_run' });
}
setting('preference.enabled', 'Models', 'review-workflow-rules.json', 'llm_review.preference_learning_enabled', 'boolean', '启用自适应学习');
setting('review.master', 'Models', 'review-workflow-rules.json', 'llm_review.enabled', 'boolean', '启用智能评审总开关');
setting('translation.enabled', 'Models', 'title_translation.config.json', 'enabled', 'boolean', '启用智能翻译');
for (const [capability, file] of [['translation', 'title_translation.config.json'], ['preference', 'preference_learning.config.json']]) {
  setting(`${capability}.model`, 'Models', file, 'model', 'string', `${capability} 模型名称`, { maxLength: 200 });
  setting(`${capability}.endpoint`, 'Models', file, 'endpoint', 'url', `${capability} API 地址`);
  setting(`${capability}.temperature`, 'Models', file, 'temperature', 'number', '采样温度', { min: 0, max: 2 });
  for (const [key, type, title, rules] of [['top_p', 'number', 'Top P', { min: 0, max: 1 }], ['stream', 'boolean', '流式响应', {}], ['thinking', 'boolean', '思考模式', {}], ['max_retries', 'integer', '最大重试次数', { min: 0, max: 20 }]]) setting(`${capability}.${key}`, 'Models', file, key, type, title, rules);
  setting(`${capability}.timeout`, 'Advanced', file, 'timeout_ms', 'integer', '请求超时（毫秒）', { min: 1000, max: 600000 });
}
setting('ai.api_version', 'Models', 'title_translation.config.json', 'shared_service.api_version', 'enum', 'Anthropic API 版本', { values: ['2023-06-01', '2026-10-21'] });
setting('ai.provider', 'Models', 'title_translation.config.json', 'shared_service.provider', 'enum', '服务提供商', { values: ['compatible', 'openai', 'anthropic'] });
setting('ai.credential_service', 'Models', 'title_translation.config.json', 'shared_service.credential_service', 'string', '凭据服务绑定', { maxLength: 2200 });
setting('ai.enabled', 'Models', 'title_translation.config.json', 'shared_service.enabled', 'boolean', '确认使用统一 AI 服务');
for (const [key, type, title, rules] of [
  ['endpoint', 'url', 'API 服务地址', {}], ['model', 'string', '模型名称', { maxLength: 200 }],
  ['temperature', 'number', '采样温度', { min: 0, max: 2 }], ['timeout_ms', 'integer', '请求超时（毫秒）', { min: 1000, max: 120000 }], ['top_p', 'number', 'Top P', { min: 0, max: 1 }], ['stream', 'boolean', '流式响应', {}], ['thinking', 'boolean', '思考模式', {}], ['max_retries', 'integer', '最大重试次数', { min: 0, max: 20 }],
]) setting(`ai.${key}`, 'Models', 'title_translation.config.json', `shared_service.${key}`, type, title, rules);
setting('sources.domain', 'Sources', 'source_selection.json', 'research_domain', 'enum', '研究领域', { values: ['biomedical', 'non_biomedical_stem', 'education_social_science', 'mixed_biomedical_technical', 'unknown'] });
setting('sources.override', 'Sources', 'source_selection.json', 'override_enabled_sources', 'list', '显式检索源', { values: ['rss', 'pubmed_pmc', 'openalex', 'semantic_scholar', 'crossref', 'europe_pmc', 'arxiv'] });
for (const group of ['required', 'optional', 'negative']) setting(`pubmed.${group}`, 'Search', 'pubmed_pmc_search.json', `keyword_groups.${group}`, 'keywords', `${group} 检索词（修改后由现有 owner 生成检索式）`);
for (const name of ['pubmed', 'openalex']) {
  const file = name === 'pubmed' ? 'pubmed_pmc_search.json' : 'openalex_search.json';
  setting(`${name}.query`, name === 'openalex' ? 'Source APIs' : 'Search', file, 'query', 'string', `${name} 检索式`, { maxLength: 10000 });
  setting(`${name}.days`, 'Search', file, 'days_back', 'integer', '检索天数', { min: 1, max: 366 });
}
setting('pubmed.limit', 'Search', 'pubmed_pmc_search.json', 'retmax', 'integer', '最大记录数', { min: 1, max: 10000 });
setting('openalex.enabled', 'Source APIs', 'openalex_search.json', 'enabled', 'boolean', '启用 OpenAlex');
setting('openalex.page_size', 'Source APIs', 'openalex_search.json', 'per_page', 'integer', '每页记录数', { min: 1, max: 100 });
setting('openalex.request_budget', 'Source APIs', 'source_selection.json', 'retrieval.openalex.request_budget', 'integer', '每次请求上限（含重试）', { min:1, max:100 });
setting('openalex.max_pages', 'Source APIs', 'openalex_search.json', 'max_pages', 'integer', '每次分页上限', { min:1, max:100 });
setting('openalex.max_results', 'Source APIs', 'openalex_search.json', 'max_results', 'integer', '每次结果上限', { min:1, max:10000 });
setting('openalex.overlap_days', 'Source APIs', 'openalex_search.json', 'overlap_days', 'integer', '增量重叠天数', { min:1, max:30 });
for (const [name, key, type, title, validation] of [
  ['enabled','enabled','boolean','启用 Crossref',{}],
  ['query','query','string','Crossref 相关性查询（不等价布尔检索）',{maxLength:10000}],
  ['mailto','mailto','email','联系邮箱（可选，用于 Polite 模式）',{maxLength:254}],
  ['page_size','per_page','integer','每页记录数',{min:1,max:100}],
  ['request_budget','request_budget','integer','每次请求上限（含重试）',{min:1,max:100}],
  ['max_pages','max_pages','integer','每次分页上限',{min:1,max:100}],
  ['max_results','max_results','integer','每次结果上限',{min:1,max:10000}],
  ['days_back','days_back','integer','首次 index 发现窗口（天）',{min:1,max:366}],
  ['overlap_days','overlap_days','integer','index 重叠窗口（天）',{min:1,max:30}],
]) setting(`crossref.${name}`, 'Crossref API', 'source_selection.json', `retrieval.crossref.${key}`, type, title, validation);
for (const [name,key,type,title,validation] of [
  ['enabled','enabled','boolean','启用 Europe PMC',{}],
  ['query','query','string','Europe PMC 检索式（留空使用既有研究检索词）',{maxLength:10000}],
  ['page_size','per_page','integer','每页记录数',{min:1,max:100}],
  ['request_budget','request_budget','integer','每次请求上限（含重试）',{min:1,max:100}],
  ['max_pages','max_pages','integer','每次分页上限',{min:1,max:100}],
  ['max_results','max_results','integer','每次结果上限',{min:1,max:10000}],
  ['days_back','days_back','integer','首次数据库更新发现窗口（天）',{min:1,max:366}],
  ['overlap_days','overlap_days','integer','更新重叠窗口（天）',{min:1,max:30}],
  ['include_preprints','include_preprints','boolean','包含预印本',{}],
]) setting(`europe_pmc.${name}`,'Europe PMC API','source_selection.json',`retrieval.europe_pmc.${key}`,type,title,validation);
for(const [name,key,type,title,validation] of [
  ['enabled','enabled','boolean','启用 arXiv',{}],
  ['query','query','string','arXiv 研究词（普通词/AND/OR/NOT，留空复用研究词）',{maxLength:10000}],
  ['page_size','per_page','integer','每页记录数',{min:1,max:100}],
  ['request_budget','request_budget','integer','每次请求上限（含重试与更新检查）',{min:1,max:100}],
  ['max_pages','max_pages','integer','每次页数上限（含更新检查）',{min:1,max:100}],
  ['max_results','max_results','integer','每次结果上限',{min:1,max:10000}],
  ['days_back','days_back','integer','首次提交回看天数',{min:1,max:366}],
  ['overlap_days','overlap_days','integer','提交窗口重叠天数',{min:1,max:30}],
  ['update_checks_enabled','update_checks_enabled','boolean','有界检查已知论文及最新更新',{}],
  ['update_id_limit','update_id_limit','integer','每次轮查已知论文数量',{min:1,max:25}],
])setting(`arxiv.${name}`,'arXiv API','source_selection.json',`retrieval.arxiv.${key}`,type,title,validation);
for(const [name,key,type,title,validation] of [
  ['enabled','enabled','boolean','启用 Semantic Scholar',{}],
  ['query','query','string','Semantic Scholar 检索词（留空复用现有研究词）',{maxLength:10000}],
  ['search_mode','search_mode','enum','检索方式',{values:['bulk','search']}],
  ['page_size','per_page','integer','search 每页数量（bulk 每页由服务端决定）',{min:1,max:100}],
  ['request_budget','request_budget','integer','每次 HTTP 请求上限（含重试）',{min:1,max:100}],
  ['max_pages','max_pages','integer','每次页数上限',{min:1,max:100}],
  ['max_results','max_results','integer','每次结果上限',{min:1,max:10000}],
  ['days_back','days_back','integer','首次发表日期回看天数',{min:1,max:366}],
  ['overlap_days','overlap_days','integer','发表日期重叠窗口天数',{min:1,max:30}],
])setting(`semantic_scholar.${name}`,'Semantic Scholar API','source_selection.json',`retrieval.semantic_scholar.${key}`,type,title,validation);
setting('rss.sources', 'RSS', 'rss_sources.json', 'sources', 'rss', 'RSS 来源列表');
for (const [id, key, type, description, validation] of [
  ['review.enabled', 'llm_review.grade_review_enabled', 'boolean', '启用等级复审'],
  ['review.batch', 'llm_review.batch_size', 'integer', '复审批大小', { min: 1, max: 200 }],
  ['feedback.enabled', 'feedback_learning.enabled', 'boolean', '启用反馈学习'],
]) setting(id, 'Ranking / Review', 'review-workflow-rules.json', key, type, description, validation);
for (const [id, category, key, type, description, validation] of [
  ['general.profile', 'General', 'profile', 'enum', '运行配置', { values: ['standard', 'complete', 'radar'] }],
  ['radar.enabled', 'Radar', 'common.radar.enabled', 'boolean', '启用每日雷达'],
  ['scheduler.time', 'Weekly', 'scheduler.time', 'string', '自动执行时间', { pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', maxLength: 5 }],
  ['weekly.interval', 'Weekly', 'weekly.intervalDays', 'integer', '研究简报间隔', { min: 1, max: 366 }],
  ['integrity.enabled', 'Integrity', 'common.integrity.enabled', 'boolean', '监测撤稿与更正状态'],
  ['email.enabled', 'Notifications', 'common.email.enabled', 'boolean', '启用邮箱通知'],
  ['qq.enabled', 'Notifications', 'common.notifications.channels.qq.enabled', 'boolean', '启用 QQ 通知'],
  ['qq.appId', 'Notifications', 'common.notifications.channels.qq.appId', 'string', '机器人 AppID', { maxLength: 200 }],
  ['qq.targetType', 'Notifications', 'common.notifications.channels.qq.targetType', 'enum', '发送目标类型', { values: ['user', 'group'] }],
  ['qq.targetId', 'Notifications', 'common.notifications.channels.qq.targetId', 'string', '目标 OpenID', { maxLength: 200 }],
  ['wechat.enabled', 'Notifications', 'common.notifications.channels.wechat.enabled', 'boolean', '启用微信通知'],
  ['feishu.enabled', 'Notifications', 'common.notifications.channels.feishu.enabled', 'boolean', '启用飞书通知'],
  ['wecom.enabled', 'Notifications', 'common.notifications.channels.wecom.enabled', 'boolean', '启用企业微信群机器人通知'],
  ['wechat.uid', 'Notifications', 'common.notifications.channels.wechat.uid', 'string', 'WxPusher 接收用户 UID（留空不变）', { maxLength: 132, pattern: '^UID_[A-Za-z0-9]+$' }],
  ['email.recipient', 'Notifications', 'common.email.recipient', 'email', '收件人'],
  ['smtp.host', 'Notifications', 'common.email.smtp.host', 'string', 'SMTP 主机', { maxLength: 253 }],
  ['smtp.port', 'Notifications', 'common.email.smtp.port', 'integer', 'SMTP 端口', { min: 1, max: 65535 }],
  ['smtp.secure', 'Notifications', 'common.email.smtp.secure', 'boolean', 'SMTP TLS'],
  ['smtp.user', 'Notifications', 'common.email.smtp.user', 'string', 'SMTP 用户名', { maxLength: 254 }],
  ['smtp.from', 'Notifications', 'common.email.smtp.from', 'email', '发件人（默认使用登录邮箱）'],
  ['notification.radar', 'Notifications', 'common.notifications.radar.enabled', 'boolean', 'Daily Radar 推荐通知'],
  ['notification.weekly', 'Notifications', 'common.notifications.weekly.enabled', 'boolean', '周报完成通知'],
  ['notification.failure', 'Notifications', 'common.notifications.failure.enabled', 'boolean', '运行失败时通知'],
  ['notification.health', 'Notifications', 'common.notifications.health.enabled', 'boolean', '运行健康状态提醒'],
  ['runtime.mode', 'Runtime', 'mode', 'enum', '运行路径', { values: ['local', 'desktop', 'web'] }],
  ['runtime.projectRoot', 'Runtime', 'common.projectRoot', 'string', '项目根目录', { maxLength: 2000 }],
  ['local.input', 'Runtime', 'local.input', 'string', '本地输入目录', { maxLength: 2000 }],
  ['local.output', 'Runtime', 'local.outputRoot', 'string', '本地输出目录', { maxLength: 2000 }],
  ['desktop.zoteroExe', 'Runtime', 'desktop.zoteroExe', 'string', 'Zotero Desktop 程序路径', { maxLength: 2000 }],
  ['web.userId', 'Runtime', 'web.userId', 'string', 'Zotero User ID', { pattern: '^\\d+$' }],
  ['web.apiBase', 'Advanced', 'web.apiBase', 'url', 'Zotero Web API 地址（测试/开发覆盖）'],
  ['zotero.batch', 'Zotero', 'desktop.writebackBatchSize', 'integer', 'Zotero 写入批大小', { min: 1, max: 50 }],
]) setting(id, category, 'paperecho.config.json', key, type, description, validation);
export const CONFIG_REGISTRY = Object.freeze(definitions);
const ownerOnly = new Set(['ai.credential_service']);
function changesOperationalTarget(id) {
  return /^(?:runtime\.(?:mode|projectRoot)$|local\.output$|web\.|desktop\.(?:zoteroExe|cliTool)$|ai\.(?:endpoint|provider|credential_service|enabled|api_version)$|(?:translation|preference)\.endpoint$|scheduler\.|email\.|smtp\.|(?:qq|wechat|feishu|wecom)\.)/.test(id)
    || automationSetting(id);
}
const proposalFields = {
  'runtime.mode': { required:'always', effect:'restart', confirmation:true },
  'web.userId': { modes:['web'], required:'web', confirmation:true },
  'local.input': { modes:['local'], required:'local', confirmation:true },
  'local.output': { modes:['local'], advanced:true },
  'desktop.zoteroExe': { modes:['desktop'], advanced:true, proposedByAI:false },
  'sources.domain': { modes:['desktop','web'] },
  'sources.override': { modes:['desktop','web'], confirmation:true },
  'rss.sources': { modes:['desktop','web'] },
  'pubmed.query': { modes:['desktop','web'] },
  'openalex.query': { modes:['desktop','web'] },
  'crossref.query': { modes:['desktop','web'] },
  'europe_pmc.query': { modes:['desktop','web'] },
  'arxiv.query': { modes:['desktop','web'] },
  'semantic_scholar.query': { modes:['desktop','web'] },
  'ai.provider': { required:'shared_model', confirmation:true },
  'ai.endpoint': { required:'shared_model', confirmation:true },
  'ai.model': { required:'shared_model', confirmation:true },
  'translation.model': { advanced:true },
  'preference.model': { advanced:true },
  'translation.enabled': { default:true },
  'review.master': { default:true },
  'review.enabled': { default:true },
  'preference.enabled': {},
  'radar.enabled': { modes:['desktop','web'], confirmation:true },
  'weekly.interval': { default:7, confirmation:true },
  'scheduler.time': { default:'15:00', confirmation:true },
  'email.enabled': { confirmation:true },
  'email.recipient': { required:'email_delivery', sensitive:true, proposedByAI:false },
  'smtp.port': { default:465, confirmation:true },
  'notification.radar': { default:true },
  'notification.weekly': { default:true },
  'notification.failure': { default:false },
  'notification.health': { default:false },
  'qq.enabled': { default:false, confirmation:true },
  'wechat.enabled': { default:false, confirmation:true },
  'feishu.enabled': { default:false, confirmation:true },
  'wecom.enabled': { default:false, confirmation:true },
};

export function configurationContract() {
  const fields = CONFIG_REGISTRY.filter(({id})=>Object.hasOwn(proposalFields,id)).map(definition => {
    const { id, file, key, type, description, validation, advanced, reload } = definition;
    const section = DOMAIN_SECTIONS[file];
    return { id, path:section ? `${section}.${key}` : key, type, description, validation,
      sensitive:false, proposedByAI:true, advanced, effect:reload, requiresConfirmation:changesOperationalTarget(id),
      impact:changesOperationalTarget(id) ? 'operational_target_or_schedule' : 'next_run_settings', ...proposalFields[id] };
  });
  return { schemaVersion:APPLICATION_SCHEMA_VERSION, fields, independentOwners:[
    { id:'research-rules', owner:'screening_standards.md', proposedByAI:true, confirmation:true, effect:'next_run' },
    { id:'credentials', owner:'SecretService', sensitive:true, proposedByAI:false, confirmation:true, effect:'next_run' },
  ] };
}

const get = (object, key) => key.split('.').reduce((value, part) => value?.[part], object);
function put(object, key, value) {
  const parts = key.split('.');
  const last = parts.pop();
  let owner = object;
  for (const part of parts) { owner[part] ??= {}; owner = owner[part]; }
  owner[last] = value;
}
export function validateSetting(definition, value) {
  const { type, validation: rules } = definition;
  const fail = () => { throw new Error('SETTING_VALUE_INVALID'); };
  if (definition.id === 'crossref.mailto') { if (!crossrefContactValid(value)) fail(); if (value === '') return; }
  if (definition.id === 'smtp.host' && !isValidSmtpHost(value)) fail();
  if (type === 'boolean' && typeof value !== 'boolean') fail();
  if (['number', 'integer'].includes(type) && (typeof value !== 'number' || !Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value)) || value < rules.min || value > rules.max)) fail();
  if (['string', 'url', 'email', 'enum'].includes(type)) {
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f]/.test(value) || value.length > (rules.maxLength || 2000)) fail();
    if (rules.pattern && !new RegExp(rules.pattern).test(value)) fail();
    if (type === 'enum' && !rules.values.includes(value)) fail();
    if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail();
    if (type === 'url') {
      let url;
      try { url = new URL(value); } catch { fail(); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (!rules.allowQuery && url.search) || url.hash) fail();
      if (rules.rss) {
        const host = url.hostname.replace(/\.$/, '');
        // Static configuration check only; DNS/redirect policy belongs to retrieval.
        if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|home|lan)$/i.test(host) || /[\\\u007f-\u009f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value)) fail();
        if ([...new URL(sanitizeSourceUrl(value)).searchParams].length !== [...url.searchParams].length) fail();
        for (const [name, parameter] of url.searchParams) {
          if (/^(?:auth|sig(?:nature)?|access[-_]?key|pass(?:wd)?|pwd|jwt)$/i.test(name) || /[\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)|https?:\/\/[^/\s]*@/i.test(name + parameter)) fail();
        }
      }
    }
  }
  if (type === 'list' && (!Array.isArray(value) || value.some((entry) => !rules.values.includes(entry)) || new Set(value).size !== value.length)) fail();
  if (type === 'keywords') {
    if (!Array.isArray(value) || value.length > 200) fail();
    for (const term of value.flat()) if (typeof term !== 'string' || !term.trim() || term.length > 500 || /[\r\n\u0000]/.test(term)) fail();
    if (value.some((term) => Array.isArray(term) && term.some(Array.isArray))) fail();
  }
  if (type === 'rss') {
    if (!Array.isArray(value) || value.length > 500) fail();
    for (const source of value) {
      if (!source || Object.keys(source).some((key) => !['name', 'url', 'enabled', 'publicationTitle'].includes(key)) || !isValidRssPublicationTitle(source.publicationTitle)) fail();
      validateSetting({ type: 'string', validation: { maxLength: 200 } }, source.name);
      validateSetting({ type: 'url', validation: { allowQuery: true, rss: true } }, source.url);
      if (typeof source.enabled !== 'boolean') fail();
    }
    if (new Set(value.map((entry) => entry.url)).size !== value.length) fail();
  }
}
const configurationRevision = bytes => createHash('sha256').update(bytes).digest('hex');
const absentRevision = configurationRevision('paperecho-config-not-initialized');

export class ConfigService {
  constructor({ root, env = process.env, atomicOptions, verify = async () => {}, configPath, runtimeMode = '', afterSave, canonicalOnly = false }) { Object.assign(this, { root, env, atomicOptions, verify, configPath, runtimeMode, afterSave, canonicalOnly }); }
  ownerPath(file) {
    if (file === 'paperecho.config.json' && this.configPath) return this.configPath;
    const envName = OWNER_PATH_ENV[file];
    if (envName && String(this.env[envName] || '').trim()) return path.resolve(this.root, this.env[envName]);
    return path.join(this.root, 'config', file);
  }
  async readOwner(file) {
    // Fixed registry owns paths; callers cannot choose arbitrary files.
    const canonical = readApplicationConfig({ root: this.root, env: this.env, configPath: this.configPath });
    if (this.canonicalOnly && canonical?.schemaVersion !== APPLICATION_SCHEMA_VERSION) {
      if (canonical || await this.hasSavedOwner('paperecho.config.json')) throw new Error('CONFIG_MIGRATION_REQUIRED');
      throw Object.assign(new Error('CONFIG_NOT_INITIALIZED'), { code: 'ENOENT' });
    }
    if (canonical) return file === 'paperecho.config.json' ? canonical : structuredClone(canonical[DOMAIN_SECTIONS[file]] || {});
    return JSON.parse(await fs.readFile(this.ownerPath(file), 'utf8'));
  }
  async readTemplate() {
    const paths = resolveRuntimePaths({ applicationRoot: this.root, env: this.env });
    const templates = paths.layout === 'dev' ? this.root : paths.resourceRoot;
    return JSON.parse(await fs.readFile(path.join(templates, 'config', 'paperecho.config.example.json'), 'utf8'));
  }
  async hasSavedOwner(file) {
    const target = file === 'paperecho.config.json'
      ? applicationConfigPath({ root: this.root, env: this.env, configPath: this.configPath })
      : this.ownerPath(file);
    try { await fs.lstat(target); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  async readOwnerOrTemplate(file) {
    try { return { value: await this.readOwner(file), present: true }; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (file === 'paperecho.config.json') return { value: await this.readTemplate(), present: false };
      if (!await this.hasSavedOwner('paperecho.config.json')) {
        const template = await this.readTemplate().catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (template?.schemaVersion === APPLICATION_SCHEMA_VERSION) {
          return { value: template[DOMAIN_SECTIONS[file]] || {}, present: false };
        }
      }
      if (Object.hasOwn(INITIAL_OWNER_VALUES, file)) return { value: structuredClone(INITIAL_OWNER_VALUES[file]), present: false };
      throw error;
    }
  }
  async list() {
    const result = [];
    const owners = new Map();
    for (const definition of CONFIG_REGISTRY) {
      if (ownerOnly.has(definition.id)) continue;
      let value = null;
      let available = true;
      let ownerPresent = true;
      try {
        if (!owners.has(definition.file)) owners.set(definition.file, await this.readOwnerOrTemplate(definition.file));
        const owner = owners.get(definition.file);
        value = get(owner.value, definition.key) ?? (['translation.enabled', 'review.enabled', 'review.master', 'notification.radar', 'notification.weekly'].includes(definition.id) ? true : null);
        if (definition.id === 'sources.override') value ??= loadSourceSelectionConfig({ sourceConfig:owner.value }).enabled_sources;
        if (definition.id.startsWith('semantic_scholar.')) value ??= ({'semantic_scholar.enabled':loadSourceSelectionConfig({sourceConfig:owner.value}).enabled_sources.includes('semantic_scholar'),'semantic_scholar.query':'','semantic_scholar.search_mode':'bulk','semantic_scholar.page_size':25,'semantic_scholar.request_budget':4,'semantic_scholar.max_pages':8,'semantic_scholar.max_results':1000,'semantic_scholar.days_back':10,'semantic_scholar.overlap_days':3})[definition.id];
        if (definition.id.startsWith('arxiv.')) value ??= ({'arxiv.enabled':loadSourceSelectionConfig({sourceConfig:owner.value}).enabled_sources.includes('arxiv'),'arxiv.query':'','arxiv.page_size':25,'arxiv.request_budget':5,'arxiv.max_pages':6,'arxiv.max_results':500,'arxiv.days_back':10,'arxiv.overlap_days':2,'arxiv.update_checks_enabled':true,'arxiv.update_id_limit':10})[definition.id];
        if (definition.id.startsWith('europe_pmc.')) value ??= ({'europe_pmc.enabled':loadSourceSelectionConfig({sourceConfig:owner.value}).enabled_sources.includes('europe_pmc'),'europe_pmc.query':'','europe_pmc.page_size':50,'europe_pmc.request_budget':4,'europe_pmc.max_pages':8,'europe_pmc.max_results':1000,'europe_pmc.days_back':10,'europe_pmc.overlap_days':2,'europe_pmc.include_preprints':false})[definition.id];
        if (definition.id.startsWith('crossref.')) value ??= ({'crossref.enabled':loadSourceSelectionConfig({sourceConfig:owner.value}).enabled_sources.includes('crossref'),'crossref.mailto':'','crossref.query':'','crossref.page_size':50,'crossref.request_budget':4,'crossref.max_pages':8,'crossref.max_results':1000,'crossref.days_back':10,'crossref.overlap_days':2})[definition.id];
        if (definition.id.startsWith('openalex.')) value ??= ({ 'openalex.enabled':false, 'openalex.page_size':50, 'openalex.request_budget':8, 'openalex.max_pages':8, 'openalex.max_results':1000, 'openalex.overlap_days':3 })[definition.id] ?? null;
        // Show the existing SMTP transport defaults so saving the form preserves TLS.
        if (definition.id === 'scheduler.time') value ??= '15:00';
        if (definition.id === 'weekly.interval') value ??= Number(this.env.review_results_RUN_INTERVAL_DAYS || 7);
        if (definition.id === 'smtp.port' && value == null) value = 465;
        if (definition.id === 'smtp.secure' && value == null) value = Number(owner.value.common?.email?.smtp?.port ?? 465) === 465;
        if (definition.id === 'email.enabled' && value == null) value = true;
        if (['qq.enabled','wechat.enabled','feishu.enabled','wecom.enabled'].includes(definition.id) && value == null) value = false;
        ownerPresent = owner.present;
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; available = false; }
      const { file, key, ...publicDefinition } = definition;
      result.push({ ...publicDefinition, ...(changesOperationalTarget(definition.id) && { requiresConfirmation:true }), value: definition.id === 'wechat.uid' ? null : value, ...(definition.id === 'weekly.interval' ? { enabled: owners.get(definition.file)?.value?.weekly?.enabled !== false && owners.get(definition.file)?.value?.profile !== 'radar' } : {}), ...(definition.id === 'wechat.uid' ? { configured: Boolean(value) } : {}), available, ownerPresent, effectiveValue: definition.id === 'runtime.mode' ? this.runtimeMode || value : undefined });
    }

    if (result.find(row => row.id === 'ai.enabled')?.value !== true) {
      const selected = result.find(row => row.id === 'preference.endpoint')?.value ? 'preference' : 'translation';
      for (const key of ['endpoint', 'model', 'temperature', 'top_p']) result.find(row => row.id === `ai.${key}`).value = result.find(row => row.id === `${selected}.${key}`)?.value;
      result.find(row => row.id === 'ai.provider').value = String(result.find(row => row.id === 'ai.endpoint').value || '').includes('api.anthropic.com') ? 'anthropic' : 'compatible';
      result.find(row => row.id === 'ai.thinking').value = true;
    }
    {
      for (const name of ['translation', 'preference']) for (const key of ['endpoint', 'model', 'temperature', 'timeout', 'top_p', 'stream', 'thinking', 'max_retries']) {
        const row = result.find(row => row.id === `${name}.${key}`);
        row.legacyValue = row.value;
        row.value = result.find(row => row.id === `ai.${key === 'timeout' ? 'timeout_ms' : key}`)?.value;
      }
    }
    return result;
  }
  async revision(file = applicationConfigPath({ root:this.root, env:this.env, configPath:this.configPath })) {
    const bytes = await readBoundedBytes(path.dirname(file),file,{maxBytes:1024*1024});
    return bytes ? configurationRevision(bytes) : absentRevision;
  }
  async listSnapshot() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = await this.revision();
      const entries = await this.list();
      if (await this.revision() === revision) return { revision, entries };
    }
    throw new Error('SETTING_REVISION_CONFLICT');
  }
  async update(id, value, options) {
    const result = await this.updateMany([{ id, value }], options);
    return { ...result.results[0], ...(result.revision ? { revision:result.revision } : {}), ...(result.scheduling ? { scheduling: result.scheduling } : {}) };
  }
  async ensureAutomationSchedule() {
    const initial = await this.readOwnerOrTemplate('paperecho.config.json');
    if (!initial.present || initial.value.scheduler) return initial.value;
    if (!automationEnabled(initial.value)) return initial.value;
    if (!this.canonicalOnly) await migrateApplicationConfig({ root: this.root, env: this.env, configPath: this.configPath, atomicOptions: this.atomicOptions });
    const target = applicationConfigPath({ root: this.root, env: this.env, configPath: this.configPath });
    return withAtomicJsonLock(target, async () => {
      const owner = readApplicationConfig({ root: this.root, env: this.env, configPath: target });
      if (!owner.scheduler) {
        owner.scheduler = schedulerConfig(automationEnabled(owner));
        validateRunnerConfigObject(owner);
        await writeAtomicJson(target, owner, { ...this.atomicOptions, validateTemporary: async temporary => {
          const value = JSON.parse(await fs.readFile(temporary, 'utf8')); validateRunnerConfigObject(value);
          if (JSON.stringify(value) !== JSON.stringify(owner)) throw new Error('SETTING_VERIFY_FAILED');
          await this.atomicOptions?.validateTemporary?.(temporary);
        } });
      }
      return owner;
    });
  }
  async serviceBinding() {
    const entries = await this.list(); const value = id => entries.find(row => row.id === id)?.value;
    try { const u = new URL(value('ai.endpoint')); return `${value('ai.provider') || 'compatible'}|${u.origin + u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '')}`; } catch { return ''; }
  }
  async updateMany(updates, options) {
    let admission;
    if (this.canonicalOnly && Array.isArray(updates) && updates.some(row => typeof row?.id === 'string' && changesOperationalTarget(row.id))) {
      if (options?.confirmed !== true && options?.credentialBinding !== true) throw new Error('SETTING_CONFIRMATION_REQUIRED');
      const paths = resolveRuntimePaths({ applicationRoot:this.root, env:this.env });
      if (paths.layout === 'installed') {
        admission = await acquireCoreAdmission(paths, 'settings');
        if (!admission.acquired) throw new Error('CORE_WORKSPACE_BUSY');
      }
    }
    try {
      const result = await this.persistMany(updates, options);
      if (this.afterSave) {
        try { result.scheduling = await this.afterSave(updates); }
        catch { result.scheduling = { state: 'failed', code: 'SCHEDULER_SYNC_FAILED' }; }
      }
      return result;
    } finally { if (admission?.acquired) await releaseRunLease(admission); }
  }
  async previewMany(updates, { baseRevision } = {}) {
    if (!this.canonicalOnly) throw new Error('CONFIG_MIGRATION_REQUIRED');
    return this.persistMany(updates,{ baseRevision, preview:true });
  }
  async persistMany(updates, { baseRevision, credentialBinding = false, preview = false } = {}) {
    if ((this.canonicalOnly || baseRevision !== undefined) && !/^[a-f0-9]{64}$/.test(baseRevision || '')) throw new Error('SETTING_REVISION_REQUIRED');
    const ensureRevision = async target => {
      if (baseRevision !== undefined && await this.revision(target) !== baseRevision) throw new Error('SETTING_REVISION_CONFLICT');
    };
    const verifyCanonicalSnapshot = target => async temporary => {
      await verifyCanonical(temporary);
      await ensureRevision(target);
    };
    if (!Array.isArray(updates) || updates.length < 1 || updates.length > 50) throw new Error('SETTING_BATCH_INVALID');
    if (new Set(updates.map((entry) => entry?.id)).size !== updates.length) throw new Error('SETTING_BATCH_INVALID');
    if (updates.some((entry) => !entry || Object.keys(entry).some((key) => !['id', 'value'].includes(key)))) throw new Error('SETTING_BATCH_INVALID');
    const resolved = updates.map(({ id, value }) => {
      // Legacy UI alias was the very same channel flag; never a second owner.
      if (id === 'weekly.email' && !this.canonicalOnly) id = 'email.enabled';
      const definition = CONFIG_REGISTRY.find((entry) => entry.id === id);
      if (!definition || ownerOnly.has(id) && !credentialBinding) throw new Error('SETTING_UNKNOWN');
      validateSetting(definition, value);
      return { id, value, definition };
    });
    if (new Set(resolved.map((entry) => entry.id)).size !== resolved.length) throw new Error('SETTING_BATCH_INVALID');
    if (resolved.some(row => row.id === 'ai.enabled' && row.value === true) && !['endpoint', 'model', 'provider'].every(key => resolved.some(row => row.id === `ai.${key}`))) throw new Error('SETTING_BATCH_INVALID');
    const ownerFiles = [...new Set(resolved.map((entry) => entry.definition.file))].sort();
    const automationEdit = resolved.some(({ id }) => automationSetting(id));
    const notificationEdit = resolved.some(({ id }) => /^(email\.|smtp\.|notification\.|qq\.|wechat\.|feishu\.|wecom\.)/.test(id));
    const outboundEdit = resolved.some(({ id }) => /^(wechat\.|feishu\.|wecom\.)/.test(id));
    const qqEdit = resolved.some(({ id }) => id.startsWith('qq.'));
    const prepareCanonical = async candidate => {
      const priorBinding = resolved.some(row => ['ai.endpoint', 'ai.provider'].includes(row.id)) ? await this.serviceBinding() : '';
      for (const { id, value, definition } of resolved) {
        const section = DOMAIN_SECTIONS[definition.file];
        const owner = section ? (candidate[section] ||= {}) : candidate;
        if (id === 'pubmed.query' && owner.keyword_groups) throw new Error('SEARCH_KEYWORD_OWNER_REQUIRED');
        if (['ai.endpoint', 'ai.provider'].includes(id) && priorBinding && !owner.shared_service?.credential_service) {
          (owner.shared_service ||= {}).credential_service = priorBinding;
        }
        put(owner, definition.key, value);
        if (id === 'weekly.interval') { owner.weekly.enabled = true; if (owner.profile === 'radar') owner.profile = 'standard'; }
        if (definition.key.startsWith('keyword_groups.')) owner.query = buildPubMedQueryFromKeywordGroups(owner.keyword_groups);
        await this.verify(owner, definition);
      }
      if (automationEdit) candidate.scheduler = schedulerConfig(automationEnabled(candidate), candidate.scheduler?.time);
      validateRunnerConfigObject(candidate);
      assertActiveConfigContract(candidate);
      return candidate;
    };
    const verifyCanonical = async temporary => {
      const readback = JSON.parse(await fs.readFile(temporary, 'utf8'));
      validateRunnerConfigObject(readback);
      assertActiveConfigContract(readback);
      for (const { definition } of resolved) await this.verify(DOMAIN_SECTIONS[definition.file] ? readback[DOMAIN_SECTIONS[definition.file]] : readback, definition);
      await this.atomicOptions?.validateTemporary?.(temporary);
    };
    const receipt = candidate => ({ saved:true,
      ...(candidate && { revision:configurationRevision(JSON.stringify(candidate,null,2)+'\n') }), results: resolved.map(({ id, definition }) => ({ id, saved: true, reload: definition.reload })) });
    if (preview) {
      const target = applicationConfigPath({root:this.root,env:this.env,configPath:this.configPath});
      await ensureRevision(target);
      const saved = readApplicationConfig({root:this.root,env:this.env,configPath:target});
      if (saved?.schemaVersion !== APPLICATION_SCHEMA_VERSION && await this.hasSavedOwner('paperecho.config.json')) throw new Error('CONFIG_MIGRATION_REQUIRED');
      const current = saved || initialConfiguration(await this.readTemplate());
      const candidate = await prepareCanonical(structuredClone(current));
      await ensureRevision(target);
      const changes = resolved.flatMap(({ id, definition }) => {
        const section = DOMAIN_SECTIONS[definition.file];
        const before = get(section ? current[section] : current,definition.key);
        const after = get(section ? candidate[section] : candidate,definition.key);
        if (JSON.stringify(before) === JSON.stringify(after)) return [];
        const contract = proposalFields[id];
        const showValues = contract && !contract.sensitive && !/^(?:rss\.sources|web\.userId|local\.|desktop\.)/.test(id);
        return [{ id, ...(showValues && { before:before ?? null, after:after ?? null }) }];
      });
      const indirect = ['scheduler','weekly.enabled','profile'].filter(key => JSON.stringify(get(current,key)) !== JSON.stringify(get(candidate,key))
        && !resolved.some(({definition})=>definition.key===key));
      return { revision:baseRevision, requiresConfirmation:resolved.some(({id})=>changesOperationalTarget(id)), changes, indirect };
    }
    if (!await this.hasSavedOwner('paperecho.config.json')) {
      const template = await this.readTemplate().catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (template?.schemaVersion === APPLICATION_SCHEMA_VERSION) {
        const legacyOwners = this.canonicalOnly ? [] : await Promise.all(Object.keys(DOMAIN_SECTIONS).map(file => this.hasSavedOwner(file)));
        if (!legacyOwners.some(Boolean)) {
          const target = applicationConfigPath({ root: this.root, env: this.env, configPath: this.configPath });
          return withAtomicJsonLock(target, async () => {
            await ensureRevision(target);
            const current = readApplicationConfig({ root: this.root, env: this.env, configPath: target });
            if (!current && await this.hasSavedOwner('paperecho.config.json')) throw new Error('CONFIG_MIGRATION_REQUIRED');
            const candidate = current || initialConfiguration(template);
            await prepareCanonical(candidate);
            await writeAtomicJson(target, candidate, { ...this.atomicOptions, validateTemporary:verifyCanonicalSnapshot(target) });
            return receipt(candidate);
          });
        }
        if (!this.canonicalOnly && ownerFiles.includes('paperecho.config.json')) {
          await migrateApplicationConfig({ root: this.root, env: this.env, configPath: this.configPath, prepare: prepareCanonical,
            atomicOptions: { ...this.atomicOptions, validateTemporary: verifyCanonical } });
          return receipt();
        }
      }
    }
    if (!this.canonicalOnly && (notificationEdit || automationEdit) && (readApplicationConfig({ root: this.root, env: this.env, configPath: this.configPath })?.schemaVersion || 0) < 6) {
      // First migration and the requested edit share one lock and one verified publication.
      await migrateApplicationConfig({ root: this.root, env: this.env, configPath: applicationConfigPath({ root: this.root, env: this.env, configPath: this.configPath }), prepare: prepareCanonical,
        atomicOptions: { ...this.atomicOptions, validateTemporary: verifyCanonical } });
      return receipt();
    }
    if (this.canonicalOnly && (await this.readOwner('paperecho.config.json')).schemaVersion !== APPLICATION_SCHEMA_VERSION) throw new Error('CONFIG_MIGRATION_REQUIRED');
    if (readApplicationConfig({ root: this.root, env: this.env, configPath: this.configPath })) {
      const target = applicationConfigPath({ root: this.root, env: this.env, configPath: this.configPath });
      return withAtomicJsonLock(target, async () => {
        await ensureRevision(target);
        const current = readApplicationConfig({ root: this.root, env: this.env, configPath: target });
        const candidate = outboundEdit ? upgradeOutboundChannelsConfig(current) : qqEdit ? upgradeNotificationChannelsConfig(current) : notificationEdit ? upgradeNotificationConfig(current) : current;
        await prepareCanonical(candidate);
        await writeAtomicJson(target, candidate, { ...this.atomicOptions, validateTemporary: async temporary => {
          const readback = JSON.parse(await fs.readFile(temporary, 'utf8'));
          if (JSON.stringify(readback) !== JSON.stringify(candidate)) throw new Error('SETTING_VERIFY_FAILED');
          await verifyCanonicalSnapshot(target)(temporary);
        } });
        return receipt(candidate);
      });
    }
    if (baseRevision !== undefined) throw new Error('CONFIG_MIGRATION_REQUIRED');
    const withLocks = (index, operation) => index >= ownerFiles.length
      ? operation()
      : withAtomicJsonLock(this.ownerPath(ownerFiles[index]), () => withLocks(index + 1, operation));
    return withLocks(0, async () => {
      const before = new Map(); const after = new Map(); const missingBefore = new Set();
      for (const file of ownerFiles) {
        const owner = await this.readOwnerOrTemplate(file);
        if (!owner.present) missingBefore.add(file);
        before.set(file, owner.value); after.set(file, structuredClone(owner.value));
      }
      const priorBinding = resolved.some(row => ['ai.endpoint', 'ai.provider'].includes(row.id)) ? await this.serviceBinding() : '';
      for (const { id, value, definition } of resolved) {
        const owner = after.get(definition.file);
        if (['ai.endpoint', 'ai.provider'].includes(id) && priorBinding && !owner.shared_service?.credential_service) {
            (owner.shared_service ||= {}).credential_service = priorBinding;
          }
          put(owner, definition.key, value);
        if (id === 'pubmed.query' && owner.keyword_groups) throw new Error('SEARCH_KEYWORD_OWNER_REQUIRED');
        if (definition.key.startsWith('keyword_groups.')) owner.query = buildPubMedQueryFromKeywordGroups(owner.keyword_groups);
      }
      for (const file of ownerFiles) {
        if (file === 'paperecho.config.json') validateRunnerConfigObject(after.get(file));
        for (const { definition } of resolved.filter((entry) => entry.definition.file === file)) await this.verify(after.get(file), definition);
      }
      try {
        for (const file of ownerFiles) await writeAtomicJson(this.ownerPath(file), after.get(file), this.atomicOptions);
        for (const file of ownerFiles) {
          const reloaded = await this.readOwner(file);
          for (const { value, definition } of resolved.filter((entry) => entry.definition.file === file)) {
            if (JSON.stringify(get(reloaded, definition.key)) !== JSON.stringify(value)) throw new Error('SETTING_VERIFY_FAILED');
            await this.verify(reloaded, definition);
          }
        }
      } catch (error) {
        for (const file of ownerFiles) {
          if (missingBefore.has(file)) await fs.rm(this.ownerPath(file), { force: true });
          else await writeAtomicJson(this.ownerPath(file), before.get(file));
        }
        throw error;
      }
      return { saved: true, results: resolved.map(({ id, definition }) => ({ id, saved: true, reload: definition.reload })) };
    });
  }
}
