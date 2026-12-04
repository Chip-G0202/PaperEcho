import test from 'node:test';
import { RATING_STANDARD_VERSION } from '../tools/lib/grade_primitives.mjs';
import { isWritebackEligibleItem } from '../tools/lib/pipeline_stage_support.mjs';
import { classifyLiterature } from '../tools/stage1/semantic_grade_synthesis.mjs';
import '../../tests/research_evaluation.test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { FeedbackService, readCanonicalFeedback, canonicalFeedbackPath, canonicalFeedbackActionRows, currentLegacyPaperFeedback, projectPaperRating, manualGradeFeedback } from '../tools/lib/control_feedback_service.mjs';
import { importLegacyWorkbook } from '../tools/lib/control_legacy_feedback_adapter.mjs';
import { ConfigService, validateSetting } from '../tools/lib/control_config_service.mjs';
import { validateRunnerConfigObject } from '../tools/runner/config_loader.mjs';
import { loadRssSources } from '../tools/lib/literature_config.mjs';
import { parseRssItems } from '../tools/stage1/retrieval_step.mjs';
import { getReviewDisplayMetadata } from '../tools/lib/review_display_metadata.mjs';
import { getTranslationConfig } from '../tools/lib/title_translation_support.mjs';
import { getPreferenceLearningConfig } from '../tools/lib/preference_learning_support.mjs';
import { RuleSuggestionService } from '../tools/lib/control_rule_suggestion_service.mjs';
import { generateRuleSuggestionsFromFeedback } from '../tools/lib/screening_standards_rule_suggestions.mjs';
import { SecretService } from '../tools/lib/control_credentials_service.mjs';
import { processResearchEvaluation, processManualStandardEvaluation } from '../tools/stage1/manual_standard_evaluation.mjs';
import { syncScreeningStandardsDocx, processUserSuggestionDecisions } from '../tools/stage1/screening_standards_docx.mjs';
import { ruleSuggestionsLogPath } from '../tools/lib/screening_standards_paths.mjs';
import { writeUnifiedPendingRuleSuggestions } from '../tools/lib/unified_pending_rule_suggestions.mjs';

const base = fileURLToPath(new URL('../../tests/runs/control-services/', import.meta.url));
async function fixture(t) {
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'case-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  await fs.mkdir(path.join(root, 'config'));
  await fs.writeFile(path.join(root, 'screening_standards.md'), '# 文献筛选标准\n\n## 优先关注\n\n* 基线规则\n\n## 相对降权\n');
  return root;
}
const paper = { doi: '10.1234/example', title: '中文 & 特殊字符 <script> — 文献' };

test('rule active projection preserves all 36 history records, metadata and decision replay', async (t) => {
  const root = await fixture(t);
  const history = ['accepted', 'rejected', 'revised'].flatMap((status, group) => Array.from({ length: [20, 10, 3][group] }, (_, i) => ({ id: `${status}-${i}`, status, rule_text: '历史筛选规则', processed_at: '2026-09-01', decision_history: [{ decision: status }] })));
  const active = ['pending', 'pending', 'candidate'].map((status, i) => ({ id: `active-${i}`, status, rule_text: `优先关注合成研究方向${i}`, target: 'screening_standards.md', change_type: 'add_rule' }));
  const file = ruleSuggestionsLogPath(root);
  await fs.writeFile(file, JSON.stringify({ suggestions: [...history, ...active] }));
  const before = await fs.readFile(file, 'utf8');
  const service = new RuleSuggestionService({ reviewRoot: root });
  assert.equal((await service.list()).length, 36);
  assert.deepEqual((await service.listPending()).map(item => item.id), active.map(item => item.id));
  assert.equal(await fs.readFile(file, 'utf8'), before);
  const input = { id: 'active-0', decision: 'accepted', humanApproval: true };
  await service.decide(input);
  assert.equal((await service.decide(input)).duplicate, true);
  assert.equal((await service.listPending()).length, 2);
  assert.equal((await service.list()).length, 36);
  assert.deepEqual((await service.readLog()).suggestions.slice(0, history.length), history);
  await fs.writeFile(file, JSON.stringify({ suggestions: [{ id: 'old', status: 'superseded', processed_at: 'preserved' }, { id: 'expired', status: 'expired', decision_history: ['preserved'] }] }));
  assert.equal((await service.listPending()).length, 0);
  assert.equal((await service.list()).length, 2);
});

test('unsupported accept fails without recording success; reject remains available', async (t) => {
  const root = await fixture(t);
  const service = new RuleSuggestionService({ reviewRoot: root });
  const file = ruleSuggestionsLogPath(root);
  await fs.writeFile(file, JSON.stringify({ suggestions: [{ id: 'high', status: 'pending', target: 'pubmed_pmc_search.json', risk_level: 'high', rule_text: '删除检索词' }] }));
  const before = await fs.readFile(path.join(root, 'screening_standards.md'), 'utf8');
  const input = { id: 'high', decision: 'accepted', humanApproval: true };
  await assert.rejects(service.decideWithReceipt(input), /FORMAL_MUTATION_OWNER_UNVERIFIED/);
  const [item] = await new RuleSuggestionService({ reviewRoot: root }).list();
  assert.equal(item.status, 'pending'); assert.equal(item.decision_history, undefined);
  assert.equal(item.decision_receipt, undefined);
  assert.equal(await fs.readFile(path.join(root, 'screening_standards.md'), 'utf8'), before);
  await service.decideWithReceipt({ ...input, decision: 'rejected' });
  assert.equal((await service.list())[0].decision_receipt, undefined);
});

