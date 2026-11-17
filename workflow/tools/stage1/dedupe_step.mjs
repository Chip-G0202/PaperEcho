import { getPublicationVenue } from '../lib/journal_name_cleaner.mjs';
import { hashText } from "../lib/llm_json_support.mjs";
import { getLiteratureIdentityKeys, getLiteratureDedupeFingerprints, isCompatibleLiteratureMatch } from "../lib/literature_identity.mjs";

function cleanText(s) {
  return String(s || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function normTitle(t) {
  return cleanText(t)
    .normalize("NFKC")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[“”]/g, "\"")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupeKeysForItem(item = {}) {
  return getLiteratureIdentityKeys(item).map((key) => ({ type: key.slice(0, key.indexOf(":")), key }));
}

function provenanceSources(item = {}) {
  const explicit = Array.isArray(item.retrieval_sources) ? item.retrieval_sources : [];
  const fallback = item.source || item.source_platform || item.source_channel;
  return [...new Set([...explicit, fallback].filter(Boolean).map(String))];
}

export function dedupWithDiagnostics(items = []) {
  const seen = new Map();
  const out = [];
  const originalIndexes = [];
  const mergedInto = new Map();
  const duplicateGroups = [];
  const skippedByKeyType = {};
  function mergeRecord(kept, item) {
    // Fill a missing venue together with its Feed provenance; never replace
    // another source's existing journal or mix a name with a different Feed.
    if (!getPublicationVenue(kept)) {
      if (getPublicationVenue(item)) {
        kept.publicationTitle = getPublicationVenue(item);
        kept.journal = kept.publicationTitle;
        if (item.rss_publication_title_origin) kept.rss_publication_title_origin = item.rss_publication_title_origin;
        if (item.feed_url) for (const field of ['feed_url','feed_title','feed_name']) kept[field] = item[field] || '';
      } else if (!kept.feed_url && item.feed_url) {
        for (const field of ['feed_url','feed_title','feed_name']) kept[field] = item[field] || '';
      }
    }
    kept.dedupe_duplicate_count = Number(kept.dedupe_duplicate_count || 0) + 1 + Number(item.dedupe_duplicate_count || 0);
    const sources = [...new Set([...provenanceSources(kept), ...provenanceSources(item)])];
    if (sources.length) { kept.retrieval_sources = sources; kept.dedupe_merged_sources = sources; }
    if ((!kept.europe_pmc_source || !kept.europe_pmc_id) && item.europe_pmc_source && item.europe_pmc_id) {
      kept.europe_pmc_source = item.europe_pmc_source; kept.europe_pmc_id = item.europe_pmc_id;
    }
    const versions=[...(kept.arxiv_versions || []),...(item.arxiv_versions || [])];
    if(versions.length)for(const record of [kept,item]) {
      const id=getLiteratureDedupeFingerprints(record).arxiv,match=id.match(/v([1-9]\d*)$/);
      if(match&&!record.arxiv_versions?.length)versions.push({id,version:Number(match[1]),title:record.title,abstract:record.abstract || '',authors:record.authors || '',published_doi:getLiteratureDedupeFingerprints(record).doi,source:record.source || record.source_platform || ''});
    }
    if(versions.length)kept.arxiv_versions=[...new Map(versions.map(version=>[hashText(JSON.stringify(version)),version])).values()];
    if (!kept.version_metadata && item.version_metadata) kept.version_metadata = item.version_metadata;
    const pairs = [...(kept.europe_pmc_identifiers || []), ...(item.europe_pmc_identifiers || [])];
    if (pairs.length) kept.europe_pmc_identifiers = [...new Map(pairs.map(row => [JSON.stringify([row.source,row.id]),row])).values()];
    const fp = getLiteratureDedupeFingerprints(item);
    for (const field of ['doi', 'pmid', 'pmcid', 'arxiv']) if (!kept[field] && fp[field]) { if(field==='doi' && kept.source==='arxiv') {kept.published_doi ||= fp[field];} else kept[field] = item[field] || fp[field]; }
    for (const field of ['openalex_id', 'semantic_scholar_id', 'corpus_id', 'version_number']) if (!kept[field] && item[field]) kept[field] = item[field];
  }
  for (const [sourceIndex, item] of items.entries()) {
    const keys = dedupeKeysForItem(item);
    // Try reliable aliases before URL/title; a weak key may name several distinct works.
    keys.sort((a, b) => Number(['url', 'title'].includes(a.type)) - Number(['url', 'title'].includes(b.type)));
    let matched;
    let keptIndex;
    for (const entry of keys) {
      const index = [...(seen.get(entry.key) || [])].find(index => isCompatibleLiteratureMatch(item, out[index], entry.type));
      if (index !== undefined) { matched = entry; keptIndex = index; break; }
    }
    if (matched) {
      // A later DOI+PMID record can bridge two previously separate groups.
      for (const entry of keys.filter(entry => !['url', 'title'].includes(entry.type))) {
        for (const index of [...(seen.get(entry.key) || [])]) {
          if (!out[index] || index === keptIndex || !isCompatibleLiteratureMatch(item, out[index], entry.type)
            || !isCompatibleLiteratureMatch(out[keptIndex], out[index], entry.type)) continue;
          const target = Math.min(keptIndex, index), removed = Math.max(keptIndex, index);
          mergeRecord(out[target], out[removed]);
          duplicateGroups.push({ kept_index: target, duplicate_index: originalIndexes[removed], key_type: entry.type,
            key_hash: hashText(entry.key).slice(0, 16), duplicate_title_preview: cleanText(out[removed].title).slice(0, 120) });
          skippedByKeyType[entry.type] = (skippedByKeyType[entry.type] || 0) + 1;
          out[removed] = null;
          mergedInto.set(removed, target);
          for (const indexes of seen.values()) if (indexes.delete(removed)) indexes.add(target);
          keptIndex = target;
        }
      }
      skippedByKeyType[matched.type] = (skippedByKeyType[matched.type] || 0) + 1;
      duplicateGroups.push({
        kept_index: keptIndex,
        duplicate_index: sourceIndex,
        key_type: matched.type,
        key_hash: hashText(matched.key).slice(0, 16),
        duplicate_title_preview: cleanText(item.title).slice(0, 120),
      });
      const kept = out[keptIndex];
      if (kept) {
        mergeRecord(kept, item);
        for (const entry of keys) {
          if (!seen.has(entry.key)) seen.set(entry.key, new Set());
          seen.get(entry.key).add(keptIndex);
        }
      }
      continue;
    }
    keptIndex = out.length;
    for (const entry of keys) {
      if (!seen.has(entry.key)) seen.set(entry.key, new Set());
      seen.get(entry.key).add(keptIndex);
    }
    const sources = provenanceSources(item);
    if (sources.length) item.retrieval_sources = sources;
    out.push(item);
    originalIndexes.push(sourceIndex);
  }
  const compactIndexes = new Map();
  const compact = out.filter((item, index) => { if (!item) return false; compactIndexes.set(index, compactIndexes.size); return true; });
  for (const group of duplicateGroups) {
    while (mergedInto.has(group.kept_index)) group.kept_index = mergedInto.get(group.kept_index);
    group.kept_index = compactIndexes.get(group.kept_index);
  }
  return {
    items: compact,
    diagnostics: {
      fetched_count: items.length,
      deduped_count: compact.length,
      duplicate_removed_count: Math.max(0, items.length - compact.length),
      skipped_by_key_type: skippedByKeyType,
      duplicate_groups: duplicateGroups.slice(0, 50),
      duplicate_groups_truncated: duplicateGroups.length > 50,
    },
  };
}

export function countPotentialDuplicateTitles(items = []) {
  const counts = new Map();
  for (const item of items) {
    const title = normTitle(item.title);
    if (!title) continue;
    counts.set(title, (counts.get(title) || 0) + 1);
  }
  return [...counts.values()].filter((count) => count > 1).length;
}
