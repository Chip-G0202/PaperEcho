import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDoi } from '../tools/lib/doi_normalization.mjs';
import { getLiteratureDedupeFingerprints, getLiteratureIdentityKeys } from '../tools/lib/literature_identity.mjs';
import { normalizePublicationDate } from '../tools/lib/literature_metadata.mjs';
import { dedupWithDiagnostics } from '../tools/stage1/dedupe_step.mjs';
import { normalizeCrossrefDiscoveryItem, normalizeEuropePmcItem, normalizeSemanticScholarItem, fetchSemanticScholar } from '../tools/stage1/retrieval_sources.mjs';
import { normalizeOpenAlexItem } from '../tools/stage1/retrieval_step.mjs';
import { buildSearchIntent } from '../tools/stage1/search_intent.mjs';
import { findLiteratureRecord } from '../tools/lib/zotero_library_index_store.mjs';
import { addDuplicateIndexItem, findByIndex } from '../tools/stage2/duplicate_fingerprints.mjs';
import { verifyCachedDuplicateMatch, findExistingByExactFields } from '../tools/stage2/duplicate_scan.mjs';
import { buildCreateItemRequest } from '../tools/stage2/item_payload.mjs';
import { SOURCE_COLLECTIONS } from '../tools/stage2/collection_preparation_step.mjs';
import { runWritebackExecution } from '../tools/stage2/writeback_execution.mjs';
import { matchPendingPaperRecord } from '../tools/lib/pending_paper_review.mjs';

const merge = items => dedupWithDiagnostics(structuredClone(items));
const json = value => ({ ok: true, status: 200, headers: { get: () => '' }, text: async () => JSON.stringify(value) });

