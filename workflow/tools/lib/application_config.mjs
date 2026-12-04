import modelPolicy from './ai_capabilities.cjs';
import { isPlaceholderValue } from './credential_registry.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { validateRunnerConfigObject } from '../runner/config_loader.mjs';
import { cleanJournalName } from './journal_name_cleaner.mjs';
import { resolveRuntimePaths, assertRuntimeDataPath } from './runtime_config.mjs';

export const APPLICATION_SCHEMA_VERSION = 6;
export const DOMAIN_SECTIONS = Object.freeze({
  'source_selection.json': 'sources',
  'rss_sources.json': 'rss',
  'pubmed_pmc_search.json': 'pubmed',
  'openalex_search.json': 'openalex',
  'review-workflow-rules.json': 'review',
  'title_translation.config.json': 'translation',
  'preference_learning.config.json': 'preference',
});
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
export function isValidRssPublicationTitle(value) {
  if (value === undefined) return true;
  if (typeof value !== 'string' || value.length > 200 || /[<>\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/u.test(value)) return false;
  const venue = cleanJournalName(value);
  return !value.trim() || Boolean(venue) && !/[<>]|https?:\/\//i.test(venue);
}
export function assertNonSecret(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(api[_-]?key|apiKey|password|secret|token|authorization|SMTP_PASS|.*_API_KEY)$/i.test(key)) throw new Error('APPLICATION_CONFIG_SECRET_FORBIDDEN');
    assertNonSecret(child);
    if (typeof child === 'string' && /^https?:\/\//i.test(child)) {
      let url;
      try { url = new URL(child); } catch { throw new Error('APPLICATION_CONFIG_URL_INVALID'); }
      if (url.username || url.password || [...url.searchParams.keys()].some((name) => /^(api[_-]?key|token|password|secret)$/i.test(name))) throw new Error('APPLICATION_CONFIG_SECRET_FORBIDDEN');
    }
  }
}
export function validateApplicationSections(config) {
  assertNonSecret(config);
  if (config.scheduler !== undefined) {
    const s = config.scheduler;
    if (!object(s) || Object.keys(s).some(key => !['schemaVersion', 'enabled', 'time', 'timezone'].includes(key))
      || s.schemaVersion !== 1 || typeof s.enabled !== 'boolean' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time) || s.timezone !== 'Asia/Shanghai') throw new Error('APPLICATION_CONFIG_SCHEDULER_INVALID');
  }
  for (const section of Object.values(DOMAIN_SECTIONS)) {
    const value = config[section];
    if (value === undefined) continue;
    if (!object(value)) throw new Error('APPLICATION_CONFIG_SECTION_INVALID');
    for (const key of ['enabled', 'stream', 'thinking']) if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error('APPLICATION_CONFIG_VALUE_INVALID');
    for (const key of ['model', 'endpoint', 'prompt_file', 'query']) if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('APPLICATION_CONFIG_VALUE_INVALID');
    if (value.temperature !== undefined && (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature))) throw new Error('APPLICATION_CONFIG_VALUE_INVALID');
    if (value.sources !== undefined && !Array.isArray(value.sources)) throw new Error('APPLICATION_CONFIG_VALUE_INVALID');
    if (section === 'rss' && value.sources?.some(source => object(source) && !isValidRssPublicationTitle(source.publicationTitle))) throw new Error('APPLICATION_CONFIG_VALUE_INVALID');
  }
  if (config.weekly !== undefined && (!object(config.weekly) || !Number.isInteger(config.weekly.intervalDays) || config.weekly.intervalDays < 1 || (config.weekly.enabled !== undefined && typeof config.weekly.enabled !== 'boolean'))) throw new Error('APPLICATION_CONFIG_WEEKLY_INVALID');
  return config;
}
export function applicationConfigPath({ root, env = process.env, configPath } = {}) {
  const paths = resolveRuntimePaths({ applicationRoot: root, env });
  if (paths.layout !== 'dev') return assertRuntimeDataPath(paths, path.resolve(paths.userDataRoot, configPath || env.PAPERECHO_APPLICATION_CONFIG || env.PAPERECHO_CONFIG || paths.configPath));
  return path.resolve(configPath || env.PAPERECHO_APPLICATION_CONFIG || env.PAPERECHO_CONFIG || path.join(root || env.ZOTERO_PROJECT_ROOT || process.cwd(), 'config', 'paperecho.config.json'));
}
export function readApplicationConfig(options = {}) {
  const env = options.env || process.env;
  const snapshot = !options.configPath && env.PAPERECHO_CONFIG_SNAPSHOT;
  const file = applicationConfigPath(snapshot ? { ...options, configPath:snapshot } : options);
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('APPLICATION_CONFIG_UNREADABLE');
    if (snapshot) throw new Error('APPLICATION_CONFIG_SNAPSHOT_MISSING');
    if (env.PAPERECHO_LOCAL_INVOCATION_DEFAULTS !== '1') return null;
    const { resourceRoot } = resolveRuntimePaths({ applicationRoot: options.root, env });
    config = JSON.parse(fs.readFileSync(path.join(resourceRoot, 'config', 'paperecho.config.example.json'), 'utf8'));
    if (config?.schemaVersion !== APPLICATION_SCHEMA_VERSION) throw new Error('APPLICATION_CONFIG_SCHEMA_UNSUPPORTED');
  }
  if (![1, 2, 3, 4, 5, 6].includes(config?.schemaVersion)) throw new Error('APPLICATION_CONFIG_SCHEMA_UNSUPPORTED');
  if (config.schemaVersion < 3) return null;
  return normalizeNotificationPreferences(validateRunnerConfigObject(config));
}

