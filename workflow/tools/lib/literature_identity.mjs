import { normalizeDoi } from "./doi_normalization.mjs";

export const LITERATURE_IDENTITY_PRIORITY = ["doi", "pmid", "pmcid", "arxiv", "openalex", "url", "title"];

function normalizeValue(value) {
  return String(value || "").toLowerCase().trim();
}

export function normalizeLiteratureIdentifier(type, value) {
  if (value != null && !['string', 'number'].includes(typeof value)) return '';
  let id = normalizeValue(value).normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '');
  if (type === 'doi') return normalizeDoi(value);
  if (type === 'pmid') id = id.replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//, '').replace(/^pmid:\s*/, '').replace(/\/$/, '');
  if (type === 'pmcid') id = id.replace(/^https?:\/\/(?:www\.)?(?:ncbi\.nlm\.nih\.gov\/pmc|pmc\.ncbi\.nlm\.nih\.gov)\/articles\//, '').replace(/^pmcid:\s*/, '').replace(/\/$/, '');
  if (type === 'pmcid' && /^\d+$/.test(id)) id = `pmc${id}`;
  if (type === 'arxiv') id = id.replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//, '').replace(/^arxiv:\s*/, '').replace(/\.pdf$/, '');
  if (type === 'openalex') id = id.replace(/^https?:\/\/openalex\.org\//, '').replace(/^openalex:\s*/, '');
  return id;
}

export function normalizeLiteratureUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return raw.replace(/#.*$/, "").replace(/\/$/, "").toLowerCase();
  }
}

export function normalizeTitleForExistingDedupe(value) {
  return String(value || "")
    .normalize("NFKC").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/[\u2010-\u2015\u2212\uff0d]/g, "-").replace(/[\u2018\u2019\u201A\u201B\u02BC\u2032\uff07]/g, "'").replace(/[\u201C\u201D\u201E\u201F\u2033\uff02]/g, '"')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/[\uFE30\uFE31\uFE32\uFE33\uFE34\uFE58\uFE63\uff0d]/g, "-")
    .replace(/\.{3}/g, " ").replace(/…/g, " ").replace(/~/g, " ").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[\uff10-\uff19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 48))
    .replace(/[\uff21-\uff3a]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF21 + 97))
    .replace(/[\uff41-\uff5a]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF41 + 97))
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "").replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ").trim();
}

export function getLiteratureDedupeFingerprints(item = {}) {
  const extra = String(item.extra || item.Extra || "");
  return {
    doi: normalizeDoi(item.doi || item.DOI || ""),
    pmid: normalizeLiteratureIdentifier('pmid', item.pmid || extra.match(/PMID:\s*([^\s]+)/i)?.[1] || ""),
    pmcid: normalizeLiteratureIdentifier('pmcid', item.pmcid || extra.match(/PMCID:\s*([^\s]+)/i)?.[1] || ""),
    arxiv: normalizeLiteratureIdentifier('arxiv', item.arxiv || item.arxiv_id || item.arXiv || extra.match(/arXiv:\s*([^\s]+)/i)?.[1] || ""),
    openalex: normalizeLiteratureIdentifier('openalex', item.openalex || item.openalex_id || item.openAlex || ""),
    url: normalizeLiteratureUrl(item.url || item.URL || ""),
    title: normalizeTitleForExistingDedupe(item.title || ""),
  };
}

export function europePmcIdentityKeys(item = {}) {
  const pairs = [...(Array.isArray(item.europe_pmc_identifiers) ? item.europe_pmc_identifiers : []), {source:item.europe_pmc_source,id:item.europe_pmc_id}];
  return [...new Set(pairs.filter(row => row?.source && row?.id).map(row => `europe_pmc:${encodeURIComponent(normalizeValue(row.source))}:${encodeURIComponent(normalizeValue(row.id))}`))];
}

export function arxivBaseIdentifier(value) {
  const id=normalizeLiteratureIdentifier('arxiv',value);
  return /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v[1-9]\d*)?$/.test(id) ? id.replace(/v\d+$/,'') : '';
}

export function getLiteratureIdentityKeys(item = {}) {
  const fingerprints = getLiteratureDedupeFingerprints(item);
  const keys = LITERATURE_IDENTITY_PRIORITY
    .map((type) => fingerprints[type] ? `${type}:${fingerprints[type]}` : "")
    .filter(Boolean);
  // Supplemental retrieval aliases do not change legacy canonical IDs or index schema.
  for (const [type, value] of [['semantic_scholar', item.semantic_scholar_id], ['corpus', item.corpus_id]]) {
    if (value) keys.push(`${type}:${normalizeValue(value)}`);
  }
  const arxivBase=arxivBaseIdentifier(fingerprints.arxiv);
  if(arxivBase) keys.push(`arxiv_base:${arxivBase}`);
  keys.push(...europePmcIdentityKeys(item));
  return keys;
}

export function isCompatibleLiteratureMatch(left = {}, right = {}, type = 'title') {
  const a = getLiteratureDedupeFingerprints(left), b = getLiteratureDedupeFingerprints(right);
  const formalArxiv=item=>item.source==='arxiv'||item.source_platform==='arxiv'||Array.isArray(item.arxiv_versions)&&item.arxiv_versions.length>0;
  const preprint=formalArxiv(left)?left:formalArxiv(right)?right:null,other=preprint===left?right:left;
  if(preprint&&!formalArxiv(other)&&other.is_preprint!==true&&(other.is_preprint===false||getLiteratureDedupeFingerprints(other).doi))return false;
  if(type==='arxiv_base') {
    if(!preprint||!arxivBaseIdentifier(a.arxiv)||arxivBaseIdentifier(a.arxiv)!==arxivBaseIdentifier(b.arxiv))return false;
    return ['doi','pmid','pmcid'].every(field=>!a[field]||!b[field]||a[field]===b[field]);
  }
  const strong = LITERATURE_IDENTITY_PRIORITY.slice(0, -2);
  const rank = strong.indexOf(type);
  for (const field of rank < 0 ? strong : strong.slice(0, rank)) {
    if (a[field] && b[field] && a[field] !== b[field]) return false;
  }
  if (rank >= 0 || ['semantic_scholar', 'corpus', 'europe_pmc'].includes(type)) return true;
  for (const field of ['semantic_scholar_id', 'corpus_id']) {
    if (left[field] && right[field] && normalizeValue(left[field]) !== normalizeValue(right[field])) return false;
  }
  if (typeof left.is_preprint === 'boolean' && typeof right.is_preprint === 'boolean' && left.is_preprint !== right.is_preprint) return false;
  if (type === 'title') {
    const leftPairs = europePmcIdentityKeys(left), rightPairs = europePmcIdentityKeys(right);
    if (leftPairs.length && rightPairs.length && !leftPairs.some(key => rightPairs.includes(key))) return false;
    const year = item => String(item.publication_year || item.year || item.publication_date || item.pubdate || '').match(/\b\d{4}\b/)?.[0];
    if (year(left) && year(right) && year(left) !== year(right)) return false;
    if (left.authors && right.authors && normalizeValue(left.authors) !== normalizeValue(right.authors)) return false;
  }
  return true;
}

export function matchLiteratureIdentity(item, fingerprintMaps = {}) {
  const fingerprints = getLiteratureDedupeFingerprints(item);
  for (const type of LITERATURE_IDENTITY_PRIORITY) {
    const value = fingerprints[type];
    const match = value && fingerprintMaps[type]?.[value];
    if (match) return { ...match, type, value };
  }
  return null;
}
