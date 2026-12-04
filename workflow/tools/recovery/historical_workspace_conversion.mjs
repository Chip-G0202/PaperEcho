import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomicJson, readBoundedJson } from '../lib/atomic_json.mjs';
import { migrateApplicationConfig } from '../lib/application_config_migration.mjs';
import { DOMAIN_SECTIONS } from '../lib/application_config.mjs';
import { parseEnvFile } from '../lib/env_file_parser.mjs';
import { currentPaperFeedback } from '../lib/control_feedback_service.mjs';
import { buildRatingFeedbackEvidence } from '../lib/rating_feedback_evidence.mjs';
import { sha256, BACKUP_LIMITS } from '../lib/backup_format.mjs';
import { backupSafePath, readBackupFile } from '../lib/backup_service.mjs';
import { sourceStatePath } from '../stage1/source_state.mjs';

const codeRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fail = code => Object.assign(new Error(code), { code });
const hash = value => sha256(Buffer.from(JSON.stringify(value)));
const ABCD = new Set(['A', 'B', 'C', 'D']);
const relative = (base, value) => path.relative(base, value).split(path.sep).join('/') || '.';

function workspacePath(stage, base, value) {
  if (!value) return;
  if (typeof value !== 'string' || path.isAbsolute(value) || /^[A-Za-z]:|[\\\x00-\x1f]/.test(value)) throw fail('MIGRATION_PATH_MAPPING_REQUIRED');
  const target = path.resolve(base, value);
  const inside = relative(stage, target);
  if (inside === '..' || inside.startsWith('../') || path.isAbsolute(inside)) throw fail('MIGRATION_PATH_MAPPING_REQUIRED');
  return target;
}

function checkConfigPaths(stage, config) {
  const base = path.join(stage, 'config');
  for (const value of [config.common?.projectRoot, config.common?.sourceState?.root, config.common?.notifications?.receiptStore?.root,
    config.common?.llm?.preferenceConfig, config.common?.llm?.translationConfig, config.local?.input, config.local?.outputRoot, config.local?.feedback]) {
    workspacePath(stage, base, value);
  }
  if (config.local?.feedback) throw fail('MIGRATION_LEGACY_LOCAL_FEEDBACK_INPUT_REVIEW');
}

function checkHistoricalEvents(state) {
  const latest = new Map();
  const olderManual = new Set();
  if (state.schemaVersion !== 1 || !Array.isArray(state.history)) throw fail('MIGRATION_FEEDBACK_FORMAT_UNSUPPORTED');
  for (const [index, entry] of state.history.entries()) {
    if (!entry || typeof entry.identity !== 'string' || !entry.identity || !Array.isArray(entry.keys) || !entry.keys.includes(entry.identity)
        || entry.keys.some(key => typeof key !== 'string') || entry.revision !== index + 1 ||
        !['manual_grade', 'manual_grade_undo', 'paper_feedback'].includes(entry.kind) ||
        entry.kind === 'manual_grade' && !ABCD.has(entry.manual_grade)) throw fail('MIGRATION_FEEDBACK_FORMAT_UNSUPPORTED');
    if (entry.kind === 'manual_grade' || entry.kind === 'manual_grade_undo') olderManual.add(entry.identity);
    latest.set(entry.identity, entry.kind);
  }
  // Old write-only v2.6 projected the last event per identity. A later
  // relative event can shadow a grade there and has no equivalent ABCD fact.
  for (const [identity, kind] of latest) {
    if (kind === 'paper_feedback' && olderManual.has(identity)) throw fail('MIGRATION_FEEDBACK_ORDER_REVIEW_REQUIRED');
  }
}

function feedbackFacts(state) {
  const decisions = currentPaperFeedback(state).map(entry => [hash(entry.identity), entry.manual_grade, entry.decisionRevision,
    entry.rating_action || null, entry.zotero_sync ? hash(entry.zotero_sync) : null]);
  const eligible = buildRatingFeedbackEvidence(state).filter(row => row.eligible_for_learning);
  return {
    events: state.history.length, decisions: decisions.filter(entry => ABCD.has(entry[1])).length,
    unknownRelative: state.history.filter(event => event.kind === 'paper_feedback').length,
    decisionsSha256: hash(decisions), learningIdsSha256: hash(eligible.map(row => row.id)),
    learnableDecisions: eligible.length, bindingsAndIntents: decisions.filter(entry => entry[4]).length,
  };
}