test('suggestion quality rejects placeholders and English prose, retains Chinese technical rules', async () => {
  const { generateUnifiedPendingRuleSuggestions } = await import('../tools/lib/unified_pending_rule_suggestions.mjs');
  const rules = ['优先关注example topic term 038相关研究', '优先关注\uFFFD研究', 'Prefer animal studies with strong mechanism evidence', '优先关注 EGFR 机制研究'];
  const result = generateUnifiedPendingRuleSuggestions({ legacySuggestions: rules.map((rule_text) => ({ rule_text })) });
  assert.equal(result.invalid_content_count, 3); assert.equal(result.added_count, 1);
  assert.equal(result.added[0].rule_text, rules[3]);
});
test('historical relative feedback never generates a fixed discipline rule', () => {
  const feedbackSignals = ['Cell line study A', 'Cell line study B', 'Plant engineering', 'Theory of education']
    .map(english_title => ({ feedback:'drop', english_title }));
  assert.deepEqual(generateRuleSuggestionsFromFeedback({ feedbackSignals }),
    { suggestions:[], reason:'structured_rating_evidence_required' });
});
test('malformed historical suggestion cannot be accepted but can be revised or rejected', async (t) => {
  const root = await fixture(t);
  const file = ruleSuggestionsLogPath(root);
  await fs.writeFile(file, JSON.stringify({ suggestions: [
    { id: 'bad', status: 'pending', target: 'screening_standards.md', rule_text: '优先关注example topic term 038相关研究' },
    { id: 'other', status: 'pending', target: 'screening_standards.md', rule_text: 'Prefer animal studies with strong evidence' },
  ] }));
  const service = new RuleSuggestionService({ reviewRoot: root });
  await assert.rejects(service.decideWithReceipt({ id: 'bad', decision: 'accepted', humanApproval: true }), /SUGGESTION_CONTENT_INVALID/);
  assert.equal((await service.list()).find((entry) => entry.id === 'bad').decision_receipt, undefined);
  await service.decide({ id: 'bad', decision: 'revised', revisedRule: '优先关注体外细胞实验研究', humanApproval: true });
  await service.decide({ id: 'other', decision: 'rejected', humanApproval: true });
  assert.match(await fs.readFile(path.join(root, 'screening_standards.md'), 'utf8'), /优先关注体外细胞实验研究/);
});
const input = (requestId, value = 'relevant') => ({ kind: 'paper_feedback', paper, requestId, value });
test('paper feedback history/current, duplicate, conflict, identity and atomic failure', async (t) => {
  const root = await fixture(t);
  const service = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false });
  assert.equal((await service.submit(input('one'))).revision, 1);
  assert.equal((await service.submit(input('one'))).duplicate, true);
  await assert.rejects(service.submit(input('one', 'irrelevant')), /CONFLICT/);
  await service.submit(input('two', 'do_not_recommend_similar'));
  assert.equal((await service.current())[0].feedback, 'drop');
  assert.equal((await readCanonicalFeedback(root)).history.length, 2);
  const actionRows = canonicalFeedbackActionRows(await readCanonicalFeedback(root), root);
  assert.equal(actionRows.length, 1);
  assert.equal(actionRows[0].feedback, 'drop');
  assert.equal(actionRows[0].doi, '10.1234/example');
  assert.equal(actionRows[0].title_key, '');
  await assert.rejects(service.submit({ ...input('bad'), paper: { title: 'only title' } }), /IDENTITY/);
  const before = await fs.readFile(canonicalFeedbackPath(root), 'utf8');
  const failing = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false, atomicOptions: { renameImpl: async () => { throw new Error('injected'); } } });
  await assert.rejects(failing.submit(input('fail')), /injected/);
  assert.equal(await fs.readFile(canonicalFeedbackPath(root), 'utf8'), before);
  assert.equal((await fs.readdir(root)).some((name) => name.endsWith('.tmp')), false);
  await assert.rejects(service.submitPaperBatch([input('batch'), { ...input('invalid'), paper: {} }]), /IDENTITY/);
  assert.equal(await fs.readFile(canonicalFeedbackPath(root), 'utf8'), before);
});
test('concurrent feedback submissions retain both revisions', async (t) => {
  const root = await fixture(t);
  const service = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false });
  await Promise.all([service.submit(input('a')), service.submit(input('b', 'maybe'))]);
  assert.equal((await readCanonicalFeedback(root)).history.length, 2);
});
test('historical unversioned manual grade keeps system evidence and derives the legacy learning action', async (t) => {
  const root = await fixture(t);
  const service = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false });
  const reviewed = { ...paper, final_grade: 'C', rule_grade: 'B', llm_review_grade: 'D' };
  await service.submit({ kind: 'manual_grade', paper: reviewed, manualGrade: 'A', requestId: 'manual-a' });
  await service.submit({ kind: 'manual_grade', paper: reviewed, manualGrade: 'D', requestId: 'manual-d' });
  const state = await readCanonicalFeedback(root);
  assert.deepEqual(state.history.map((entry) => entry.manual_grade), ['A', 'D']);
  assert.deepEqual(state.history.map((entry) => entry.original_final_grade), ['C', 'C']);
  assert.deepEqual(state.history.map((entry) => entry.feedback), ['upgrade', 'drop']);
  assert.deepEqual([reviewed.rule_grade, reviewed.llm_review_grade, reviewed.final_grade], ['B', 'D', 'C']);
  assert.equal(canonicalFeedbackActionRows(state, root)[0].feedback, 'drop');
  assert.equal(manualGradeFeedback('B', 'B'), 'keep');
  assert.equal(manualGradeFeedback('B', 'C'), 'downgrade');
  await assert.rejects(service.submit({ kind: 'manual_grade', paper: reviewed, manualGrade: 'E', requestId: 'manual-invalid' }), /MANUAL_GRADE_INVALID/);
});
test('legacy XLSX one-way import is idempotent and does not modify source', async (t) => {
  const root = await fixture(t);
  const file = path.join(root, 'weekly.xlsx');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('每日反馈');
  sheet.addRows([['DOI', '英文标题', '反馈'], [paper.doi, paper.title, 'upgrade']]);
  await book.xlsx.writeFile(file);
  const before = await fs.readFile(file);
  const service = new FeedbackService({ reviewRoot: root, requireVersionedRatings: false });
  assert.equal((await importLegacyWorkbook(file, service)).imported, 1);
  assert.equal((await importLegacyWorkbook(file, service)).duplicate, 1);
  assert.deepEqual(await fs.readFile(file), before);
  sheet.addRow(['', 'ambiguous title', 'drop']);
  await book.xlsx.writeFile(file);
  assert.equal((await importLegacyWorkbook(file, service)).imported, 0);
  assert.equal((await readCanonicalFeedback(root)).history.length, 1);
});
test('config valid round trip and invalid/verification failure preserve old values', async (t) => {
  const root = await fixture(t);
  const file = path.join(root, 'config', 'title_translation.config.json');
  await fs.writeFile(file, JSON.stringify({ model: 'old', temperature: 0 }));
  const reviewFile = path.join(root, 'config', 'review-workflow-rules.json');
  await fs.writeFile(reviewFile, JSON.stringify({ llm_review: { preference_learning_enabled: true } }));
  const service = new ConfigService({ root });
  assert.equal((await service.list()).find((entry) => entry.id === 'translation.enabled').value, true);
  await service.update('preference.enabled', false);
  assert.equal(JSON.parse(await fs.readFile(reviewFile)).llm_review.preference_learning_enabled, false);
  await service.update('translation.model', 'new');
  assert.equal(JSON.parse(await fs.readFile(file)).model, 'new');
  await service.updateMany([{ id: 'translation.enabled', value: false }, { id: 'review.enabled', value: true }]);
  assert.equal(JSON.parse(await fs.readFile(file)).enabled, false);
  assert.equal(JSON.parse(await fs.readFile(reviewFile)).llm_review.grade_review_enabled, true);
  await assert.rejects(service.update('translation.temperature', 9), /INVALID/);
  let calls = 0;
  const failing = new ConfigService({ root, verify: async () => { if (++calls === 2) throw new Error('verify'); } });
  await assert.rejects(failing.update('translation.model', 'bad'), /verify/);
  assert.equal(JSON.parse(await fs.readFile(file)).model, 'new');
  await assert.rejects(service.update('../outside', true), /UNKNOWN/);
  await assert.rejects(service.update('rss.sources', [{ name: 'bad', url: 'javascript:alert(1)', enabled: true }]), /INVALID/);
  await assert.rejects(service.updateMany([{ id: 'translation.model', value: 'one' }, { id: 'translation.model', value: 'two' }]), /BATCH_INVALID/);
});
test('RSS venue round trips through legacy and canonical owners without changing other Settings', async (t) => {
  for (const schemaVersion of [1, 2, 3, 4, 5, 6]) {
    const root = await fixture(t);
    const file = path.join(root, 'config', 'paperecho.config.json');
    const legacyFile = path.join(root, 'config', 'rss_sources.json');
    const old = [{ name: 'Combined research feed', url: 'https://example.org/rss?query=research&facet-journal-id=123', enabled: true }];
    const config = { schemaVersion, mode: 'local', common: {}, local: { enabled: true }, ...(schemaVersion >= 3 ? { rss: { sources: old }, translation: { model: 'unchanged' } } : {}) };
    await fs.writeFile(file, JSON.stringify(config));
    await fs.writeFile(legacyFile, JSON.stringify({ sources: old }));
    const service = new ConfigService({ root, env: {} });
    const listed = () => service.list().then(rows => rows.find(row => row.id === 'rss.sources').value);
    assert.deepEqual(await listed(), old);
    assert.equal(loadRssSources({ root }).sources[0].publicationTitle, undefined);
    const next = [
      { ...old[0], publicationTitle: 'Journal of Neuroinflammation' },
      { name: 'Combined source', url: 'https://example.org/combined', enabled: true, publicationTitle: '' },
      { name: 'Legacy source', url: 'http://example.org/legacy', enabled: false },
    ];
    await service.update('rss.sources', next);
    assert.deepEqual(await listed(), next);
    await service.update('rss.sources', (await listed()).map(source => ({ ...source, enabled: !source.enabled })));
    await service.update('rss.sources', next);
    assert.deepEqual(await listed(), next);
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (schemaVersion >= 3) { const { rss, ...rest } = saved; const { rss: originalRss, ...originalRest } = config; assert.deepEqual(rest, originalRest); }
    else assert.deepEqual(saved, config);
    assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), { sources: schemaVersion >= 3 ? old : next });
    const source = loadRssSources({ root }).sources[0];
    const [item] = parseRssItems('<rss><channel><title>Latest Results</title><item><title>Synthetic paper</title></item></channel></rss>', source.url, source);
    assert.equal(item.publicationTitle, next[0].publicationTitle);
    assert.equal(getReviewDisplayMetadata(item).journal, next[0].publicationTitle);
    assert.equal(item.feed_title, 'Latest Results'); assert.equal(item.feed_name, old[0].name); assert.equal(item.feed_url, old[0].url);
  }
});
test('RSS Settings accept public query parameters and reject unsafe URLs before saving', async (t) => {
  const root = await fixture(t); const file = path.join(root, 'config', 'rss_sources.json');
  const source = { name: 'Public feed', url: 'https://example.org/rss?facet-journal-id=123&query=%28brain+OR+cell%29&search-within=Journal', enabled: true };
  await fs.writeFile(file, JSON.stringify({ sources: [source] }));
  const service = new ConfigService({ root, env: {} });
  await service.update('rss.sources', [source]);
  const before = await fs.readFile(file, 'utf8');
  const unsafe = ['not a URL', 'javascript:alert(1)', 'file:///tmp/feed', 'ftp://example.org/feed', 'https://user:password@example.org/rss', 'https://example.org/rss#fragment', 'https://localhost/rss', 'https://service.local/rss', 'https://service.internal/rss', 'https://127.1/rss', 'https://[::1]/rss', 'https://10.0.0.1/rss', 'https://example.org/rss?query=%0Ahidden', 'https://example.org/%0dhidden', 'https://example.org/rss?query=%250ahidden', 'https://example.org/rss\n', 'https://example.org\\feed'];
  for (const name of ['token', 'access_token', 'api_key', 'apiKey', 'password', 'secret', 'key', 'authorization', 'credential', 'signature', 'auth', 'access_key', 'pwd', '%74oken']) unsafe.push(`https://example.org/rss?${name}=synthetic-value`);
  for (const url of unsafe) {
    await assert.rejects(service.update('rss.sources', [{ ...source, url }]), /SETTING_VALUE_INVALID/);
    assert.equal(await fs.readFile(file, 'utf8'), before);
  }
  await assert.rejects(service.update('translation.endpoint', 'https://example.org/api?query=public'), /SETTING_VALUE_INVALID/);
});
test('RSS publication title schema accepts absent/empty values and rejects noise or unsafe metadata', async (t) => {
  const root = await fixture(t); const file = path.join(root, 'config', 'rss_sources.json');
  const definition = { type: 'rss', validation: {} };
  const source = { name: 'Combined feed', url: 'https://example.org/rss', enabled: true };
  for (const publicationTitle of [undefined, '', 'Journal of Neuroinflammation', 'Science Advances']) {
    const sources = [{ ...source, ...(publicationTitle === undefined ? {} : { publicationTitle }) }];
    assert.doesNotThrow(() => validateSetting(definition, sources));
    assert.doesNotThrow(() => validateRunnerConfigObject({ schemaVersion: 6, rss: { sources } }));
  }
  for (const publicationTitle of [null, 12, {}, 'x'.repeat(201), 'RSS', 'Latest Results', 'Table of Contents', '<b>Journal</b>', '&lt;script&gt;', 'https://example.org/journal', 'Journal\nName', 'Journal\u200bName']) {
    const sources = [{ ...source, publicationTitle }];
    assert.throws(() => validateSetting(definition, sources), /SETTING_VALUE_INVALID/);
    assert.throws(() => validateRunnerConfigObject({ schemaVersion: 6, rss: { sources } }), /APPLICATION_CONFIG_VALUE_INVALID/);
    await fs.writeFile(file, JSON.stringify({ sources }));
    assert.throws(() => loadRssSources({ root }), /RSS_PUBLICATION_TITLE_INVALID/);
  }
});
test('missing model owners remain configurable and initialize atomically on first save', async (t) => {
  const root = await fixture(t); const service = new ConfigService({ root });
  const listed = await service.list();
  for (const id of ['translation.enabled', 'translation.model', 'review.enabled', 'preference.enabled', 'preference.model']) assert.equal(listed.find((entry) => entry.id === id).available, true);
  await service.update('translation.enabled', false);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'config', 'title_translation.config.json'), 'utf8')).enabled, false);
  await service.updateMany([{ id: 'review.master', value: true }, { id: 'review.enabled', value: true }, { id: 'preference.enabled', value: true }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'config', 'review-workflow-rules.json'), 'utf8')).llm_review, { enabled: true, grade_review_enabled: true, preference_learning_enabled: true });
});
test('v2.3 model config paths and review master switch use the same formal owners as the workflow', async (t) => {
  const root = await fixture(t);
  const translation = path.join(root, 'legacy-translation.json');
  const preference = path.join(root, 'legacy-preference.json');
  const review = path.join(root, 'config', 'review-workflow-rules.json');
  await fs.writeFile(translation, JSON.stringify({ model: 'legacy-translation', endpoint: 'https://translation.example/v1/chat/completions', temperature: 0.2 }));
  await fs.writeFile(preference, JSON.stringify({ model: 'legacy-preference', endpoint: 'https://preference.example/v1/chat/completions', temperature: 0.3 }));
  await fs.writeFile(review, JSON.stringify({ llm_review: { enabled: false, grade_review_enabled: true, preference_learning_enabled: true } }));
  const env = { TITLE_TRANSLATION_CONFIG_PATH: translation, PREFERENCE_LEARNING_CONFIG_PATH: preference };
  const service = new ConfigService({ root, env });
  const listed = await service.list();
  assert.equal(listed.find((entry) => entry.id === 'translation.model').value, 'legacy-preference');
  assert.equal(listed.find((entry) => entry.id === 'preference.model').value, 'legacy-preference');
  assert.equal(listed.find((entry) => entry.id === 'review.master').value, false);
  await service.updateMany([
    { id: 'translation.model', value: 'saved-translation' },
    { id: 'preference.model', value: 'saved-preference' },
    { id: 'review.master', value: true },
    { id: 'review.enabled', value: true },
    { id: 'preference.enabled', value: true },
  ]);
  assert.equal(getTranslationConfig({ env }).model, 'saved-preference');
  assert.equal(getPreferenceLearningConfig({ env }).model, 'saved-preference');
  assert.equal(JSON.parse(await fs.readFile(translation, 'utf8')).model, 'saved-translation');
  assert.equal(JSON.parse(await fs.readFile(preference, 'utf8')).model, 'saved-preference');
  const workflowRules = JSON.parse(await fs.readFile(review, 'utf8')).llm_review;
  assert.equal(workflowRules.enabled && workflowRules.grade_review_enabled && workflowRules.preference_learning_enabled, true);
  await assert.rejects(fs.access(path.join(root, 'config', 'title_translation.config.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, 'config', 'preference_learning.config.json')), { code: 'ENOENT' });
});
test('config batch rolls every owner back when post-write verification fails', async (t) => {
  const root = await fixture(t); const translation = path.join(root, 'config', 'title_translation.config.json'); const review = path.join(root, 'config', 'review-workflow-rules.json');
  await fs.writeFile(translation, JSON.stringify({ model: 'old' })); await fs.writeFile(review, JSON.stringify({ llm_review: { grade_review_enabled: false } }));
  let calls = 0; const service = new ConfigService({ root, verify: async () => { calls += 1; if (calls === 3) throw new Error('post-write'); } });
  await assert.rejects(service.updateMany([{ id: 'translation.model', value: 'new' }, { id: 'review.enabled', value: true }]), /post-write/);
  assert.equal(JSON.parse(await fs.readFile(translation)).model, 'old'); assert.equal(JSON.parse(await fs.readFile(review)).llm_review.grade_review_enabled, false);
});
test('runner settings remain available before first local config and initialize through the formal owner', async (t) => {
  const root = await fixture(t);
  const example = path.join(root, 'config', 'paperecho.config.example.json');
  await fs.writeFile(example, JSON.stringify({ schemaVersion: 2, mode: null, profile: 'standard', common: {}, desktop: { enabled: false }, web: { enabled: false, userId: null }, local: { enabled: false, input: null, outputRoot: null, feedback: null } }));
  const service = new ConfigService({ root, runtimeMode: 'desktop' });
  const mode = (await service.list()).find((entry) => entry.id === 'runtime.mode');
  assert.equal(mode.available, true); assert.equal(mode.ownerPresent, false); assert.equal(mode.effectiveValue, 'desktop');
  await service.updateMany([{ id: 'runtime.mode', value: 'local' }, { id: 'local.input', value: 'fixture.jsonl' }, { id: 'local.output', value: 'fixture-output' }]);
  const saved = JSON.parse(await fs.readFile(path.join(root, 'config', 'paperecho.config.json'), 'utf8'));
  assert.equal(saved.mode, 'local'); assert.equal(saved.local.input, 'fixture.jsonl'); assert.equal(saved.local.outputRoot, 'fixture-output');
});
test('failed first runner settings write removes the newly initialized owner', async (t) => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, 'config', 'paperecho.config.example.json'), JSON.stringify({ schemaVersion: 2, mode: null, profile: 'standard', common: {}, desktop: {}, web: {}, local: {} }));
  let calls = 0; const service = new ConfigService({ root, verify: async () => { if (++calls === 2) throw new Error('post-write'); } });
  await assert.rejects(service.update('runtime.mode', 'desktop'), /post-write/);
  await assert.rejects(fs.access(path.join(root, 'config', 'paperecho.config.json')), { code: 'ENOENT' });
});
test('first Settings migration verifies the requested edit before publication and preserves legacy owners on failure', async t => {
  const root=await fixture(t),target=path.join(root,'config/paperecho.config.json');
  const legacy=path.join(root,'config/title_translation.config.json'),original='{"model":"legacy-unchanged"}\n';await fs.writeFile(legacy,original);
  let staged=false;
  const service=new ConfigService({root,env:{},atomicOptions:{validateTemporary:async temporary=>{
    const candidate=JSON.parse(await fs.readFile(temporary,'utf8'));assert.equal(candidate.mode,'desktop');assert.equal(candidate.weekly.intervalDays,9);staged=true;throw new Error('staged-rejected');
  }}});
  await assert.rejects(service.updateMany([{id:'runtime.mode',value:'desktop'},{id:'weekly.interval',value:9}]),/staged-rejected/);
  assert.equal(staged,true);await assert.rejects(fs.access(target),{code:'ENOENT'});assert.equal(await fs.readFile(legacy,'utf8'),original);
  assert.equal((await fs.readdir(path.dirname(target))).some(name=>name.endsWith('.tmp')),false);
});
test('failed Settings edit during an existing schema upgrade preserves the original canonical bytes',async t=>{
  const root=await fixture(t),target=path.join(root,'config/paperecho.config.json');
  const original=JSON.stringify({schemaVersion:3,mode:'local',profile:'standard',common:{},desktop:{},web:{},local:{input:'input.json',outputRoot:'output'}})+'\n';await fs.writeFile(target,original);
  const service=new ConfigService({root,env:{},atomicOptions:{validateTemporary:async()=>{throw new Error('upgrade-edit-rejected');}}});
  await assert.rejects(service.update('runtime.mode','desktop'),/upgrade-edit-rejected/);assert.equal(await fs.readFile(target,'utf8'),original);
});
test('first Settings edit migrates only the explicitly selected canonical owner',async t=>{
  const root=await fixture(t),target=path.join(root,'selected-owner.json');
  const service=new ConfigService({root,env:{PAPERECHO_APPLICATION_CONFIG:target}});
  await service.update('runtime.mode','desktop');assert.equal(JSON.parse(await fs.readFile(target,'utf8')).mode,'desktop');
  await assert.rejects(fs.access(path.join(root,'config/paperecho.config.json')),{code:'ENOENT'});
});
test('suggestion accept/reject/revise use formal owner; high-risk add applies and unverified targets fail closed', async (t) => {
  const root = await fixture(t);
  const suggestions = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, suggestion_id: id, status: 'pending', target: 'screening_standards.md', change_type: 'add_rule', rule_text: `优先关注 ${id}` }));
  suggestions[3].risk_level = 'high'; suggestions[3].decision_receipt = { requested_decision: 'accepted', application_status: 'requires_manual_action' };
  suggestions[4].target = 'review-workflow-rules.json';
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions }));
  const service = new RuleSuggestionService({ reviewRoot: root });
  await assert.rejects(service.decide({ id: 'a', decision: 'accepted' }), /APPROVAL/);
  await service.decide({ id: 'a', decision: 'accepted', humanApproval: true });
  await service.decide({ id: 'b', decision: 'rejected', humanApproval: true });
  await service.decide({ id: 'c', decision: 'revised', revisedRule: '修订后的范围', humanApproval: true });
  assert.match(await fs.readFile(path.join(root, 'screening_standards.md'), 'utf8'), /修订后的范围/);
  await service.decide({ id: 'd', decision: 'accepted', humanApproval: true });
  assert.match(await fs.readFile(path.join(root, 'screening_standards.md'), 'utf8'), /优先关注 d/);
  assert.equal((await service.list()).find((entry) => entry.id === 'd').decision_receipt, undefined);
  await assert.rejects(service.decide({ id: 'e', decision: 'accepted', humanApproval: true }), /UNVERIFIED/);
  const blocked = new RuleSuggestionService({ reviewRoot: root, noFormalRuleApply: true });
  await assert.rejects(blocked.decide({ id: 'e', decision: 'accepted', humanApproval: true }), /NO_FORMAL/);
  assert.deepEqual((await blocked.listPending()).map(item => item.id), ['e']);
  const result = await processUserSuggestionDecisions({ suggestions_table: [['建议ID', '状态'], ['e', 'accept']] }, { reviewRoot: root });
  assert.equal(result.receipts[0].status, 'blocked');
  await writeUnifiedPendingRuleSuggestions(ruleSuggestionsLogPath(root), { suggestions });
  assert.equal((await service.list()).find((entry) => entry.id === 'a').status, 'accepted');
});
test('accepted deletion, revision and PubMed keyword changes update the formal owners', async (t) => {
  const root = await fixture(t);
  const md = path.join(root, 'screening_standards.md');
  await fs.writeFile(md, '# 标准\n\n## 优先关注\n\n* 旧规则\n* 保留规则\n\n## 相对降权\n');
  const pubmed = path.join(root, 'config', 'pubmed_pmc_search.json');
  await fs.writeFile(pubmed, JSON.stringify({ query: '(old OR base)', keyword_groups: { required: [['old', 'base']], optional: ['optional'], negative: [] }, days_back: 10 }));
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions: [
    { id: 'delete', status: 'pending', target: 'screening_standards.md', change_type: 'delete_rule', risk_level: 'high', rule_text: '旧规则' },
    { id: 'revise', status: 'pending', target: 'screening_standards.md', change_type: 'revise_rule', rule_text: '将“保留规则”修改为“优先关注临床机制研究”' },
    { id: 'revise2', status: 'pending', target: 'screening_standards.md', change_type: 'revise_rule', rule_text: '将“优先关注临床机制研究”修改为“优先关注临床研究”' },
    { id: 'keyword', status: 'pending', target: 'pubmed_pmc_search.json', change_type: 'add_keyword', risk_level: 'high', rule_text: '添加必含检索词：新词' },
    { id: 'remove', status: 'pending', target: 'pubmed_pmc_search.json', change_type: 'remove_keyword', risk_level: 'high', rule_text: '移除检索词：optional' },
  ] }));
  const service = new RuleSuggestionService({ reviewRoot: root, pubmedConfigPath: pubmed });
  for (const id of ['delete', 'revise', 'keyword', 'remove']) {
    const receipt = await service.decide({ id, decision: 'accepted', humanApproval: true });
    assert.equal(receipt.application_status, 'applied'); assert.equal(receipt.formal_rules_modified, true);
  }
  assert.equal((await service.decide({ id: 'revise2', decision: 'revised', revisedRule: '优先关注临床转化研究', humanApproval: true })).application_status, 'applied');
  const text = await fs.readFile(md, 'utf8');
  assert.doesNotMatch(text, /旧规则|保留规则|优先关注临床机制研究/); assert.match(text, /优先关注临床转化研究/);
  const search = JSON.parse(await fs.readFile(pubmed, 'utf8'));
  assert.equal(search.days_back, 10);
  assert.deepEqual(search.keyword_groups.required, [['old', 'base'], ['新词']]);
  assert.deepEqual(search.keyword_groups.optional, []);
  assert.match(search.query, /新词/);
  assert.equal((await service.list()).filter((item) => item.status === 'accepted').length, 4);
  assert.equal((await service.list()).find((item) => item.id === 'revise2').status, 'revised');
});
test('ambiguous or custom search changes never mark suggestions accepted', async (t) => {
  const root = await fixture(t);
  const pubmed = path.join(root, 'config', 'pubmed_pmc_search.json');
  await fs.writeFile(pubmed, JSON.stringify({ query: 'custom query', keyword_groups: { required: [['old']], optional: [], negative: [] } }));
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions: [
    { id: 'missing', status: 'pending', target: 'screening_standards.md', change_type: 'delete_rule', rule_text: '不存在的规则' },
    { id: 'custom', status: 'pending', target: 'pubmed_pmc_search.json', change_type: 'add_keyword', rule_text: '添加必含检索词：新词' },
  ] }));
  const service = new RuleSuggestionService({ reviewRoot: root, pubmedConfigPath: pubmed });
  const before = await fs.readFile(pubmed, 'utf8');
  await assert.rejects(service.decide({ id: 'missing', decision: 'accepted', humanApproval: true }), /EXACT_MATCH/);
  await assert.rejects(service.decide({ id: 'custom', decision: 'accepted', humanApproval: true }), /CUSTOM_UNVERIFIED/);
  assert.equal(await fs.readFile(pubmed, 'utf8'), before);
  assert.equal((await service.list()).filter((item) => item.status === 'pending').length, 2);
});
test('substring duplicate and atomic write failure cannot falsely accept a rule', async (t) => {
  const root = await fixture(t);
  const md = path.join(root, 'screening_standards.md');
  await fs.writeFile(md, '# 标准\n\n## 优先关注\n\n* 优先关注临床机制研究\n\n## 相对降权\n');
  await fs.writeFile(ruleSuggestionsLogPath(root), JSON.stringify({ suggestions: [
    { id: 'substring', status: 'pending', target: 'screening_standards.md', change_type: 'add_rule', rule_text: '优先关注临床机制' },
    { id: 'atomic', status: 'pending', target: 'screening_standards.md', change_type: 'add_rule', rule_text: '优先关注组学研究' },
  ] }));
  const before = await fs.readFile(md, 'utf8');
  const service = new RuleSuggestionService({ reviewRoot: root });
  await assert.rejects(service.decide({ id: 'substring', decision: 'accepted', humanApproval: true }), /FORMAL_RULE_APPLY_FAILED/);
  const failing = new RuleSuggestionService({ reviewRoot: root, atomicOptions: { renameImpl: async () => { throw new Error('injected'); } } });
  await assert.rejects(failing.decide({ id: 'atomic', decision: 'accepted', humanApproval: true }), /injected/);
  assert.equal(await fs.readFile(md, 'utf8'), before);
  assert.equal((await service.list()).filter((item) => item.status === 'pending').length, 2);
});
test('text and DOCX evaluation share proposal core, text never changes DOCX', async (t) => {
  const root = await fixture(t);
  const pubmedConfigPath = path.join(root, 'config', 'pubmed_pmc_search.json');
  await fs.writeFile(pubmedConfigPath, JSON.stringify({ keyword_groups: { required: ['test'], optional: [], negative: [] } }));
  const text = '希望增加机制研究';
  await syncScreeningStandardsDocx(root, { pubmedConfigPath, evaluationText: text });
  const docxPath = path.join(root, 'screening_standards.docx');
  const before = await fs.readFile(docxPath);
  const llmClient = async () => ({ rules_added: ['优先关注机制研究'], rules_deleted: [], rules_changed: [], keywords_added: { required: ['EGFR'], optional: [], negative: [] }, keywords_removed: [], negative_keywords_added: [], unmapped_feedback: [] });
  const options = { reviewRoot: root, pubmedConfigPath, llmClient, llmRuntime: { model: 'fixture', endpoint: 'https://fixture.invalid/v1/chat/completions', max_retries: 0 } };
  const direct = await processResearchEvaluation(text, options);
  assert.equal(direct.evaluation_processed, true);
  assert.equal(direct.applied, false);
  assert.deepEqual(await fs.readFile(docxPath), before);
  const legacy = await processManualStandardEvaluation(options);
  assert.equal(legacy.evaluation_text_hash, direct.evaluation_text_hash);
  assert.deepEqual(legacy.rules_added, direct.rules_added);
  assert.ok((await fs.readFile(ruleSuggestionsLogPath(root), 'utf8')).includes('添加必含检索词：EGFR'));
});
test('secret status never returns raw values and redaction removes supplied secrets', async () => {
  const service = new SecretService({ env: { SMTP_PASS: 'unique-test-secret' } });
  assert.equal(JSON.stringify(await service.list()).includes('unique-test-secret'), false);
  assert.equal(service.redact('failure unique-test-secret Bearer xyz'), 'failure [REDACTED] Bearer [REDACTED]');
  await assert.rejects(service.replace('SMTP_PASS', 'new'), /UNAVAILABLE/);
});

