import { fileURLToPath } from 'node:url';
import { resolveCapabilityInput } from './application_config.mjs';
import { isPlaceholderValue } from './credential_registry.mjs';

export const SHARED_MODEL_KEY = 'PAPERECHO_MODEL_API_KEY';
// Match the existing capability placeholder policy before choosing a shared/legacy key.
function usableKey(value) { return isPlaceholderValue(value) ? '' : String(value).trim(); }
// Reuse capability owners, including canonical/invocation config precedence.
export function modelCredentials(env = process.env) {
  const inputs = Object.fromEntries(['translation', 'preference'].map(name => { try { return [name, resolveCapabilityInput(name, {
    env, legacyPath: env[name === 'translation' ? 'TITLE_TRANSLATION_CONFIG_PATH' : 'PREFERENCE_LEARNING_CONFIG_PATH'] || fileURLToPath(new URL(`../../../config/${name === 'translation' ? 'title_translation' : 'preference_learning'}.config.json`, import.meta.url)),
  })]; } catch { return [name, { env: {}, value: null }]; } }));
  const endpoint = name => {
    const input = inputs[name];
    const value = input.env[name === 'translation' ? 'TITLE_TRANSLATION_ENDPOINT' : 'PREFERENCE_LEARNING_ENDPOINT'] || input.value?.endpoint;
    try { const url = new URL(value); return url.username || url.password || url.search || url.hash || url.protocol !== 'https:' ? null : url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''); } catch { return null; }
  };
  const a = usableKey(inputs.translation.env.TITLE_TRANSLATION_API_KEY), b = usableKey(inputs.preference.env.PREFERENCE_LEARNING_API_KEY);
  const shared = usableKey(inputs.preference.env[SHARED_MODEL_KEY]);
  const compatible = Boolean(endpoint('translation') && endpoint('translation') === endpoint('preference'));
  const conflict = Boolean(a && b && a !== b);
  if (env.PAPERECHO_INVOCATION_TRANSLATION_CONFIG || env.PAPERECHO_INVOCATION_PREFERENCE_CONFIG) {
    const sources = {};
    const keys = {};
    for (const [name, input] of Object.entries(inputs)) {
      const source = endpoint(name) && ['PAPERECHO_MODEL_API_KEY','PREFERENCE_LEARNING_API_KEY','TITLE_TRANSLATION_API_KEY'].find(key => usableKey(input.env[key]));
      sources[name] = source || '';
      keys[name] = usableKey(input.env[source]);
    }
    return { serviceIdentity:inputs.preference.value?.serviceIdentity, compatible, conflict, source:sources.preference,
      ...keys, sharedConfigured:Boolean(shared), effectiveShared:Object.values(sources).includes(SHARED_MODEL_KEY) };
  }
  const effective = compatible ? shared || b || a : '';
  return { serviceIdentity: inputs.preference.value?.serviceIdentity, compatible, conflict, source: effective ? shared ? SHARED_MODEL_KEY : b ? 'PREFERENCE_LEARNING_API_KEY' : 'TITLE_TRANSLATION_API_KEY' : '',
    translation: effective, preference: effective,
    sharedConfigured: Boolean(shared), effectiveShared: Boolean(effective) };
}
// UI projection only: preserve the full Doctor evidence and runtime errors.
export function modelConfigurationIssues(settings, credentials) {
  const value = id => settings.find(row => row.id === id)?.value;
  const shared = credentials.find(row => row.id === SHARED_MODEL_KEY);
  const issues = [];
  for (const name of ['translation', 'preference']) {
    const enabled = name === 'translation' ? value('translation.enabled') === true : value('preference.enabled') === true && value('review.master') === true;
    if (!enabled) continue;
    const own = credentials.find(row => row.id === (name === 'translation' ? 'TITLE_TRANSLATION_API_KEY' : 'PREFERENCE_LEARNING_API_KEY'));
    const missing = [!String(value(`${name}.endpoint`) || '').trim() && 'API 地址', !String(value(`${name}.model`) || '').trim() && '模型名称', !(shared?.effectiveConfigured || (own?.effectiveConfigured ?? own?.configured)) && 'API Key'].filter(Boolean);
    if (missing.length) issues.push({ checkId: `model.${name}`, status: 'WARN', summary: `${name === 'translation' ? '智能翻译' : '自适应学习'}配置不完整`, actionableHint: `请在AI 功能配置中补充：${missing.join('、')}。`, settingTarget: missing.includes('API Key') ? 'ai.key' : missing.includes('API 地址') ? 'ai.endpoint' : 'ai.model' });
  }
  return issues;
}