// Legacy lists filtered existing global switches; merging must never enable
// a previously disabled channel. Missing lists retain historical fan-out.
export function normalizeNotificationPreferences(config) {
  const notifications = config?.common?.notifications;
  if (!['radar', 'weekly'].some(event => notifications?.[event]?.channels !== undefined)) return config;
  const next = structuredClone(config);
  const ids = ['email', 'qq', 'wechat', 'feishu', 'wecom'];
  const selected = new Set(['radar', 'weekly'].flatMap(event => notifications[event]?.channels ?? ids));
  next.common.email ||= {};
  next.common.email.enabled = config.common.email?.enabled !== false && selected.has('email');
  for (const id of ids.slice(1)) {
    const channel = next.common.notifications.channels?.[id];
    if (channel) channel.enabled = channel.enabled === true && selected.has(id);
  }
  for (const event of ['radar', 'weekly']) next.common.notifications[event] = { enabled: notifications[event]?.enabled !== false };
  return next;
}

// Existing domain consumers receive their old in-memory shape, never an exported legacy file.
export function readDomainConfig(file, { root = path.dirname(path.dirname(file)), env = process.env, configPath, canonical } = {}) {
  const section = DOMAIN_SECTIONS[path.basename(file)];
  const current = canonical === undefined ? readApplicationConfig({ root, env, configPath }) : canonical;
  if (current && section) return { value: current[section] === undefined ? null : structuredClone(current[section]), path: applicationConfigPath({ root, env, configPath }), canonical: true };
  try { return { value: JSON.parse(fs.readFileSync(file, 'utf8')), path: file, canonical: false }; }
  catch (error) { if (error.code === 'ENOENT') return { value: null, path: file, canonical: false }; throw new Error('LEGACY_CONFIG_UNREADABLE'); }
}
function resolveLegacyCapabilityInput(capability, { env = process.env, legacyPath } = {}) {
  if (env.PAPERECHO_APPLICATION_CONFIG && !env[capability === 'translation' ? 'TITLE_TRANSLATION_CONFIG_PATH' : 'PREFERENCE_LEARNING_CONFIG_PATH']) {
    legacyPath = path.join(path.dirname(env.PAPERECHO_APPLICATION_CONFIG), capability === 'translation' ? 'title_translation.config.json' : 'preference_learning.config.json');
  }
  const current = readApplicationConfig({ env, root: path.dirname(path.dirname(legacyPath)) });
  const invocation = env[capability === 'translation' ? 'PAPERECHO_INVOCATION_TRANSLATION_CONFIG' : 'PAPERECHO_INVOCATION_PREFERENCE_CONFIG'];
  if (!current && !invocation) return { ...readDomainConfig(legacyPath, { env, canonical: null }), env, configPath: legacyPath };
  const effectiveEnv = { ...env };
  // These are historical ordinary settings; secrets and execution intent remain separate.
  for (const key of Object.keys(effectiveEnv)) {
    if (/^(TITLE_TRANSLATION_|PREFERENCE_LEARNING_|TRANSLATION_API_)/.test(key) && !/API_KEY$/.test(key)) delete effectiveEnv[key];
  }
  if (invocation) {
    const loaded = readDomainConfig(path.resolve(invocation), { canonical: null, env: {} });
    if (!loaded.value) throw new Error('INVOCATION_CONFIG_UNREADABLE');
    assertNonSecret(loaded.value);
    return { ...loaded, env: effectiveEnv, configPath: path.resolve(invocation) };
  }
  return { value: structuredClone(current[capability] || {}), env: effectiveEnv, configPath: applicationConfigPath({ env }), canonical: true };
}

