import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { generateLiteratureTitleTranslations } from "../tools/lib/title_translation_generation.mjs";
import { getTranslationConfig, translateOne, translateTitlesBatch } from "../tools/lib/title_translation_support.mjs";
import { runStage3TranslationExecution } from "../tools/stage3/translation_execution_step.mjs";
import { getReviewDisplayMetadata } from "../tools/lib/review_display_metadata.mjs";

const mockRuntime = {
  enabled: true,
  apiKeyConfigured: true,
  apiKey: "fixture-only",
  endpoint: "https://translation.test.invalid",
  provider: "compatible",
  model: "fixture-model",
  stream: true,
  max_retries: 2,
  fallback_to_english: true,
  promptTemplate: '${sourceText}',
  concurrencyLimit: 4,
  providerConcurrencyLimit: 4,
  rateLimit: {},
};

function streamResponse(text, { finish = "stop", done = true } = {}) {
  const choice = { delta: { content: text }, finish_reason: finish };
  return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\n${done ? "data: [DONE]\n\n" : ""}`);
}

function jsonResponse(text, finish = "stop") {
  return Response.json({ choices: [{ message: { content: text }, finish_reason: finish }] });
}

test("title translation enablement defaults on and Stage 3 skips cleanly when disabled", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperflow-title-toggle-")); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "translation.json"); const previous = process.env.TITLE_TRANSLATION_CONFIG_PATH; process.env.TITLE_TRANSLATION_CONFIG_PATH = file;
  t.after(() => { if (previous === undefined) delete process.env.TITLE_TRANSLATION_CONFIG_PATH; else process.env.TITLE_TRANSLATION_CONFIG_PATH = previous; });
  await fs.writeFile(file, JSON.stringify({ model: "mock" })); assert.equal(getTranslationConfig().enabled, true);
  await fs.writeFile(file, JSON.stringify({ enabled: false, model: "mock" })); const skipped = await runStage3TranslationExecution({ summaryForRun: [{ title: "Must not translate" }] });
  assert.equal(skipped.translationConfig.enabled, false); assert.equal(skipped.report.skipped_reason, "disabled_by_config"); assert.equal(skipped.translationSummary.enabled, false);
});

test("Desktop, Web, and Local share title cache without Zotero identifiers", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperflow-title-generation-"));
  const cachePath = path.join(root, "translation_cache.json");
  let calls = 0;
  const batch = (titles, concurrency, options) => translateTitlesBatch(titles, concurrency, {
    ...options,
    translateOneImpl: async () => { calls += 1; return { ok: true, zh: "共享中文标题" }; },
    runtime: { concurrencyLimit: 1, providerConcurrencyLimit: 1, batchSize: 1, model: "mock", temperature: 0, top_p: 1, stream: false, rateLimit: {} },
  });
  const desktop = await generateLiteratureTitleTranslations([{ title: "Shared English title", itemKey: "Z1" }], { cachePath, translateTitlesBatchImpl: batch });
  const local = await generateLiteratureTitleTranslations([{ title: "Shared English title", local_id: "lp_1" }], { cachePath, translateTitlesBatchImpl: batch });
  const web = await generateLiteratureTitleTranslations([{ title: "Shared English title" }], { cachePath, translateTitlesBatchImpl: batch });
  assert.equal(calls, 1);
  assert.equal(desktop.items[0].translatedTitle, "共享中文标题");
  assert.equal(local.items[0].translatedTitle, "共享中文标题");
  assert.equal(web.items[0].translatedTitle, "共享中文标题");
  assert.equal(local.items[0].itemKey, undefined);
});

test("English fallback and provider failure remain explicitly untranslated", async () => {
  for (const result of [
    { ok: true, zh: "Original English title" },
    { ok: false, zh: "Original English title", reason: "HTTP_402" },
  ]) {
    const generated = await generateLiteratureTitleTranslations([
      { title: "Original English title", translatedTitle: "Original English title", "中文标题": "Original English title" },
    ], {
      translateTitlesBatchImpl: async () => ({ map: new Map([["Original English title", result]]), usage: null }),
    });
    assert.equal(generated.items[0].translatedTitle, "");
    assert.equal(generated.items[0]["标题翻译"], "");
    assert.equal(generated.items[0]["中文标题"], "");
    assert.equal(generated.items[0].hasTranslation, false);
    assert.equal(generated.generated_count, 0);
  }
});

test("a meaningful Chinese translation is accepted after an untranslated item is retried", async () => {
  let calls = 0;
  const generated = await generateLiteratureTitleTranslations([
    { title: "Original English title", "中文标题": "Original English title" },
  ], {
    translateTitlesBatchImpl: async (titles) => {
      calls += 1;
      return { map: new Map(titles.map((title) => [title, { ok: true, zh: "真正的中文标题" }])), usage: null };
    },
  });
  assert.equal(calls, 1);
  assert.equal(generated.items[0].translatedTitle, "真正的中文标题");
  assert.equal(generated.items[0]["中文标题"], "真正的中文标题");
  assert.equal(generated.items[0].hasTranslation, true);
});

test("an incomplete title retries while completed titles remain associated and survive a repeat run", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperflow-title-recovery-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cachePath = path.join(root, "translation_cache.json");
  const source = [
    { title: "A synthetic long-form evidence publication describing a fictional measurement across several recording intervals", itemKey: "Z1", source: "rss", grade: "B" },
    { title: "Another synthetic report with mixed variables and a concise methods summary to compare distinct observation groups", itemKey: "Z2", source: "rss", grade: "A" },
    { title: "Independent reference study", itemKey: "Z3", source: "pubmed", grade: "C" },
  ];
  const replies = ["完整重试译文", "下次处理的译文", "正常对照译文"];
  const calls = new Map();
  const completed = [];
  let recoverRemaining = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://translation.test.invalid/chat/completions");
    const request = JSON.parse(init.body);
    const index = source.findIndex(item => item.title === request.messages[0].content);
    assert.notEqual(index, -1);
    const requests = calls.get(index) || [];
    requests.push(request);
    calls.set(index, requests);
    if (index === 2) {
      completed.push(index);
      return streamResponse(replies[index]);
    }
    if (index === 0 && requests.length === 2) {
      completed.push(index);
      return jsonResponse(replies[index]);
    }
    if (index === 1 && recoverRemaining) return streamResponse(replies[index]);
    return request.stream
      ? streamResponse("未完成的片段", { finish: null, done: false })
      : jsonResponse("未完成的片段", null);
  });
  const batch = (titles, concurrency, options) => translateTitlesBatch(titles, concurrency, { ...options, runtime: mockRuntime });
  const run = items => generateLiteratureTitleTranslations(items, { enabled: true, cachePath, translateTitlesBatchImpl: batch });
  const first = await run([...source, { ...source[2], itemKey: "duplicate" }]);
  assert.deepEqual(first.items.map(item => item.translatedTitle), [replies[0], "", replies[2], replies[2]]);
  assert.deepEqual(first.failures, [{ title: source[1].title, reason: "AI_RESPONSE_INCOMPLETE" }]);
  assert.deepEqual(calls.get(0).map(item => item.stream), [true, false]);
  assert.deepEqual(calls.get(1).map(item => item.stream), [true, false]);
  assert.deepEqual(completed, [2, 0]);
  assert.equal(first.items[0].title, source[0].title);
  assert.equal(first.items[1].grade, source[1].grade);
  assert.equal(getReviewDisplayMetadata(first.items[1]).translatedTitle, "");
  assert.equal(getReviewDisplayMetadata(first.items[0]).translatedTitle, replies[0]);
  assert.doesNotMatch(await fs.readFile(cachePath, "utf8"), /未完成的片段/);
  recoverRemaining = true;
  const second = await run(source);
  assert.deepEqual(second.items.map(item => item.translatedTitle), replies);
  assert.deepEqual(second.failures, []);
  assert.deepEqual([...calls.values()].map(requests => requests.length), [2, 3, 1]);
});

test("only recoverable completion failures get a bounded retry", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const title = body.messages[0].content;
    if (title === "Long output") return body.max_tokens > 256
      ? jsonResponse("扩展预算后的完整译文")
      : jsonResponse("截断内容", "length");
    if (title === "Filtered output") return jsonResponse("不可采纳的片段", "content_filter");
    return new Response("{invalid JSON");
  });
  const runtime = { ...mockRuntime, stream: false };
  assert.equal((await translateOne("Long output", { runtime })).zh, "扩展预算后的完整译文");
  assert.deepEqual(seen.map(item => item.max_tokens), [256, 512]);
  assert.equal((await translateOne("Filtered output", { runtime })).reason, "AI_RESPONSE_INCOMPLETE");
  assert.equal((await translateOne("Invalid output", { runtime })).reason, "AI_RESPONSE_INVALID");
  const disabled = await translateOne("Long output", { runtime: { ...runtime, max_retries: 0 } });
  assert.equal(disabled.ok, false);
  assert.deepEqual(seen.map(item => item.messages[0].content), ["Long output", "Long output", "Filtered output", "Invalid output", "Long output"]);
});

test("translation retains bounded timeout and rate-limit recovery", async t => {
  const calls = new Map();
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const title = JSON.parse(init.body).messages[0].content;
    calls.set(title, (calls.get(title) || 0) + 1);
    if (calls.get(title) === 1) {
      if (title === "Rate limited") return new Response("", { status: 429 });
      throw new DOMException("Mock request aborted", "AbortError");
    }
    return jsonResponse("恢复后的完整译文");
  });
  const runtime = { ...mockRuntime, stream: false, max_retries: 1 };
  const titles = ["Rate limited", "Timed out"];
  const results = await Promise.all(titles.map(title => translateOne(title, { runtime })));
  assert.deepEqual(results.map(item => item.zh), ["恢复后的完整译文", "恢复后的完整译文"]);
  assert.deepEqual(titles.map(title => calls.get(title)), [2, 2]);
});

test("legacy English fallbacks and new empty results cannot become successful cache hits", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperflow-title-invalid-cache-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cachePath = path.join(root, "translation_cache.json");
  await fs.writeFile(cachePath, JSON.stringify({ "original title": { ok: true, zh: "Original Title" } }));
  const titles = ["Original Title", "Another title"];
  let invalid = true;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls += 1;
    return jsonResponse(invalid && JSON.parse(init.body).messages[0].content === titles[1] ? "" : "真实占位样本译文");
  });
  const options = { cachePath, runtime: { ...mockRuntime, stream: false } };
  const first = await translateTitlesBatch(titles, 2, options);
  assert.equal(first.map.get(titles[0]).zh, "真实占位样本译文");
  assert.equal(first.map.get(titles[1]).ok, false);
  assert.equal(calls, 2);
  invalid = false;
  const second = await translateTitlesBatch(titles, 2, options);
  assert.equal(second.map.get(titles[1]).ok, true);
  assert.equal(calls, 3);
});