async function runtimeFacts(stage, manifest, config) {
  const base = path.join(stage, 'config');
  const project = workspacePath(stage, base, config.common?.projectRoot) || stage;
  const local = manifest.mode === 'local'
    ? workspacePath(stage, base, config.local?.outputRoot) || path.join(stage, 'review_results', 'local')
    : null;
  const research = path.join(local || project, 'review_results');
  const root = path.join(research, '文献评价');
  const runs = path.join(local || root, 'runs');
  if (relative(stage, research) !== manifest.roots.research || relative(stage, root) !== manifest.roots.review
      || !manifest.roots.runRoots.includes(relative(stage, runs))) throw fail('MIGRATION_OWNER_ROOT_CHANGED');
  const feedback = await readBoundedJson(stage, path.join(root, 'paper_feedback.json'), { maxBytes: BACKUP_LIMITS.fileBytes })
    || { schemaVersion: 1, history: [] };
  checkHistoricalEvents(feedback);
  const suggestions = await readBoundedJson(stage, path.join(root, 'standards_rule_suggestions_log.json'), { maxBytes: BACKUP_LIMITS.fileBytes });
  const decisions = suggestions?.suggestions || [];
  if (!Array.isArray(decisions)) throw fail('MIGRATION_RULE_SUGGESTIONS_INVALID');
  const watermarks = [];
  const reports = [];
  const sourceRoot = workspacePath(stage, path.dirname(path.join(stage, manifest.configEntry)), config.common?.sourceState?.root)
    || path.join(stage, manifest.roots.research, 'source_state');
  for (const file of manifest.files) {
    const basename = path.posix.basename(file.path);
    if (file.path.includes('/schedule_decisions/')) throw fail('MIGRATION_SCHEDULE_CLAIM_REVIEW_REQUIRED');
    if (basename === 'operation_ledger.json' || basename === 'run_group.json') {
      const value = await readBoundedJson(stage, path.join(stage, file.path), { maxBytes: BACKUP_LIMITS.fileBytes });
      if (value?.status !== 'completed') throw fail('MIGRATION_NONTERMINAL_RUN_REVIEW_REQUIRED');
      reports.push([value.runId, value.status, value.mode || value.pipelineMode, file.sha256]);
    }
    if (file.path.startsWith(relative(stage, sourceRoot) + '/')) {
      const value = await readBoundedJson(stage, path.join(stage, file.path), { maxBytes: BACKUP_LIMITS.fileBytes });
      if (value?.schemaVersion !== 1 || sourceStatePath({ stateRoot: sourceRoot, profile: value.profile,
        source: value.source, queryHash: value.queryHash }) !== path.join(stage, file.path)) throw fail('MIGRATION_SOURCE_STATE_UNVERIFIED');
      watermarks.push([value.profile, value.source, value.queryHash, file.sha256]);
    }
  }
  return {
    feedback: feedbackFacts(feedback),
    ruleStatusSha256: hash(decisions.map(item => [item.id, item.status])),
    learningCheckpointSha256: hash(suggestions?.rating_learning || null),
    watermarks: watermarks.length, watermarksSha256: hash(watermarks),
    completedArtifacts: reports.length, completedArtifactsSha256: hash(reports),
    retainedBusinessFilesSha256: hash(manifest.files.filter(file => !['secrets', 'config'].includes(file.owner)).map(file => [file.path, file.sha256])),
  };
}


export async function persistHistoricalFeedbackAdmissions({ manifest, manifestSha256, source, destination = source }) {
  if (!['desktop', 'web'].includes(manifest.mode)) return null;
  const { ReviewQueryService } = await import('../lib/control_review_query_service.mjs');
  const query = context => new ReviewQueryService({ root: context.projectRoot, context });
  const runRoot = relative(source.workspaceRoot, source.runRoot);
  const runIds = new Set(manifest.files.flatMap(file =>
    path.posix.dirname(path.posix.dirname(file.path)) === runRoot && path.posix.basename(file.path) === 'run_group.json'
      ? [path.posix.basename(path.posix.dirname(file.path))] : []));
  const state = await query(source).importHistoricalAdmissions(manifest.mode, runIds, manifestSha256, query(destination));
  return { path: path.posix.join(manifest.roots.review, `feedback-admissions-${manifest.mode}.json`), sha256: hash(state) };
}