const capabilityInvocations = {
  translation: 'PAPERECHO_INVOCATION_TRANSLATION_CONFIG',
  preference: 'PAPERECHO_INVOCATION_PREFERENCE_CONFIG',
};
const inferProvider = endpoint => {
  try { const host = new URL(endpoint).hostname; return host === 'api.anthropic.com' ? 'anthropic' : host === 'api.openai.com' ? 'openai' : 'compatible'; }
  catch { return 'compatible'; }
};
function capabilityService(endpoint, provider) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
    return `${provider || inferProvider(endpoint)}|${url.origin + url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '')}`;
  } catch { return ''; }
}

// One task may override its model without changing the other task's service.
export function resolveCapabilityInput(capability, options = {}) {
  const env = options.env || process.env;
  if (!Object.values(capabilityInvocations).some(key => env[key])) return resolveDefaultCapabilityInput(capability, options);
  const sharedEnv = { ...env };
  for (const key of Object.values(capabilityInvocations)) delete sharedEnv[key];
  const base = resolveDefaultCapabilityInput(capability, { ...options, env:sharedEnv });
  if (!env[capabilityInvocations[capability]]) return { ...base, env:{ ...base.env, ...Object.fromEntries(Object.values(capabilityInvocations).filter(key=>env[key]).map(key=>[key,env[key]])) } };
  const override = resolveLegacyCapabilityInput(capability, options);
  const value = { ...base.value, ...override.value };
  if (override.value.endpoint && !override.value.provider) value.provider = inferProvider(value.endpoint);
  const serviceIdentity = capabilityService(value.endpoint, value.provider);
  const allowed = { ...override.env };
  for (const key of ['PAPERECHO_MODEL_API_KEY','TITLE_TRANSLATION_API_KEY','PREFERENCE_LEARNING_API_KEY']) delete allowed[key];
  if (serviceIdentity && serviceIdentity === capabilityService(base.value.endpoint,base.value.provider)) {
    for (const key of ['PAPERECHO_MODEL_API_KEY','TITLE_TRANSLATION_API_KEY','PREFERENCE_LEARNING_API_KEY']) if (base.env[key]) allowed[key] = base.env[key];
  } else {
    const original = resolveLegacyCapabilityInput(capability, { ...options, env:sharedEnv });
    const key = capability === 'translation' ? 'TITLE_TRANSLATION_API_KEY' : 'PREFERENCE_LEARNING_API_KEY';
    const endpoint = original.env[key.replace('_API_KEY','_ENDPOINT')] || original.value?.endpoint;
    if (serviceIdentity && serviceIdentity === capabilityService(endpoint,original.value?.provider) && original.env[key]) allowed[key] = original.env[key];
  }
  // The task's credential is chosen from this verified environment only.
  return { ...override, value:{ ...value, serviceIdentity }, env:allowed };
}