test('absolute decisions preserve reliable Delta, revision history and legacy isolation', async (t) => {
  const reviewRoot = await fixture(t);
  const service = new FeedbackService({ reviewRoot });
  const fingerprint = 'e'.repeat(64);
  const getPaper = (id, automatic, semantic = automatic) => ({
    doi: `10.1234/${id}`, title: 'Synthetic grade evidence',
    rating_standard_version: RATING_STANDARD_VERSION, rating_rules_fingerprint: fingerprint,
    automatic_rating_rules_fingerprint: fingerprint, semantic_stage_status: 'completed',
    rule_grade: automatic, semantic_grade: semantic, automatic_grade: automatic === semantic ? automatic : '',
    provisional_grade: automatic, final_grade: automatic === semantic ? automatic : '',
  });
  const examples = [['C','A',2], ['C','B',1], ['A','C',-2], ['A','D',-3], ['B','B',0]];
  for (const [index, [automatic, manualGrade, delta]] of examples.entries()) {
    const paper = getPaper(index, automatic);
    const requestId = `absolute-${index}`;
    const input = { kind: 'manual_grade', paper, manualGrade, expectedRevision: null, requestId };
    const receipt = await service.submit(input);
    assert.equal(receipt.effectiveGrade, manualGrade);
    assert.equal(receipt.manualReviewPending, false);
    assert.equal((await service.submit(input)).duplicate, true);
    const decided = (await service.current()).find(entry => entry.requestId === requestId);
    assert.equal(decided.delta, delta);
    assert.deepEqual(decided.automatic_rating, { grade: automatic, standard_version: RATING_STANDARD_VERSION, rules_fingerprint: fingerprint });
    assert.equal(paper.final_grade, automatic);
  }
  const uncertain = getPaper('uncertain', 'B', 'A');
  const first = await service.submit({ kind: 'manual_grade', paper: uncertain, manualGrade: 'A', expectedRevision: null, requestId: 'choose-a' });
  await assert.rejects(service.submit({ kind: 'paper_feedback', paper: uncertain, value: 'irrelevant', requestId: 'legacy-relative' }), /RATING_VERSIONED_DECISION_REQUIRED/);
  assert.equal((await service.current()).at(-1).manual_grade, 'A');
  const competing = await Promise.allSettled(['B', 'C'].map(manualGrade => service.submit({
    kind: 'manual_grade', paper: uncertain, manualGrade, expectedRevision: first.decisionRevision, requestId: `change-${manualGrade}`,
  })));
  const second = competing.find(entry => entry.status === 'fulfilled').value;
  const conflict = competing.find(entry => entry.status === 'rejected').reason;
  assert.equal(conflict.message, 'RATING_REVISION_CONFLICT');
  assert.equal(conflict.rating.saved, false);
  assert.equal(conflict.rating.manualGrade, second.manualGrade);
  assert.equal(conflict.rating.decisionRevision, second.decisionRevision);
  const undo = expectedRevision => service.submit({ kind:'manual_grade_undo', paper:uncertain, expectedRevision, requestId:`undo-${expectedRevision}` });
  const pending = await undo(second.decisionRevision);
  assert.equal(pending.manualGrade, null);
  assert.equal(pending.manualReviewPending, true);
  assert.equal(pending.effectiveGrade, null);
  assert.equal(pending.canUndoRating, false);
  assert.equal((await undo(second.decisionRevision)).duplicate, true);
  assert.equal((await undo(pending.decisionRevision)).decisionRevision, pending.decisionRevision);
  await assert.rejects(undo(first.decisionRevision), /RATING_REVISION_CONFLICT/);

  const persisted = await readCanonicalFeedback(reviewRoot);
  assert.equal(persisted.history.find(entry => entry.requestId === 'choose-a').delta, null);
  assert.equal(persisted.history.find(entry => entry.requestId === 'choose-a').rating_evidence.provisional_grade, 'B');
  assert.equal(currentLegacyPaperFeedback(persisted).length, 0);
  assert.equal(canonicalFeedbackActionRows(persisted, reviewRoot).length, 0);
  const tombstone = (await service.current()).at(-1);
  const replayed = { ...uncertain, semantic_grade: '', semantic_stage_status: '', final_grade: 'A', manual_confirmed_grade: 'A', manual_rating_revision: first.revision };
  assert.equal(classifyLiterature(projectPaperRating(replayed, tombstone)).needsHumanReview, true);
  assert.equal(classifyLiterature(projectPaperRating({ ...uncertain, integrity_status: 'retraction' }, { ...tombstone, manual_grade: 'A' })).reviewBucket, 'blocked');
  assert.equal(classifyLiterature(projectPaperRating({ ...uncertain, strict_exclusion_rule: 'test' }, { ...tombstone, manual_grade: 'A' })).reviewBucket, 'excluded');
  assert.equal(isWritebackEligibleItem(projectPaperRating({ grade:'B', rule_grade:'B', semantic_grade:'B', integrity_status:'retraction' },
    { ...tombstone, manual_grade:'A' })), false);
  const clear = persisted.history.find(entry => entry.revision === pending.revision);
  assert.equal(clear.rating_action, 'clear');
  assert.equal(clear.delta, null);
  assert.equal(persisted.history.filter(entry => entry.kind === 'manual_grade_undo').length, 1);
  await fs.writeFile(canonicalFeedbackPath(reviewRoot), JSON.stringify({
    ...persisted, history:persisted.history.map(entry => entry === clear ? {...entry, rating_action:'undo'} : entry),
  }));
  const reopened = new FeedbackService({reviewRoot});
  assert.equal((await reopened.current()).at(-1).manual_grade,'A');
  const legacyClear = await reopened.submit({kind:'manual_grade_undo',paper:uncertain,expectedRevision:pending.revision,requestId:'clear-after-old-undo'});
  assert.equal(legacyClear.manualReviewPending,true);
  assert.equal((await reopened.current()).at(-1).manual_grade,null);
  const ratedAgain = await reopened.submit({kind:'manual_grade',paper:uncertain,manualGrade:'D',expectedRevision:legacyClear.revision,requestId:'rate-again'});
  assert.equal(ratedAgain.manualGrade,'D');
  assert.equal((await reopened.current()).at(-1).manual_grade,'D');

});

