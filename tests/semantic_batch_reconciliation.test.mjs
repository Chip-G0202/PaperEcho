import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { reviewGradesWithLlm } from '../workflow/tools/stage1/llm_grade_reviewer.mjs';
import { getWeeklyReviewEvidence } from '../workflow/tools/stage4/spreadsheet_adapter.mjs';
import { generateLiteratureTitleTranslations } from '../workflow/tools/lib/title_translation_generation.mjs';
import { getReviewDisplayMetadata } from '../workflow/tools/lib/review_display_metadata.mjs';
import { buildCreateItemRequest } from '../workflow/tools/stage2/item_payload.mjs';

const settings = { enabled: true, batch_size: 20, eligible_rule_grades: ['A', 'B', 'C', 'D'] };
const runtime = { llm_mode: 'real', model: 'fixture', endpoint: 'https://fixture.invalid/chat/completions' };
const paper = (id, grade = 'B') => ({ doi: id, title: `Synthetic source ${id}`, grade, rule_grade: grade });
const response = (item, grade) => ({ id: item.id, title: item.title, llm_review_grade: grade, confidence: 'high' });

test('a valid-looking but foreign DOI only retries the missing requested ID', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'paperflow-grade-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeItems = () => [paper('10.9100/dropped', 'D'), paper('10.9100/admitted'), paper('10.9100/conflict', 'C')];
  const calls = [];
  const cachePath = path.join(root, 'model-cache.json');
  const outputPath = path.join(root, 'review.json');
  const llmClient = async ({ items }) => {
    calls.push(items.map(item => item.id));
    const results = items.map(item => response(item, item.rule_grade === 'D' ? 'D' : 'B'));
    if (items.length > 1) results[0].id = '10.9900/wrong-identity';
    return { items: results.reverse() };
  };
  const items = makeItems();
  const report = await reviewGradesWithLlm({ items, runtime, config: settings, cachePath, outputPath, llmClient });
  assert.deepEqual(calls, [[...items.map(item => item.doi)], [items[0].doi]]);
  assert.equal(report.coverage_complete, true);
  assert.deepEqual(items.map(item => [item.semantic_grade, item.final_grade, item.needs_human_review]),
    [['D', 'D', false], ['B', 'B', false], ['B', 'C', true]]);
  assert.equal(JSON.parse(await readFile(outputPath, 'utf8')).items.length, 3);
  const repeat = makeItems();
  await reviewGradesWithLlm({ items: repeat, runtime, config: settings, cachePath, llmClient });
  assert.equal(calls.length, 2);
  assert.deepEqual(repeat.map(item => item.semantic_grade), ['D', 'B', 'B']);
});

test('missing, invalid, duplicated and excluded grades remain distinguishable', async () => {
  const items = [paper('missing'), paper('invalid'), paper('duplicate'), paper('valid'),
    { ...paper('prior'), semantic_grade: 'A' }, { ...paper('locked'), manual_review_state: 'manual_abc', final_grade: 'C' },
    paper('skipped', 'D')];
  let calls = 0;
  const report = await reviewGradesWithLlm({ items, runtime,
    config: { ...settings, cache_enabled: false, eligible_rule_grades: ['B'] },
    llmClient: async ({ items: request }) => {
      calls += 1;
      return { items: request.flatMap(item => item.id === 'valid' || item.id === 'locked' ? [response(item, 'B')]
        : item.id === 'invalid' ? [response(item, 'BAD')]
        : item.id === 'duplicate' ? [response(item, 'A'), response(item, 'C')] : []) };
    },
  });
  assert.equal(calls, 2);
  assert.equal(report.coverage_complete, false);
  assert.equal(report.missing_grade_count, 4);
  assert.deepEqual(items.map(item => getWeeklyReviewEvidence(item).semanticStatus),
    ['missing', 'missing', 'missing', 'available', 'available', 'skipped', 'skipped']);
  assert.equal(items[4].semantic_grade, 'A');
  assert.equal(items[5].final_grade, 'C');
  assert.equal(items[5].needs_human_review, false);
  assert.equal(items[6].needs_human_review, false);
});

test('grade review refuses explicit length truncation even when the returned JSON parses', async t => {
  const items = [paper('alpha'), paper('beta')];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json({ choices: [{ finish_reason: calls === 1 ? 'length' : 'stop',
      message: { content: JSON.stringify({ items: items.map(item => response({ id: item.doi }, calls === 1 ? 'D' : 'B')) }) } }] });
  });
  const result = await reviewGradesWithLlm({ items, config: { ...settings, cache_enabled: false },
    runtime: { ...runtime, apiKeyConfigured: true, apiKey: 'fixture-only', max_retries: 0 } });
  assert.equal(calls, 2);
  assert.equal(result.coverage_complete, true);
  assert.deepEqual(items.map(item => item.semantic_grade), ['B', 'B']);
});

test('a repeat run reuses valid cached partial grades and retries only the remaining ID', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'paperflow-grade-partial-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeItems = () => [paper('saved'), paper('recover-one'), paper('recover-last')];
  const calls = [];
  const options = { runtime, config: settings, cachePath: path.join(root, 'cache.json'), llmClient: async ({ items }) => {
    calls.push(items.map(item => item.id));
    return { items: [response(items[0], 'B')] };
  } };
  const first = await reviewGradesWithLlm({ ...options, items: makeItems() });
  assert.equal(first.coverage_complete, false);
  const items = makeItems();
  const second = await reviewGradesWithLlm({ ...options, items });
  assert.equal(second.coverage_complete, true);
  assert.deepEqual(calls, [['saved', 'recover-one', 'recover-last'], ['recover-one', 'recover-last'], ['recover-last']]);
  assert.deepEqual(items.map(item => item.semantic_grade), ['B', 'B', 'B']);
});

test('semantic and title coverage are independent, and Zotero keeps original titles', async () => {
  const items = ['both', 'grade-only', 'title-only', 'neither'].map(id => paper(id));
  await reviewGradesWithLlm({ items, runtime, config: settings, llmClient: async ({ items: pending }) => ({
    items: pending.filter(item => ['both', 'grade-only'].includes(item.id)).map(item => response(item, 'B')),
  }) });
  const translated = await generateLiteratureTitleTranslations(items, {
    enabled: true,
    translateTitlesBatchImpl: async titles => ({ map: new Map(titles.slice().reverse()
      .filter(title => items[0].title === title || items[2].title === title)
      .map(title => [title, { ok: true, zh: '合成译文' }])) }),
  });
  assert.deepEqual(translated.items.map(item => [Boolean(getReviewDisplayMetadata(item).translatedTitle), getWeeklyReviewEvidence(item).semanticGrade]),
    [[true, 'B'], [false, 'B'], [true, ''], [false, '']]);
  const present = translated.items[0];
  const zotero = await buildCreateItemRequest({ ...present, journal: 'Fixture journal', shortTitle: present.translatedTitle });
  assert.equal(zotero.fields.title, items[0].title);
  assert.equal(zotero.fields.shortTitle, '合成译文');
  assert.equal(Object.hasOwn(zotero.fields, 'semantic_grade'), false);
  assert.doesNotMatch(zotero.fields.extra, /semantic_grade/);
  assert.equal(getWeeklyReviewEvidence({ llm_review_grade: 'BAD', semantic_grade: 'C' }).semanticGrade, 'C');
});