function resolveDefaultCapabilityInput(capability, options = {}) {
  const input = resolveLegacyCapabilityInput(capability, options);
  const env = options.env || process.env;
  const directory = path.dirname(options.legacyPath);
  const owner = name => resolveLegacyCapabilityInput(name, { env, legacyPath: env[name === 'translation' ? 'TITLE_TRANSLATION_CONFIG_PATH' : 'PREFERENCE_LEARNING_CONFIG_PATH'] || path.join(directory, name === 'translation' ? 'title_translation.config.json' : 'preference_learning.config.json') });
  const translation = owner('translation'), preference = owner('preference');
  const existing = translation.value?.shared_service;
  const legacyValue = (value, fallback) => isPlaceholderValue(value) ? fallback : value;
  const endpointOf = (owner, prefix) => legacyValue(owner.env[prefix + '_ENDPOINT'], owner.value?.endpoint || '');
  // Prefer the preference service; do not combine parameters from different providers.
  const selected = endpointOf(preference, 'PREFERENCE_LEARNING') ? preference : translation;
  const prefix = selected === preference ? 'PREFERENCE_LEARNING' : 'TITLE_TRANSLATION';
  const shared = existing?.enabled === true ? existing : {
    ...selected.value,
    endpoint: endpointOf(selected, prefix),
    model: legacyValue(selected.env[prefix + '_MODEL'], selected.value?.model || ''),
    thinking: true, stream: true,
  };
  const provider = shared.provider || inferProvider(shared.endpoint);
  const effectiveEnv = { ...input.env };
  const base = value => { try { const u = new URL(value); return u.origin + u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, ''); } catch { return ''; } };
  const target = base(shared.endpoint);
  for (const [name, keyPrefix, original] of [['translation', 'TITLE_TRANSLATION', translation], ['preference', 'PREFERENCE_LEARNING', preference]]) {
    const source = endpointOf(original, keyPrefix);
    const originalProvider = original.value?.provider || inferProvider(source);
    if (!target || base(source) !== target || (provider === 'anthropic') !== (originalProvider === 'anthropic')) delete effectiveEnv[keyPrefix + '_API_KEY'];
    for (const key of ['ENDPOINT', 'MODEL', 'TEMPERATURE', 'TIMEOUT_MS', 'TOP_P', 'STREAM', 'THINKING', 'MAX_RETRIES']) delete effectiveEnv[keyPrefix + '_' + key];
  }
  // Saved shared keys are bound to the service they were entered for.
  if (shared.credential_service && shared.credential_service !== `${provider}|${target}`) delete effectiveEnv.PAPERECHO_MODEL_API_KEY;
  const endpoint = String(shared.endpoint || '').replace(/\/+$/, '');
  const suffix = provider === 'anthropic' ? '/messages' : '/chat/completions';
  const normalized = !endpoint || endpoint.endsWith(suffix) ? endpoint : endpoint + (provider === 'anthropic' && !endpoint.endsWith('/v1') ? '/v1/messages' : suffix);
  return { ...input, value: { ...input.value, ...Object.fromEntries(['model', 'temperature', 'top_p', 'thinking'].filter(key => shared[key] !== undefined).map(key => [key, shared[key]])), provider, api_version: shared.api_version || '2023-06-01', endpoint: normalized, stream: true, thinking: modelPolicy.capabilities(provider, shared.model, shared.api_version).thinking, api_key_env_fallback_order: ['PREFERENCE_LEARNING_API_KEY'], serviceIdentity: `${provider}|${target}` }, env: effectiveEnv };
}