test('clear restores automatic grades or unknown after multiple manual decisions', async t => {
  const reviewRoot = await fixture(t);
  const service = new FeedbackService({ reviewRoot });
  for (const [id, auto, edits, status] of [
    ['abcd','C',['A','B','D'],'completed'], ['same','B',['B'],'completed'],
    ['drop','A',['D'],'completed'], ['unknown','',['A','B'],'disabled'],
  ]) {
    const paper = { title:id, doi:`10.1234/${id}`, rating_standard_version:RATING_STANDARD_VERSION,
      rule_grade:auto, semantic_grade:auto, automatic_grade:auto, semantic_stage_status:status };
    let decisionRevision = null;
    for (const grade of edits) {
      const receipt = await service.submit({kind:'manual_grade',paper,manualGrade:grade,
        expectedRevision:decisionRevision,requestId:`${id}-${grade}`});
      decisionRevision = receipt.decisionRevision;
    }
    const clear = await service.submit({kind:'manual_grade_undo',paper,
      expectedRevision:decisionRevision,requestId:`${id}-clear`});
    assert.equal(clear.manualGrade,null);
    assert.equal(clear.effectiveGrade,auto || null);
    assert.equal(clear.canUndoRating,false);
    const reopened = new FeedbackService({reviewRoot});
    const current = (await reopened.current()).find(entry => entry.identity === `doi:10.1234/${id}`);
    const stale = {...paper,manual_confirmed_grade:edits.at(-1),manual_rating_revision:decisionRevision};
    assert.equal(current.manual_grade,null);
    assert.equal(classifyLiterature(projectPaperRating(stale,current)).finalGrade,auto);
  }
});