test('DOI and database identifier forms normalize without discarding arXiv versions', () => {
  for (const doi of ['DOI: 10.1000/AbC', 'https://dx.doi.org/10.1000/AbC', 'https://doi.org/10.1000%2FAbC?download=1#part']) assert.equal(normalizeDoi(doi), '10.1000/abc');
  const fp = getLiteratureDedupeFingerprints({ pmid: 'https://pubmed.ncbi.nlm.nih.gov/123/', pmcid: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC456/', arxiv: 'https://arxiv.org/pdf/2401.12345v2.pdf' });
  assert.equal(fp.pmid, '123'); assert.equal(fp.pmcid, 'pmc456'); assert.equal(fp.arxiv, '2401.12345v2');
});

test('strong aliases dedupe across repeated retrieval while retaining first grade and identifiers', () => {
  const records = [{ title: 'First', doi: 'DOI:10.1000/work', grade: 'A', source: 'openalex' }, { title: 'Another spelling', doi: 'https://doi.org/10.1000/work', pmid: '123', source: 'pubmed' }, { title: 'Third', pmid: 'PMID:123', source: 'europe_pmc' }];
  const first = merge(records);
  assert.equal(first.items.length, 1); assert.equal(first.items[0].grade, 'A'); assert.equal(first.items[0].pmid, '123');
  assert.deepEqual(new Set(first.items[0].retrieval_sources), new Set(['openalex', 'pubmed', 'europe_pmc']));
  assert.equal(merge([...first.items, ...records]).items.length, 1);
});

test('same title does not swallow conflicting identifiers or later repeats of either work', () => {
  const a = { title: 'Identical title', doi: '10.1000/a' }, b = { title: 'Identical title', doi: '10.1000/b' };
  assert.equal(merge([a, b, b, a]).items.length, 2);
  assert.equal(merge([{ title: 'Identical title', pmid: '1' }, { title: 'Identical title', pmid: '2' }]).items.length, 2);
});

test('a late identifier bridge joins earlier groups independently of source order', () => {
  const a = {title:'Original', DOI:'10.1000/bridge', grade:'B'}, b = {title:'Other spelling', pmid:'123'}, bridge = {title:'Bridge', doi:'10.1000/bridge', pmid:'123'};
  for (const items of [[a,b,bridge],[b,a,bridge],[bridge,a,b],[b,bridge,a]]) {
    const result = merge(items);
    assert.equal(result.items.length, 1); assert.equal(result.items[0].title, items[0].title);
    assert.equal(result.diagnostics.duplicate_removed_count, 2);
    assert.ok(result.diagnostics.duplicate_groups.every(group => group.kept_index === 0));
  }
});

test('title fallback is conservative for known authors, years, preprints and arXiv versions', () => {
  for (const [a, b] of [[{authors:'Ada'}, {authors:'Grace'}], [{publication_year:2024}, {publication_year:2025}], [{is_preprint:true}, {is_preprint:false}], [{arxiv:'2401.12345v1'}, {arxiv:'2401.12345v2'}]]) assert.equal(merge([{title:'Shared', ...a}, {title:'Shared', ...b}]).items.length, 2);
  assert.equal(merge([{title:'Shared'}, {title:'Shared'}]).items.length, 1);
  assert.equal(merge([{title:'Preprint', arxiv:'2401.12345v1', doi:'10.1000/preprint'}, {title:'Published', arxiv:'2401.12345v1', doi:'10.1000/published'}]).items.length, 2);
});

test('native Semantic Scholar and Corpus identifiers are retained as retrieval aliases', () => {
  const paper = normalizeSemanticScholarItem({ paperId:'S2-1', externalIds:{CorpusId:123, ArXiv:'arXiv:2401.12345v1', PubMed:'PMID:7'}, title:'Example', publicationTypes:['Conference'], publicationDate:'2026-02' });
  assert.equal(paper.corpus_id, '123'); assert.equal(paper.pmid, '7'); assert.equal(paper.arxiv, '2401.12345v1');
  assert.equal(paper.item_type_hint, 'conferencePaper'); assert.equal(paper.publication_date, '2026-02');
  assert.ok(getLiteratureIdentityKeys(paper).includes('semantic_scholar:s2-1'));
  assert.equal(merge([paper, {...paper, title:'Changed title'}]).items.length, 1);
  assert.equal(merge([{title:'One', corpus_id:'123'}, {title:'Two', corpus_id:123}]).items.length, 1);
  assert.equal(merge([{title:'Same', semantic_scholar_id:'one'}, {title:'Same', semantic_scholar_id:'two'}]).items.length, 2);
});

test('partial and malformed publication dates never invent precision or crash', () => {
  for (const [input, expected] of [[[2026],'2026'], [[2026,2],'2026-02'], [[2024,2,29],'2024-02-29'], [[2026,2,29],''], ['2026-13',''], [null,''], [[], '']]) assert.equal(normalizePublicationDate(input), expected);
  const book = normalizeCrossrefDiscoveryItem({type:'book', title:['A book'], published:{'date-parts':[[2026]]}, author:['Ada']});
  assert.equal(book.publication_date, '2026'); assert.equal(book.item_type_hint, 'book'); assert.equal(book.publication_type, 'book'); assert.equal(book.authors, 'Ada');
  for (const normalize of [normalizeCrossrefDiscoveryItem, normalizeSemanticScholarItem, normalizeEuropePmcItem, normalizeOpenAlexItem]) assert.doesNotThrow(() => normalize(null));
  assert.equal(normalizeEuropePmcItem({pubYear:'invalid'}).publication_year, null);
  assert.equal(getLiteratureDedupeFingerprints({pmid:{invalid:true}}).pmid, '');
  assert.equal(normalizeOpenAlexItem({type:'preprint'}).is_preprint, true);
  assert.equal(normalizeOpenAlexItem({title:{invalid:true}}).title, '');
  assert.equal(normalizeSemanticScholarItem({publicationTypes:['CaseReport']}).item_type_hint, 'journalArticle');
  assert.equal(normalizeSemanticScholarItem({publicationTypes:['BookSection']}).item_type_hint, 'bookSection');
});

test('source paging uses the shared conflict-aware dedupe instead of first-key-only matching', async () => {
  let count = 0;
  const result = await fetchSemanticScholar(buildSearchIntent({query:'graphene'}), {enabled:true, request_budget:2}, {fetchImpl:async () => json(++count === 1 ? {total:3, token:'next', data:[{paperId:'A', title:'Same', externalIds:{DOI:'10.1000/a'}}, {paperId:'B', title:'Same', externalIds:{DOI:'10.1000/b'}}]} : {total:3, data:[{paperId:'A', title:'A renamed', externalIds:{DOI:'10.1000/a'}}]})});
  assert.equal(result.items.length, 2); assert.equal(result.failed.length, 0);
});

test('shared historical index does not match a conflicting DOI through title fallback', () => {
  const index = {records:{old:{identity:{doi:'10.1000/old', title:'same title'}, presence:{local:true}}}};
  assert.equal(findLiteratureRecord(index, {title:'Same title', doi:'10.1000/new'}), null);
  assert.ok(findLiteratureRecord(index, {title:'Same title', doi:'10.1000/old'}));
});

test('Zotero duplicate maps and cached/live fallback respect identity conflicts without mutations', async () => {
  const previous = {key:'OLD', title:'Same title', doi:'10.1000/old'};
  const item = {title:'Same title', doi:'10.1000/new'};
  const index = {byDoi:new Map(), byPmid:new Map(), byPmcid:new Map(), byArxiv:new Map(), byTitle:new Map(), meta:new Map()};
  addDuplicateIndexItem(index, previous, 'OLD');
  assert.equal(findByIndex(item, index), null);
  assert.equal(await verifyCachedDuplicateMatch(item, {itemKey:'OLD', type:'title', fromCache:true}, {liveItemsByKey:new Map([['OLD', previous]])}), false);
  assert.equal(await findExistingByExactFields(item, {idBase:0, zoteroBackend:{searchLibrary:async () => [previous]}}), null);
});

test('database sources route to existing collections and Zotero keeps partial dates and native IDs', async () => {
  for (const source of ['openalex','crossref','europe_pmc','semantic_scholar','arxiv']) assert.equal(SOURCE_COLLECTIONS[source], '数据库检索');
  assert.equal(SOURCE_COLLECTIONS.rss, 'RSS订阅');
  const request = await buildCreateItemRequest({title:'Fixture', journal:'Fixture Journal', publication_date:'2026-02', arxiv:'2401.12345v1', semantic_scholar_id:'S2-1', corpus_id:'123', publication_type:'Preprint', is_preprint:true});
  assert.equal(request.fields.date, '2026-02'); assert.match(request.fields.extra, /arXiv: 2401.12345v1/); assert.match(request.fields.extra, /CorpusId: 123/); assert.match(request.fields.extra, /is_preprint: true/);
  assert.equal(request.itemType, 'journalArticle'); // Existing transport contract stays intact.
});

test('newly created items do not hide a second same-title work during mock writeback', async () => {
  const emptyIndex = () => ({byDoi:new Map(), byPmid:new Map(), byPmcid:new Map(), byArxiv:new Map(), byTitle:new Map(), meta:new Map()});
  const items = ['a','b'].map(id => ({title:'Shared title', doi:`10.1000/${id}`, grade:'A', final_grade:'A', source_channel:'openalex'}));
  const counters = {total:2, created:0, failed:0, by_source:{openalex:0}, by_grade:{'A课题相关':0}, reused_existing:0, skipped_historical_duplicate:0, skipped_duplicate_in_pool:0, skipped_duplicate_in_trash:0, skipped_duplicate_in_deleted_trash_index:0, skipped_duplicate_in_worthy:0};
  let created = 0;
  const failures = [], writebackItems = [];
  await runWritebackExecution({items, root:{key:'POOL'}, sourceKeys:{'数据库检索':'DB'}, gradeKeys:{'A课题相关':'GRADE'}, sourceCollections:SOURCE_COLLECTIONS,
    poolIndex:emptyIndex(), trashIndex:emptyIndex(), worthyIndex:emptyIndex(), currentLiveItems:{}, counters, failures,
    localIndexStats:{skipped_duplicate_in_deleted_trash_index:0}, skippedDuplicatesInPool:[], skippedDuplicatesInTrash:[], duplicateRecords:[], writebackItems,
    mcpToolCall:async () => { throw new Error('REAL_BACKEND_FORBIDDEN'); }, createItem:async () => `NEW${++created}`, skipBackendExactDedupe:true});
  assert.deepEqual(failures, []); assert.equal(counters.created, 2); assert.equal(writebackItems.length, 2);
  assert.ok(items.every(item => item._target_collections[0].key === 'DB'));
});

test('pending-review matching still reads legacy keys and recognizes native aliases', () => {
  const legacy = {keys:['doi:10.1000/legacy'], paper:{title:'Legacy'}};
  assert.equal(matchPendingPaperRecord({doi:'10.1000/legacy'}, [legacy]), legacy);
  const native = {keys:['semantic_scholar:s2-1'], paper:{semantic_scholar_id:'S2-1'}};
  assert.equal(matchPendingPaperRecord({title:'Changed', semantic_scholar_id:'S2-1'}, [native]), native);
});