export async function convertHistoricalWorkspace({ stage, manifest, signal, checkpoint = async () => {} }) {
  const configFile = path.join(stage, manifest.configEntry);
  const original = await readBoundedJson(stage, configFile);
  checkConfigPaths(stage, original);
  if (original.mode && original.mode !== manifest.mode) throw fail('MIGRATION_MODE_MISMATCH');
  const dotenv = await readBoundedBytesForEnvironment(stage);
  for (const key of Object.keys(dotenv)) {
    if (/^PAPERECHO_(?:LAYOUT|WORKSPACE_ID|APPLICATION_CONFIG)$|^ZOTERO_EXE$/i.test(key)) throw fail('MIGRATION_ENV_MAPPING_REQUIRED');
    if (/(?:ROOT|PATH|FILE|DIR|OPTIONS)$/i.test(key) && !/^(?:TITLE_TRANSLATION|PREFERENCE_LEARNING)_(?:CONFIG_PATH|PROMPT_FILE)$/.test(key)) throw fail('MIGRATION_ENV_MAPPING_REQUIRED');
    if (/_(?:CONFIG_PATH|PROMPT_FILE)$/.test(key)) throw fail('MIGRATION_EXTERNAL_MODEL_FILE_REVIEW_REQUIRED');
  }
  const savedSections = {};
  for (const [name, section] of Object.entries(DOMAIN_SECTIONS)) {
    const saved = original.schemaVersion >= 3 ? original[section] : await readBoundedJson(stage, path.join(stage, 'config', name));
    if (saved) savedSections[section] = section === 'rss' && Array.isArray(saved) ? { sources: saved } : saved;
    if (['translation', 'preference'].includes(section) && saved?.prompt_file) {
      const prompt = workspacePath(stage, stage, saved.prompt_file);
      if (relative(stage, prompt) !== (section === 'translation' ? 'config/prompt-title-translation.md' : 'config/prompt-preference-learning.md')) {
        throw fail('MIGRATION_CUSTOM_PROMPT_REVIEW_REQUIRED');
      }
      if (manifest.files.some(file => file.path === relative(stage, prompt))) throw fail('MIGRATION_CUSTOM_PROMPT_REVIEW_REQUIRED');
    }
  }
  const before = await runtimeFacts(stage, manifest, original);
  await checkpoint('before-conversion');
  signal?.throwIfAborted();
  await migrateApplicationConfig({ root: stage, configPath: configFile, prepare(candidate) {
    candidate.mode = manifest.mode;
    for (const [section, name] of [['translation', 'prompt-title-translation.md'], ['preference', 'prompt-preference-learning.md']]) {
      const configured = candidate[section]?.prompt_file;
      if (configured === path.join(codeRoot, 'config', name)) candidate[section].prompt_file = 'config/' + name;
      else if (configured && configured !== 'config/' + name) throw fail('MIGRATION_CUSTOM_PROMPT_REVIEW_REQUIRED');
    }
    checkConfigPaths(stage, candidate);
  } });
  const candidate = await readBoundedJson(stage, configFile);
  if (candidate.schemaVersion !== 6 || candidate.mode !== manifest.mode) throw fail('MIGRATION_CONFIG_READBACK_FAILED');
  for (const [name, previous] of Object.entries(savedSections)) {
    if (['translation', 'preference'].includes(name)) continue; // model coercions belong to the formal config migrator
    if (hash(candidate[name]) !== hash(previous)) throw fail('MIGRATION_DOMAIN_DATA_MISMATCH');
  }
  await checkpoint('before-verification');
  for (const file of manifest.files.filter(file => file.path !== manifest.configEntry)) {
    const target = path.join(stage, file.path);
    await backupSafePath(target);
    const content = await readBackupFile(target, BACKUP_LIMITS.fileBytes);
    try { if (sha256(content) !== file.sha256) throw fail('MIGRATION_OWNER_READBACK_FAILED'); }
    finally { content.fill(0); }
  }
  const after = await runtimeFacts(stage, manifest, candidate);
  if (hash(before) !== hash(after)) throw fail('MIGRATION_BUSINESS_FACT_MISMATCH');
  const reviewRoot = path.join(stage, manifest.roots.review);
  const feedbackAdmissions = await persistHistoricalFeedbackAdmissions({
    manifest, manifestSha256: hash(manifest), source: {
      workspaceRoot: stage, reviewRoot, researchRoot: path.join(stage, manifest.roots.research),
      projectRoot: workspacePath(stage, path.join(stage, 'config'), candidate.common?.projectRoot) || stage,
      runRoot: path.join(reviewRoot, 'runs'), mode: manifest.mode,
    },
  });
  const evidence = { schemaVersion: 1, feedbackAdmissions, configBefore: original.schemaVersion, configAfter: candidate.schemaVersion,
    mode: manifest.mode, before, after, originalConfigSha256: hash(original), canonicalConfigSha256: hash(candidate), relativeFeedbackReplay: 'preserved-without-replay' };
  await writeAtomicJson(path.join(stage, '.paperecho-migration-facts.json'), evidence);
  return evidence;
}

async function readBoundedBytesForEnvironment(stage) {
  const envFile = path.join(stage, '.env');
  await backupSafePath(envFile);
  let content;
  try {
    content = await readBackupFile(envFile, 1048576);
    return parseEnvFile(content.toString('utf8'));
  } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  finally { content?.fill(0); }
}
