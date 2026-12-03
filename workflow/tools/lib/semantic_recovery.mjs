import fs from 'node:fs/promises';
import path from 'node:path';
import { getLiteratureIdentityKeys } from './literature_identity.mjs';
import { RATING_STANDARD_VERSION } from './grade_primitives.mjs';
import { readZoteroLibraryIndex, getDefaultZoteroLibraryIndexPath } from './zotero_library_index_store.mjs';
import { writeAtomicJson, withAtomicJsonLock } from './atomic_json.mjs';
import { excludeConfirmedRetractionsFromWeekly } from '../integrity/mutation_plan.mjs';
import { semanticEvidenceGrade } from '../stage1/semantic_grade_synthesis.mjs';

export const SEMANTIC_RECOVERY_LIMIT = 8;
export const SEMANTIC_RECOVERY_ATTEMPTS = 3;
const retryable = new Set(['failed', 'missing', 'model_unconfigured', 'budget_exhausted']);

export function canRetrySemantic(paper) {
  return paper?.rating_standard_version === RATING_STANDARD_VERSION && retryable.has(paper.semantic_stage_status)
    && !semanticEvidenceGrade(paper) && !paper.manual_confirmed_grade && !paper.strict_exclusion_rule
    && !paper.journal_quality_excluded && paper.integrity_status !== 'retraction' && !paper.review_required
    && !paper.reviewRequired && !paper.semantic_review?.review_required;
}

const keysOf = paper => getLiteratureIdentityKeys(paper).filter(key => !key.startsWith('title:'));
const decisions = history => new Set(history.filter(entry => entry.decisionRevision || entry.feedback).flatMap(entry => entry.keys));
const decided = (paper, keys) => keysOf(paper).some(key => keys.has(key));
const inRoot = (root, file) => {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};
async function readJson(file, root, max = 64 * 1024 * 1024) {
  try {
    const actual = await fs.realpath(file);
    if (!inRoot(await fs.realpath(root), actual)) throw new Error('SEMANTIC_RECOVERY_PATH_INVALID');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > max) throw new Error('SEMANTIC_RECOVERY_ARTIFACT_INVALID');
    return JSON.parse(await fs.readFile(actual, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function update(records, paper, history, runId) {
  const keys = keysOf(paper);
  if (!keys.length) return;
  const id = keys[0];
  const previous = records.get(id);
  if (decided(paper, history) || paper.pre_llm_zotero_existing_duplicate || semanticEvidenceGrade(paper) || paper.strict_exclusion_rule
    || paper.journal_quality_excluded || paper.integrity_status === 'retraction'
    || paper.manual_confirmed_grade || paper.review_required || paper.reviewRequired || paper.semantic_review?.review_required
    || ['insufficient', 'missing', 'identity_ambiguous'].includes(paper.semantic_stage_status)) {
    records.delete(id);
    return;
  }
  // An omitted model answer is already reachable through Manual. Keep that
  // contract. This backlog covers evidence stranded behind the technical gate.
  if (!canRetrySemantic(paper) || !['failed', 'budget_exhausted'].includes(paper.semantic_stage_status)) return;
  const { title, abstract, doi, pmid, pmcid, arxiv, openalex_id, url, corpus_id, semantic_scholar_id,
    authors, journal, publicationTitle, year, publication_date, pubdate, publication_year, source,
    source_platform, source_channel, feed_url, publication_type, item_type_hint,
    rating_standard_version, semantic_stage_status } = paper;
  records.delete(id);
  records.set(id, {
    attempts: (previous?.attempts || 0) + Number(paper.semantic_recovery === true && paper.semantic_stage_status === 'failed' && previous?.lastRunId !== runId),
    firstRunId: previous?.firstRunId || runId, lastRunId: runId,
    paper: { title, abstract, doi, pmid, pmcid, arxiv, openalex_id, url, corpus_id, semantic_scholar_id,
      authors, journal, publicationTitle, year, publication_date, pubdate, publication_year, source,
      source_platform, source_channel, feed_url, publication_type, item_type_hint, rating_standard_version, semantic_stage_status },
  });
}

export async function prepareSemanticRecovery({ reviewRoot, researchRoot, projectRoot, mode, current, available }) {
  if (!['desktop', 'web'].includes(mode)) return null;
  const file = path.join(reviewRoot, `semantic-recovery-${mode}.json`);
  const old = await readJson(file, reviewRoot);
  if (old && (old.schemaVersion !== 1 || !Array.isArray(old.records))) throw new Error('SEMANTIC_RECOVERY_INVALID');
  const records = new Map(old?.records || []);
  const history = decisions(current);
  let imported = 0;
  if (!old) {
    const manifests = [];
    const runs = path.join(reviewRoot, 'runs');
    const entries = await fs.readdir(runs, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.filter(entry => entry.isDirectory())) {
      const manifest = await readJson(path.join(runs, entry.name, 'run_group.json'), reviewRoot, 1024 * 1024);
      if (manifest?.runId === entry.name && Number.isFinite(Date.parse(manifest.startedAt)) && manifest.pipelineMode === mode
        && ['completed', 'completed_with_warnings'].includes(manifest.status)) manifests.push(manifest);
    }
    manifests.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    for (const manifest of manifests.slice(-30)) {
      const artifact = manifest.artifacts?.find(entry => entry.kind === 'pipeline' && entry.rootKey === 'research');
      if (typeof artifact?.path !== 'string') continue;
      const directory = path.resolve(researchRoot, artifact.path);
      if (!inRoot(researchRoot, directory)) continue;
      const report = await readJson(path.join(directory, 'run_report.json'), researchRoot);
      if (report?.run_id !== manifest.runId || report.skipped || ['radar', 'daily_radar'].includes(report.profile || report.runtime_profile)) continue;
      const papers = await readJson(path.join(directory, 'triaged_items.json'), researchRoot);
      if (!Array.isArray(papers)) continue;
      imported++;
      for (const paper of papers) update(records, paper, history, manifest.runId);
    }
  }
  for (const [id, { paper }] of records) if (decided(paper, history)) records.delete(id);
  const index = available && records.size ? await readZoteroLibraryIndex(getDefaultZoteroLibraryIndexPath(projectRoot)) : null;
  const ready = available ? excludeConfirmedRetractionsFromWeekly([...records.values()]
    .filter(row => row.attempts < SEMANTIC_RECOVERY_ATTEMPTS && canRetrySemantic(row.paper)).map(row => row.paper), index?.index || {}) : [];
  return { file, previous: old?.records, records, imported, papers: ready.slice(0, SEMANTIC_RECOVERY_LIMIT) };
}

export async function saveSemanticRecovery(recovery, items, current, runId) {
  if (!recovery) return;
  const history = decisions(current);
  for (const paper of items) update(recovery.records, paper, history, runId);
  const records = [...recovery.records];
  if (JSON.stringify(records) === JSON.stringify(recovery.previous)) return;
  await withAtomicJsonLock(recovery.file, () => writeAtomicJson(recovery.file, { schemaVersion: 1, records }));
}
