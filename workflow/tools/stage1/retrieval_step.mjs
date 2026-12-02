import { XMLParser, XMLValidator } from "fast-xml-parser";
import { createServiceConcurrencyController, parseServerDelayMs } from "../lib/adaptive_concurrency.mjs";
import { buildNcbiESearchUrl, loadOpenAlexConfig, loadPubMedPmcSearchConfig, loadRssSources } from "../lib/literature_config.mjs";
import { cleanJournalName, inferJournalFromUrlSync } from "../lib/journal_name_cleaner.mjs";
import { normalizeLiteratureIdentifier } from "../lib/literature_identity.mjs";
import { normalizeDoi } from "../lib/doi_normalization.mjs";
import { normalizePublicationDate, publicationTypeMetadata } from "../lib/literature_metadata.mjs";
import { dedupWithDiagnostics } from "./dedupe_step.mjs";
import { setTimeout as sleep } from 'node:timers/promises';
import { workflowCancellationSignal } from '../lib/workflow_cancellation.mjs';
import { openAlexError, openAlexResponseError, openAlexStatus, openAlexMessage, openAlexQuota, openAlexLimit } from '../lib/openalex_request_policy.mjs';
import { buildOpenAlexQueryPlan, buildQueryHealthProbes, buildSearchIntent, buildSemanticRescueText, openAlexSearchParameterForQuery } from "./search_intent.mjs";
import {
  buildSourceState,
  canonicalQueryHash,
  loadSourceState,
  sanitizeSourceUrl,
  sourceStatePath,
  sourceInitialWindowAnchor,
} from "./source_state.mjs";

const RSS_ADAPTER_VERSION = "rss-fast-xml-parser-v2";
const NCBI_ADAPTER_VERSION = "ncbi-esearch-efetch-v1";
const OPENALEX_ADAPTER_VERSION = "openalex-intent-cursor-v2";
const SOURCE_HTTP_MAX_CONCURRENCY = 4;
const xmlOptions = {
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
};
const xmlParser = new XMLParser(xmlOptions);
const rssParser = new XMLParser({ ...xmlOptions, removeNSPrefix:false });

function resolveSourceHttpController(existing = null, service = "source_http") {
  return existing || createServiceConcurrencyController(service, {
    minConcurrency: 1,
    initialConcurrency: SOURCE_HTTP_MAX_CONCURRENCY,
    maxConcurrency: SOURCE_HTTP_MAX_CONCURRENCY,
  });
}

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function cleanText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/<\/?(?:a|b|br|div|em|i|p|span|strong)\b[^>]*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function xmlText(value) {
  if (value == null) return "";
  if (["string", "number", "boolean"].includes(typeof value)) return cleanText(value);
  if (Array.isArray(value)) {
    const fragments = [];
    const seen = new Set();
    for (const entry of value) {
      const text = cleanText(xmlText(entry));
      if (!text || seen.has(text)) continue;
      seen.add(text);
      fragments.push(text);
    }
    return cleanText(fragments.join(" "));
  }
  if (typeof value === "object") {
    if (value["#text"] != null) return cleanText(value["#text"]);
    return cleanText(Object.entries(value)
      .filter(([key]) => !key.startsWith("@_"))
      .map(([, entry]) => xmlText(entry))
      .filter(Boolean)
      .join(" "));
  }
  return "";
}

function parseXml(xml, label, parser = xmlParser) {
  const validity = XMLValidator.validate(String(xml || ""));
  if (validity !== true) throw new Error(`${label}_XML_INVALID`);
  return parser.parse(xml);
}

function responseHeader(response, name) {
  return response?.headers?.get?.(name) || "";
}

export async function fetchResponse(url, { timeoutMs = 15000, headers = {}, method = "GET", body, fetchImpl = globalThis.fetch, signal, redirect = 'follow', errorFromResponse } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once:true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect, headers, method, ...(body === undefined ? {} : { body }) });
    if (!response.ok && response.status !== 304) {
      const error = errorFromResponse ? await errorFromResponse(response) : new Error(`HTTP_${response.status}`);
      error.status = response.status;
      error.retryAfterMs = parseServerDelayMs(responseHeader(response, "Retry-After"));
      error.backoffMs = parseServerDelayMs(responseHeader(response, "Backoff"));
      throw error;
    }
    const responseBody = response.status === 304 ? "" : await response.text();
    return { ok: response.ok, status: response.status, headers: response.headers, text: async () => responseBody };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function fetchResponseWithRetry(url, options = {}, attempts = 3) {
  let lastError;
  const retryDelayMs = options.retryDelayMs ?? (options.fetchImpl === globalThis.fetch ? 600 : 0);
  const concurrencyController = options.concurrencyController || null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const startedAt = Date.now();
    try {
      await options.beforeAttempt?.();
      const execute = () => fetchResponse(url, options);
      const response = concurrencyController && options.controllerSlotOwned !== true
        ? await concurrencyController.run(execute, { observe: false })
        : await execute();
      const backoffMs = parseServerDelayMs(responseHeader(response, "Backoff"));
      if (backoffMs > 0) concurrencyController?.recordServerDirective({ backoffMs });
      concurrencyController?.recordSuccess(Date.now() - startedAt);
      return response;
    } catch (error) {
      lastError = error;
      options.onAttemptFailure?.({ attempt, error });
      if (options.shouldRetry && !options.shouldRetry(error, attempt)) throw error;
      const retryAfterMs = Math.max(0, Number(error?.retryAfterMs || 0));
      concurrencyController?.recordFailure(error);
      const delayMs = Math.max(retryAfterMs, retryDelayMs * attempt);
      if (attempt < attempts && delayMs > 0) await (options.retrySleep ? options.retrySleep(delayMs) : new Promise((resolve) => setTimeout(resolve, delayMs)));
    }
  }
  throw lastError || new Error("UNKNOWN_FETCH_ERROR");
}

export async function fetchText(url, timeoutMs = 15000, fetchImpl = globalThis.fetch) {
  const response = await fetchResponse(url, { timeoutMs, fetchImpl });
  return response.text();
}

export async function fetchTextWithRetry(url, attempts = 3, timeoutMs = 15000, fetchImpl = globalThis.fetch, concurrencyController = null) {
  const response = await fetchResponseWithRetry(url, { timeoutMs, fetchImpl, concurrencyController }, attempts);
  return response.text();
}

function rssField(entry, name) {
  const values = Object.entries(entry || {}).filter(([key]) => !key.startsWith('@_') && key.split(':').at(-1) === name).map(([,value]) => value);
  return values.length > 1 ? values : values[0];
}

function rssPublicationSource(entry, root, feed) {
  for (const [key,value] of Object.entries(entry || {})) {
    if (!key.endsWith(':source')) continue;
    const declaration = `@_xmlns:${key.split(':')[0]}`;
    const namespace = entry[declaration] || feed?.[declaration] || root?.[declaration];
    if (['http://purl.org/dc/elements/1.1/','http://purl.org/dc/terms/'].includes(namespace)) return value;
  }
  return '';
}

function rssLink(entry) {
  for (const link of asArray(rssField(entry,'link'))) {
    if (typeof link === "string") return cleanText(link);
    if (link?.["@_href"] && (!link["@_rel"] || link["@_rel"] === "alternate")) return cleanText(link["@_href"]);
  }
  return xmlText(rssField(entry,'link'));
}

export function parseRssItems(xml, sourceUrl, source = {}) {
  const document = parseXml(xml, "RSS", rssParser);
  const rss = rssField(document,'rss');
  const rdf = rssField(document,'RDF');
  const atomFeed = rssField(document,'feed');
  const rssChannel = rssField(rss,'channel');
  if (!rssChannel && !atomFeed && !rdf) throw new Error("RSS_FORMAT_UNSUPPORTED");
  const feed = rssChannel || atomFeed || rssField(rdf,'channel');
  const root = rss || atomFeed || rdf;
  const entries = asArray(rssChannel ? rssField(rssChannel,'item') : atomFeed ? rssField(atomFeed,'entry') : rssField(rdf,'item'));
  const channelTitle = xmlText(rssField(feed,'title'));
  return entries.flatMap((entry) => {
    const title = xmlText(rssField(entry,'title'));
    if (!title) return [];
    const link = rssLink(entry);
    const abstract = xmlText(rssField(entry,'description') || rssField(entry,'summary') || rssField(entry,'content') || rssField(entry,'encoded'));
    const identityText = [abstract, xmlText(rssField(entry,'identifier')), xmlText(rssField(entry,'id')), link].join(" ");
    const doi = (identityText.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i) || [])[0]?.replace(/[.,;)]+$/, "") || "";
    const journal = rssField(entry,'journal');
    const venue = [
      ['item',rssField(entry,'publicationName')], ['item',rssField(journal,'title') || journal],
      ['item',rssPublicationSource(entry,root,feed)], ['config',source.publicationTitle], ['feed',rssField(feed,'publicationName')],
    ].map(([origin,value]) => ({origin,title:xmlText(value)}))
      .filter(value => !/^https?:\/\//i.test(value.title))
      .map(value => ({...value,title:cleanJournalName(value.title)})).find(value => value.title);
    const publicationTitle = venue?.title || inferJournalFromUrlSync(link) || "";
    return [{
      source_channel: "rss",
      source_platform: "rss",
      feed_url: sourceUrl,
      feed_title: channelTitle,
      feed_name: source.name || '',
      journal: publicationTitle,
      publicationTitle,
      rss_publication_title_origin: venue?.origin || (publicationTitle ? 'url' : ''),
      item_type_hint: "journalArticle",
      title,
      url: link,
      abstract,
      doi: doi.toLowerCase(),
      authors: xmlText(rssField(entry,'author') || rssField(entry,'creator')),
      pubdate: xmlText(rssField(entry,'pubDate') || rssField(entry,'published') || rssField(entry,'updated') || rssField(entry,'date')),
    }];
  });
}

function rssNamespace(url) {
  const sanitizedUrl = sanitizeSourceUrl(url);
  const queryHash = canonicalQueryHash({ adapterVersion: RSS_ADAPTER_VERSION, url: sanitizedUrl });
  return { source: `rss-${canonicalQueryHash(sanitizedUrl).slice(0, 16)}`, queryHash, sanitizedUrl };
}

export async function fetchRssAll({ root, profile = "weekly", stateRoot = "", fetchImpl = globalThis.fetch, now = new Date(), sourceConcurrencyController = null } = {}) {
  const rssConfig = loadRssSources({ root });
  const controller = resolveSourceHttpController(sourceConcurrencyController, "retrieval_rss");
  const feedResults = await controller.map(rssConfig.sources, async (source) => {
    const { url } = source;
    const checkedAt = new Date(now).toISOString();
    const namespace = rssNamespace(url);
    const filePath = sourceStatePath({ stateRoot, profile, source: namespace.source, queryHash: namespace.queryHash });
    const previous = await loadSourceState(filePath);
    const headers = {};
    if (previous?.validators?.etag) headers["If-None-Match"] = previous.validators.etag;
    if (previous?.validators?.lastModified) headers["If-Modified-Since"] = previous.validators.lastModified;
    let proposal;
    let parsed = [];
    let failure = null;
    try {
      const response = await fetchResponseWithRetry(url, {
        timeoutMs: 15000,
        headers,
        fetchImpl,
        concurrencyController: controller,
        controllerSlotOwned: true,
      }, 3);
      if (response.status === 304) {
        proposal = {
          complete: true,
          notModified: true,
          itemCount: 0,
          validators: previous?.validators || {},
          committed: { ...(previous?.committed || {}), lastSuccessfulCheck: checkedAt },
        };
      } else {
        parsed = parseRssItems(await response.text(), namespace.sanitizedUrl, source);
        proposal = {
          complete: true,
          itemCount: parsed.length,
          validators: {
            etag: responseHeader(response, "etag"),
            lastModified: responseHeader(response, "last-modified"),
          },
          committed: { lastSuccessfulCheck: checkedAt },
        };
      }
    } catch (error) {
      proposal = { complete: false, failureStage: /XML/.test(error.message) ? "parse" : "request", error: error.message };
      failure = { feed: namespace.sanitizedUrl, stage: proposal.failureStage, error: String(error.message || error) };
    }
    const state = buildSourceState({ previous, profile, source: namespace.source, queryHash: namespace.queryHash, adapterVersion: RSS_ADAPTER_VERSION, proposal, checkedAt });
    return {
      items: parsed,
      failure,
      stateUpdate: filePath ? { path: filePath, state } : null,
      audit: { source: namespace.source, queryHash: namespace.queryHash, complete: proposal.complete, notModified: proposal.notModified === true, itemCount: proposal.itemCount || 0, pagesCompleted: proposal.complete ? 1 : 0, failureStage: proposal.failureStage || null },
    };
  }, { observe: false });
  const items = feedResults.flatMap((result) => result.items);
  const failed = feedResults.map((result) => result.failure).filter(Boolean);
  const audit = feedResults.map((result) => result.audit);
  const stateUpdates = feedResults.map((result) => result.stateUpdate).filter(Boolean);
  return { items, failed, config: rssConfig, audit, stateUpdates };
}

export function hasExplicitNcbiDateConstraint(query) {
  return /\[(?:pdat|dp|edat|crdt|mhda|dcom)\]/i.test(String(query || ""));
}

function isoDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

function ncbiDay(value) {
  return isoDay(value).replace(/-/g, "/");
}

function subtractDays(value, days) {
  const date = new Date(value);
  date.setUTCDate(date.getUTCDate() - days);
  return date;
}

function ncbiWindow({ database, cfg, previous, now }) {
  const query = hasExplicitNcbiDateConstraint(cfg.query) ? cfg.query : (cfg.effective_query || cfg.query);
  if (hasExplicitNcbiDateConstraint(query)) return { explicit: true, datetype: null, minDate: null, maxDate: null };
  const committedThrough = previous?.committed?.committedThrough;
  const min = committedThrough
    ? subtractDays(`${committedThrough}T00:00:00Z`, cfg.overlap_days || 3)
    : subtractDays(sourceInitialWindowAnchor(previous, now), cfg.days_back || 10);
  return {
    explicit: false,
    datetype: database === "pmc" ? "crdt" : "edat",
    minDate: ncbiDay(min),
    maxDate: ncbiDay(now),
  };
}

function articleId(entries, type) {
  const match = asArray(entries).find((entry) => String(entry?.["@_IdType"] || entry?.["@_EIdType"] || entry?.["@_pub-id-type"] || "").toLowerCase() === type);
  return xmlText(match);
}

function pubmedAuthors(article) {
  return asArray(article?.MedlineCitation?.Article?.AuthorList?.Author).map((author) => {
    return xmlText(author?.CollectiveName) || [xmlText(author?.ForeName || author?.Initials), xmlText(author?.LastName)].filter(Boolean).join(" ");
  }).filter(Boolean).join(", ");
}

function pubmedRecord(article) {
  const citation = article?.MedlineCitation || {};
  const body = citation.Article || {};
  const identifiers = article?.PubmedData?.ArticleIdList?.ArticleId;
  const pmid = xmlText(citation.PMID) || articleId(identifiers, "pubmed");
  const pmcid = articleId(identifiers, "pmc");
  const doi = articleId(identifiers, "doi") || articleId(body.ELocationID, "doi");
  return {
    source_channel: "database",
    source_platform: "pubmed",
    item_type_hint: "journalArticle",
    title: xmlText(body.ArticleTitle),
    url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
    abstract: xmlText(body.Abstract?.AbstractText),
    doi: normalizeDoi(doi),
    pmid,
    pmcid,
    authors: pubmedAuthors(article),
    journal: xmlText(body.Journal?.Title),
    publicationTitle: xmlText(body.Journal?.Title),
    pubdate: xmlText(body.Journal?.JournalIssue?.PubDate),
  };
}

function pmcAuthors(articleMeta) {
  const groups = asArray(articleMeta?.["contrib-group"]);
  return groups.flatMap((group) => asArray(group?.contrib))
    .filter((contrib) => !contrib?.["@_contrib-type"] || contrib["@_contrib-type"] === "author")
    .map((contrib) => xmlText(contrib?.collab) || [xmlText(contrib?.name?.["given-names"]), xmlText(contrib?.name?.surname)].filter(Boolean).join(" "))
    .filter(Boolean)
    .join(", ");
}

function pmcRecord(article) {
  const front = article?.front || {};
  const articleMeta = front?.["article-meta"] || {};
  const identifiers = articleMeta?.["article-id"];
  const pmcid = articleId(identifiers, "pmc") || articleId(identifiers, "pmcid");
  const pmid = articleId(identifiers, "pmid");
  const doi = articleId(identifiers, "doi");
  const journal = xmlText(front?.["journal-meta"]?.["journal-title-group"]?.["journal-title"] || front?.["journal-meta"]?.["journal-title"]);
  return {
    source_channel: "database",
    source_platform: "pmc",
    item_type_hint: "journalArticle",
    title: xmlText(articleMeta?.["title-group"]?.["article-title"]),
    url: `https://www.ncbi.nlm.nih.gov/pmc/articles/${pmcid}/`,
    abstract: xmlText(articleMeta?.abstract),
    doi: normalizeDoi(doi),
    pmid,
    pmcid,
    authors: pmcAuthors(articleMeta),
    journal,
    publicationTitle: journal,
    pubdate: xmlText(articleMeta?.["pub-date"]),
  };
}

export function parseNcbiDetails(xml, database) {
  const document = parseXml(xml, "NCBI");
  if (database === "pmc") {
    return asArray(document?.["pmc-articleset"]?.article || document?.article).map(pmcRecord);
  }
  const root = document?.PubmedArticleSet || document;
  return [...asArray(root?.PubmedArticle), ...asArray(root?.PubmedBookArticle)].map(pubmedRecord);
}

export function parsePubMedIntegrityRecords(xml) {
  const document = parseXml(xml, "PUBMED_INTEGRITY");
  const root = document?.PubmedArticleSet || document;
  return [...asArray(root?.PubmedArticle), ...asArray(root?.PubmedBookArticle)].map((article) => {
    const citation = article?.MedlineCitation || article?.BookDocument || {};
    const identifiers = article?.PubmedData?.ArticleIdList?.ArticleId;
    const pmid = xmlText(citation.PMID) || articleId(identifiers, "pubmed");
    const relations = asArray(citation?.CommentsCorrectionsList?.CommentsCorrections).map((relation) => ({
      refType: cleanText(relation?.["@_RefType"]),
      targetPmid: xmlText(relation?.PMID),
      note: xmlText(relation?.Note),
    })).filter((relation) => relation.refType || relation.targetPmid);
    return { pmid, relations };
  }).filter((record) => record.pmid);
}

function ncbiIdentity(database, item) {
  return database === "pmc" ? String(item.pmcid || "").replace(/^PMC/i, "") : String(item.pmid || "");
}

export async function fetchNcbiDatabase(database, cfg, { profile = "weekly", stateRoot = "", fetchImpl = globalThis.fetch, now = new Date(), sourceConcurrencyController = null } = {}) {
  const controller = resolveSourceHttpController(sourceConcurrencyController, `retrieval_${database}`);
  const effectiveQuery = hasExplicitNcbiDateConstraint(cfg.query) ? cfg.query : (cfg.effective_query || cfg.query);
  const semanticConfig = {
    adapterVersion: NCBI_ADAPTER_VERSION,
    database,
    query: effectiveQuery,
    sort: cfg.sort || "date",
    dateStrategy: hasExplicitNcbiDateConstraint(effectiveQuery) ? "explicit_query" : (database === "pmc" ? "crdt" : "edat"),
    overlapDays: cfg.overlap_days || 3,
    initialDaysBack: cfg.days_back || 10,
    pageSize: cfg.page_size || cfg.retmax || 300,
    detailBatchSize: Math.min(cfg.detail_batch_size || 200, 200),
    maxResults: cfg.max_results || 100000,
  };
  const queryHash = canonicalQueryHash(semanticConfig);
  const filePath = sourceStatePath({ stateRoot, profile, source: database, queryHash });
  const previous = await loadSourceState(filePath);
  const checkedAt = new Date(now).toISOString();
  const window = ncbiWindow({ database, cfg, previous, now: new Date(now) });
  const pageSize = cfg.page_size || cfg.retmax || 300;
  const maxResults = cfg.max_results || 100000;
  const ids = [];
  const items = [];
  let expectedCount = null;
  let pagesCompleted = 0;
  let detailBatchesCompleted = 0;
  let stage = "search";
  try {
    while (expectedCount == null || ids.length < expectedCount) {
      const url = buildNcbiESearchUrl({ ...cfg, effective_query: effectiveQuery }, database, {
        retstart: ids.length,
        retmax: pageSize,
        includeDate: !window.explicit,
        datetype: window.datetype,
        minDate: window.minDate,
        maxDate: window.maxDate,
      });
      const json = JSON.parse(await fetchTextWithRetry(url, 3, 20000, fetchImpl, controller));
      const result = json?.esearchresult || {};
      const pageIds = Array.isArray(result.idlist) ? result.idlist.map(String) : [];
      expectedCount ??= Number(result.count || 0);
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) throw new Error("NCBI_COUNT_INVALID");
      if (database === "pubmed" && expectedCount > 9999) throw new Error(`NCBI_PUBMED_API_RESULT_LIMIT_EXCEEDED_${expectedCount}`);
      if (expectedCount > maxResults) throw new Error(`NCBI_RESULT_LIMIT_EXCEEDED_${expectedCount}`);
      if (!pageIds.length && ids.length < expectedCount) throw new Error("NCBI_PAGING_INCOMPLETE");
      ids.push(...pageIds);
      pagesCompleted += 1;
      if (expectedCount === 0 || pageIds.length === 0) break;
    }
    if (ids.length !== expectedCount) throw new Error(`NCBI_PAGING_COUNT_MISMATCH_${ids.length}_${expectedCount}`);
    stage = "details";
    const batchSize = Math.min(cfg.detail_batch_size || 200, 200);
    const unresolvedIds = [];
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);
      const params = new URLSearchParams({ db: database, retmode: "xml", id: batch.join(",") });
      const xml = await fetchTextWithRetry(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?${params}`, 3, 20000, fetchImpl, controller);
      const parsed = parseNcbiDetails(xml, database);
      const returned = new Set(parsed.map((item) => ncbiIdentity(database, item)).filter(Boolean));
      const missing = batch.filter((id) => !returned.has(String(id).replace(/^PMC/i, "")));
      items.push(...parsed);
      const unresolvedBefore = unresolvedIds.length;
      for (const id of missing) {
        try {
          const singleParams = new URLSearchParams({ db: database, retmode: "xml", id });
          const singleXml = await fetchTextWithRetry(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?${singleParams}`, 2, 20000, fetchImpl, controller);
          const recovered = parseNcbiDetails(singleXml, database).find((item) => ncbiIdentity(database, item) === String(id).replace(/^PMC/i, ""));
          if (recovered) items.push(recovered);
          else unresolvedIds.push(id);
        } catch {
          unresolvedIds.push(id);
        }
      }
      if (unresolvedIds.length === unresolvedBefore) detailBatchesCompleted += 1;
    }
    if (unresolvedIds.length) throw new Error(`NCBI_DETAILS_INCOMPLETE_${unresolvedIds.length}`);
    const proposal = {
      complete: true,
      itemCount: items.length,
      committed: {
        dateType: window.datetype,
        overlapDays: cfg.overlap_days || 3,
        committedThrough: isoDay(now),
        explicitDateConstraint: window.explicit,
      },
    };
    const state = buildSourceState({ previous, profile, source: database, queryHash, adapterVersion: NCBI_ADAPTER_VERSION, proposal, checkedAt });
    return {
      items,
      failed: [],
      audit: { source: database, queryHash, complete: true, expectedCount, pagesCompleted, detailBatchesCompleted, window },
      stateUpdates: filePath ? [{ path: filePath, state }] : [],
    };
  } catch (error) {
    const proposal = { complete: false, failureStage: stage, error: error.message };
    const state = buildSourceState({ previous, profile, source: database, queryHash, adapterVersion: NCBI_ADAPTER_VERSION, proposal, checkedAt });
    return {
      items,
      failed: [{ source: database, stage, error: String(error.message || error) }],
      audit: { source: database, queryHash, complete: false, expectedCount, idsCollected: ids.length, itemsCollected: items.length, pagesCompleted, detailBatchesCompleted, failureStage: stage },
      stateUpdates: filePath ? [{ path: filePath, state }] : [],
    };
  }
}

export async function fetchPubMed(externalCfg, { root, profile = "weekly", stateRoot = "", fetchImpl = globalThis.fetch, now = new Date(), sourceConcurrencyController = null } = {}) {
  const cfg = externalCfg || loadPubMedPmcSearchConfig({ root, now });
  const items = [];
  const failed = [];
  const audit = [];
  const stateUpdates = [];
  for (const database of cfg.databases) {
    const controller = sourceConcurrencyController || resolveSourceHttpController(null, `retrieval_${database}`);
    const result = await fetchNcbiDatabase(database, cfg, { profile, stateRoot, fetchImpl, now, sourceConcurrencyController: controller });
    items.push(...result.items);
    failed.push(...result.failed);
    audit.push(result.audit);
    stateUpdates.push(...result.stateUpdates);
  }
  return { items, failed, config: cfg, audit, stateUpdates };
}

function decodeAbstractFromInvertedIndex(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== "object") return "";
  const wordPositions = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    for (const position of asArray(positions)) if (typeof position === "number") wordPositions.push({ word, position });
  }
  return wordPositions.sort((a, b) => a.position - b.position).map(({ word }) => word).join(" ").replace(/\s+/g, " ").trim();
}

function formatAuthors(authorships) {
  return asArray(authorships).slice(0, 10).map((entry) => entry?.author?.display_name || "").filter(Boolean).join(", ");
}

function extractVenue(primaryLocation) {
  return primaryLocation?.source?.display_name || primaryLocation?.venue || "";
}

export function normalizeOpenAlexItem(work) {
  work ||= {};
  const doi = normalizeDoi(work?.doi);
  const title = (typeof work?.title === 'string' ? work.title : '').replace(/\s+/g, " ").trim();
  const venue = extractVenue(work?.primary_location);
  const oaUrl = work?.open_access?.oa_url || "";
  return {
    source: "openalex",
    source_channel: "openalex",
    source_platform: "openalex",
    ...publicationTypeMetadata(work.type),
    title,
    url: work?.primary_location?.landing_page_url || (doi ? `https://doi.org/${doi}` : oaUrl) || work.id || "",
    abstract: decodeAbstractFromInvertedIndex(work?.abstract_inverted_index),
    doi,
    authors: formatAuthors(work?.authorships),
    publication_year: Number(normalizePublicationDate([work?.publication_year]).slice(0, 4)) || null,
    publication_date: normalizePublicationDate(work?.publication_date),
    journal: venue,
    publicationTitle: venue,
    openalex_id: String(work?.id || "").replace("https://openalex.org/", ""),
    is_open_access: work?.open_access?.is_oa === true,
    oa_url: oaUrl,
    oa_license: work.primary_location?.license || '',
    publication_version: work.primary_location?.version || '',
    pmid: normalizeLiteratureIdentifier('pmid', work.ids?.pmid),
    pmcid: normalizeLiteratureIdentifier('pmcid', work.ids?.pmcid).toUpperCase(),
    retrieval_sources: ["openalex"],
  };
}

function openAlexWindow(cfg, previous, now) {
  if (cfg.filters?.from_publication_date) {
    return { from: cfg.filters.from_publication_date, to: cfg.filters?.to_publication_date || null, strategy: "configured_publication_date" };
  }
  const committedThrough = previous?.committed?.committedThrough;
  const min = committedThrough
    ? subtractDays(`${committedThrough}T00:00:00Z`, cfg.overlap_days || 3)
    : subtractDays(sourceInitialWindowAnchor(previous, now), cfg.days_back || 10);
  return { from: isoDay(min), to: cfg.filters?.to_publication_date || isoDay(now), strategy: "free_publication_date_overlap" };
}

export function buildOpenAlexSearchParams(cfg, { cursor = "*", window = null, now = new Date() } = {}) {
  const params = new URLSearchParams();
  if (cfg.query) params.set(cfg.search_parameter || "search", cfg.query);
  params.set("per_page", String(openAlexLimit(cfg.per_page, 50, 100)));
  if (cfg.search_parameter !== "search.semantic") params.set("cursor", cursor);
  params.set("select", cfg.select || "id,doi,title,publication_year,publication_date,authorships,primary_location,abstract_inverted_index,open_access,type");
  if (cfg.mailto) params.set("mailto", cfg.mailto);
  const filters = [];
  if (cfg.filters?.type) filters.push(`type:${cfg.filters.type}`);
  const effectiveWindow = window || openAlexWindow(cfg, null, now);
  if (effectiveWindow.from) filters.push(`from_publication_date:${effectiveWindow.from}`);
  if (effectiveWindow.to) filters.push(`to_publication_date:${effectiveWindow.to}`);
  if (cfg.filters?.is_oa === true) filters.push("is_oa:true");
  if (asArray(cfg.filters?.concepts).length) filters.push(`concepts:${cfg.filters.concepts.join("|")}`);
  if (filters.length) params.set("filter", filters.join(","));
  if (cfg.sort) params.set("sort", cfg.sort);
  return `https://api.openalex.org/works?${params}`;
}

function uniqueByCanonicalIdentity(items = []) { return dedupWithDiagnostics(items).items; }

function latencyMetrics(values = []) {
  if (!values.length) return { count: 0, minMs: null, medianMs: null, maxMs: null };
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  const medianMs = ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
  return { count: values.length, minMs: ordered[0], medianMs, maxMs: ordered.at(-1) };
}

export async function fetchOpenAlex(externalCfg, { root, profile = "weekly", stateRoot = "", fetchImpl = globalThis.fetch, now = new Date(), sourceConcurrencyController = null, apiKey = '', signal = workflowCancellationSignal(), probeOnly = false, wait = (ms) => sleep(ms, undefined, { signal }) } = {}) {
  const controller = sourceConcurrencyController || createServiceConcurrencyController('retrieval_openalex', { minConcurrency:1, initialConcurrency:1, maxConcurrency:1 });
  const { api_key: ignoredLegacyKey, apiKey: ignoredConfigKey, ...cfg } = externalCfg || loadOpenAlexConfig({ root });
  const accessMode = apiKey ? 'key' : 'anonymous';
  const emptyMetrics = { source: "openalex", queryVariantCount: 0, requestCount: 0, totalReported: 0, fetched: 0, normalized: 0, uniqueAfterMerge: 0, duplicateCount: 0, errorCount: 0, "429Count": 0, zeroReason: "", degraded: false, latency: latencyMetrics() };
  if (!cfg.enabled) return { items: [], failed: [], config: cfg, audit: [], stateUpdates: [], metrics: { ...emptyMetrics, zeroReason: "disabled" }, skipped_reason: "openalex_disabled" };
  const intent = cfg.search_intent || buildSearchIntent({ query: cfg.query, keywordGroups: cfg.keyword_groups, publicationTypes: [cfg.filters?.type].filter(Boolean) });
  if (!intent.expression) return { items: [], failed: [], config: cfg, audit: [], stateUpdates: [], metrics: { ...emptyMetrics, zeroReason: "empty_query" }, skipped_reason: "empty_query" };
  const baseUrlLength = buildOpenAlexSearchParams({ ...cfg, query: "" }, { cursor: "*", now }).length;
  const requestBudget = openAlexLimit(cfg.request_budget, 8, 100);
  const maxPages = openAlexLimit(cfg.max_pages, 8, 100);
  const maxResults = openAlexLimit(cfg.max_results, 1000, 10000);
  const queryPlan = buildOpenAlexQueryPlan(intent, { maxEncodedUrlLength: 4000, maxQueryCharacters: Number(cfg.max_query_characters || 1400), baseUrlLength, requestBudget });
  if (!queryPlan.variants.length || queryPlan.errors.length) {
    const error = queryPlan.errors.join(",") || "OPENALEX_QUERY_COMPILATION_FAILED";
    return {
      items: [],
      failed: [{ source: "openalex", stage: "compiler", error }],
      config: cfg,
      audit: [{ source: "openalex", complete: false, pagesCompleted: 0, itemCount: 0, failureStage: "compiler", queryCompilerDegraded: true }],
      stateUpdates: [],
      metrics: { ...emptyMetrics, queryVariantCount: queryPlan.variants.length, errorCount: 1, zeroReason: "query_compiler_error", degraded: true },
    };
  }
  const semanticConfig = {
    adapterVersion: OPENALEX_ADAPTER_VERSION,
    queries: queryPlan.variants.map((variant) => variant.query),
    filters: cfg.filters,
    sort: cfg.sort || "",
    select: cfg.select || "",
    overlapDays: cfg.overlap_days || 3,
    initialDaysBack: cfg.days_back || 10,
    perPage: cfg.per_page || 50,
    requestBudget,
    searchParameter: queryPlan.searchParameter,
    updateStrategy: "free_publication_date_overlap",
  };
  const queryHash = canonicalQueryHash(semanticConfig);
  const filePath = sourceStatePath({ stateRoot, profile, source: "openalex", queryHash });
  const previous = await loadSourceState(filePath);
  const checkedAt = new Date(now).toISOString();
  const window = openAlexWindow(cfg, previous, new Date(now));
  const items = [];
  const variantTotals = [];
  const probeResults = [];
  const latencies = [];
  let pagesCompleted = 0;
  let requestCount = 0;
  let count429 = 0;
  let cursor = "";
  let semanticRescueUsed = false;
  let quota = {};
  let previousRequestAt = 0;
  const requestJson = async (url) => {
    if (url.length > 4094) throw new Error("OPENALEX_URL_LIMIT_GUARD");
    if (requestCount >= requestBudget) throw new Error("OPENALEX_REQUEST_BUDGET_EXCEEDED");
    const started = Date.now();
    try {
      const response = await fetchResponseWithRetry(url, {
        timeoutMs: openAlexLimit(cfg.timeout_ms, 15000, 30000),
        fetchImpl, signal, redirect: 'error',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        errorFromResponse: openAlexResponseError,
        concurrencyController: controller,
        retryDelayMs: fetchImpl === globalThis.fetch ? 500 : 0,
        retrySleep: wait,
        beforeAttempt: async () => {
          if (signal?.aborted) throw openAlexError('canceled');
          if (requestCount >= requestBudget) throw openAlexError('request_budget_exceeded');
          if (quota.remaining === 0) throw openAlexError('budget_exhausted');
          const interval = fetchImpl === globalThis.fetch ? Math.max(0, 250 - (Date.now() - previousRequestAt)) : 0;
          if (interval) await wait(interval);
          if (signal?.aborted) throw openAlexError('canceled');
          requestCount += 1; previousRequestAt = Date.now();
        },
        shouldRetry: error => !signal?.aborted && requestCount < requestBudget && Number(error.retryAfterMs || 0) <= 10000
          && (['OPENALEX_SERVER_ERROR', 'OPENALEX_RATE_LIMITED'].includes(error.code) || !error.status && (!error.code || ['AbortError', 'TimeoutError'].includes(error.name))),
        onAttemptFailure: ({ error }) => { if (Number(error?.status || 0) === 429) count429 += 1; },
      }, 3);
      quota = openAlexQuota(response.headers);
      return JSON.parse(await response.text());
    } finally {
      latencies.push(Date.now() - started);
    }
  };
  let failure = null;
  try {
    if (/[^\S ]|[\r\n]/.test(apiKey)) throw openAlexError('key_invalid');
    if (/(?:created|updated)_date/i.test(cfg.sort || '') || Object.keys(cfg.filters || {}).some(key => /(?:created|updated)_date/i.test(key))) throw openAlexError('plan_required');
    if (window.from && window.to && window.from > window.to) throw openAlexError('date_range_invalid');
    for (const variant of queryPlan.variants) {
      cursor = "*";
      let variantTotal = 0;
      let variantFetched = 0;
      while (cursor) {
        if (pagesCompleted >= maxPages) throw openAlexError('page_limit_reached');
        const json = await requestJson(buildOpenAlexSearchParams({ ...cfg, query: variant.query, search_parameter: queryPlan.searchParameter }, { cursor, window, now }));
        if (!Array.isArray(json?.results)) throw new Error("OPENALEX_RESULTS_INVALID");
        variantTotal = Math.max(variantTotal, Number(json?.meta?.count || 0));
        const results = json.results;
        const normalizedPage = results.map(normalizeOpenAlexItem);
        if (normalizedPage.some(item => !item.title)) throw openAlexError('results_invalid');
        const remaining = Math.max(0, maxResults - items.length);
        const truncated = normalizedPage.length > remaining;
        items.push(...normalizedPage.slice(0, remaining));
        pagesCompleted += 1;
        if (probeOnly) { cursor = ''; break; }
        variantFetched += results.length;
        const reported = Number(json?.meta?.count);
        const nextCursor = Number.isFinite(reported) && variantFetched >= reported ? '' : String(json?.meta?.next_cursor || "");
        if (Number.isFinite(reported) && reported > variantFetched && !nextCursor) throw openAlexError('paging_incomplete');
        if (truncated) throw openAlexError('result_limit_reached');
        if (items.length >= maxResults && (nextCursor || results.length > maxResults)) throw openAlexError('result_limit_reached');
        if (nextCursor && !apiKey) throw openAlexError('key_required_for_cursor');
        if (!results.length || !nextCursor) cursor = "";
        else if (nextCursor === cursor) throw new Error("OPENALEX_CURSOR_STALLED");
        else cursor = nextCursor;
      }
      variantTotals.push({ kind: variant.kind, total: variantTotal });
    }
    const primaryTotal = variantTotals.reduce((sum, entry) => sum + entry.total, 0);
    if (!probeOnly && primaryTotal === 0 && items.length === 0 && cfg.diagnostics_enabled !== false) {
      const probes = buildQueryHealthProbes(intent, { requestBudget: Math.min(Number(cfg.diagnostic_probe_budget || 6), Math.max(0, requestBudget - requestCount)) });
      for (const probe of probes) {
        const json = await requestJson(buildOpenAlexSearchParams({ ...cfg, query: probe.query, per_page: 1, search_parameter: openAlexSearchParameterForQuery(probe.query) }, { cursor: "*", window, now }));
        probeResults.push({ kind: probe.kind, groupIds: probe.groupIds, total: Number(json?.meta?.count || 0) });
      }
    }
    if (!probeOnly && !items.length && cfg.semantic_rescue_enabled === true && requestCount < requestBudget) {
      const semanticText = buildSemanticRescueText(intent, { maxChars: 2000 });
      if (semanticText) {
        const json = await requestJson(buildOpenAlexSearchParams({ ...cfg, query: semanticText, per_page: Math.min(50, Number(cfg.semantic_rescue_max_results || 25)), search_parameter: "search.semantic", sort: "" }, { cursor: "*", window, now }));
        if (!Array.isArray(json?.results)) throw new Error("OPENALEX_SEMANTIC_RESULTS_INVALID");
        const rescued = json.results.map(normalizeOpenAlexItem);
        items.push(...rescued.slice(0, maxResults));
        if (rescued.length > maxResults) throw openAlexError('result_limit_reached');
        semanticRescueUsed = json.results.length > 0;
      }
    }
    if (queryPlan.degradedReasons.includes("openalex_request_budget_truncated")) throw new Error("OPENALEX_QUERY_REQUEST_BUDGET_TRUNCATED");
  } catch (error) {
    failure = Object.assign(openAlexError(openAlexStatus(error, signal).replace(/^OPENALEX_/, '').toLowerCase()), { retryAfterMs: error.retryAfterMs });
  }
  const normalized = uniqueByCanonicalIdentity(items);
  const requiredProbeResults = probeResults.filter((probe) => probe.kind === "required_group");
  const queryOverConstrained = variantTotals.length > 0 && variantTotals.every((entry) => entry.total === 0) && requiredProbeResults.length > 0 && requiredProbeResults.every((probe) => probe.total > 0);
  const coreGroupZero = requiredProbeResults.some((probe) => probe.total === 0);
  const complete = !failure;
  const proposal = complete
    ? { complete: true, itemCount: normalized.length, committed: { committedThrough: window.to || isoDay(now), overlapDays: cfg.overlap_days || 3, strategy: window.strategy, terminalCursor: cursor || null } }
    : { complete: false, failureStage: "paging", error: failure.message };
  const state = buildSourceState({ previous, profile, source: "openalex", queryHash, adapterVersion: OPENALEX_ADAPTER_VERSION, proposal, checkedAt });
  const totalReported = variantTotals.reduce((sum, entry) => sum + entry.total, 0);
  const zeroReason = normalized.length
    ? (semanticRescueUsed ? "primary_zero_rescued_semantic" : "")
    : failure ? "source_failure"
      : queryOverConstrained ? "query_over_constrained"
        : coreGroupZero ? "term_database_coverage"
          : "healthy_zero";
  const failed = failure ? [{ source: "openalex", stage: "paging", error: String(failure.message || failure) }] : [];
  return {
    items: normalized,
    failed,
    config: cfg,
    audit: [{ source: "openalex", accessMode, quota, status: failure?.code || 'success', queryHash, complete, pagesCompleted, itemCount: normalized.length, totalReported, queryVariantCount: queryPlan.variants.length, queryCompilerDegraded: queryPlan.queryDegraded, degradedReasons: queryPlan.degradedReasons, queryOverConstrained, semanticRescueUsed, probeResults, failureStage: complete ? undefined : "paging", window, advancedUpdatedDateUsed: false }],
    stateUpdates: filePath ? [{ path: filePath, state }] : [],
    metrics: { source: "openalex", queryVariantCount: queryPlan.variants.length, requestCount, totalReported, fetched: items.length, normalized: normalized.length, uniqueAfterMerge: 0, duplicateCount: Math.max(0, items.length - normalized.length), errorCount: failed.length, "429Count": count429, zeroReason, degraded: failed.length > 0 || queryPlan.queryDegraded, latency: latencyMetrics(latencies), queryOverConstrained, queryCompilerDegraded: queryPlan.queryDegraded, semanticRescueUsed },
  };
}

export async function testOpenAlexConnection({ secrets, fetchImpl = globalThis.fetch, signal } = {}) {
  const metadata = (await secrets.list()).find(row => row.id === 'OPENALEX_API_KEY');
  if (!metadata || metadata.storageClass === 'unknown') return { ok:false, status:'OPENALEX_CREDENTIAL_UNAVAILABLE', message:openAlexMessage('OPENALEX_CREDENTIAL_UNAVAILABLE') };
  return secrets.withCredential('OPENALEX_API_KEY', async apiKey => {
    const result = await fetchOpenAlex({ enabled:true, query:'graphene', per_page:1, request_budget:1, diagnostics_enabled:false, select:'id,title', filters:{}, max_pages:1 }, { apiKey, fetchImpl, signal, probeOnly:true });
    const status = result.failed[0]?.error || 'success';
    return { ok:result.failed.length === 0, status, message:status === 'success' ? (apiKey ? 'Key 访问成功；账户额度与分页权限仍以官方响应为准。' : '匿名访问成功；仅可获取第一页，完整分页请配置免费 Key。') : openAlexMessage(status), accessMode:apiKey ? 'key' : 'anonymous', quota:result.audit[0]?.quota || {}, requestCount:result.metrics.requestCount, checkedAt:new Date().toISOString() };
  });
}

function retrievalFailureResult(source, error) {
  const message = String(error?.message || error);
  const audit = [{ source, complete: false, itemCount: 0, failureStage: "adapter" }];
  if (source === "rss") return { items: [], failed: [{ source: "rss", error: message }], config: { enabled_count: 0, warnings: [] }, audit, stateUpdates: [] };
  if (source === "pubmed") return { items: [], failed: [{ source: "pubmed", error: message }], config: { databases: [], warnings: [] }, audit, stateUpdates: [] };
  return {
    items: [],
    failed: [{ source, error: message }],
    config: { enabled: true, warnings: [] },
    audit,
    stateUpdates: [],
    metrics: { source, queryVariantCount: 0, requestCount: 0, totalReported: 0, fetched: 0, normalized: 0, uniqueAfterMerge: 0, duplicateCount: 0, errorCount: 1, "429Count": 0, zeroReason: "source_failure", degraded: true },
  };
}

export async function runSelectedRetrievalSources({
  root,
  pubmedPmcConfig,
  openAlexConfig = null,
  searchIntent = null,
  semanticScholarConfig = {},
  semanticScholarIntent = null,
  semanticScholarApiKey = "",
  openAlexApiKey = "",
  plan = {},
  fetchers = {},
  profile = "weekly",
  stateRoot = "",
  now = new Date(),
} = {}) {
  const { rssEnabled = false, pubmedEnabled = false, openalexEnabled = false, semanticScholarEnabled = false } = plan;
  const fetchRss = fetchers.fetchRssAll || fetchRssAll;
  const fetchPubmed = fetchers.fetchPubMed || fetchPubMed;
  const fetchOpenalex = fetchers.fetchOpenAlex || fetchOpenAlex;
  const fetchSemanticScholar = fetchers.fetchSemanticScholar || (async () => { throw new Error("SEMANTIC_SCHOLAR_ADAPTER_UNAVAILABLE"); });
  const shared = (source) => ({ root, profile, stateRoot, now, sourceConcurrencyController: resolveSourceHttpController(null, `retrieval_${source}`) });
  const tasks = [
    { key: "rss", enabled: rssEnabled, disabled: { items: [], failed: [], config: { enabled_count: 0, warnings: [] }, audit: [], stateUpdates: [] }, run: () => fetchRss(shared("rss")) },
    { key: "db", failureSource: "pubmed", enabled: pubmedEnabled, disabled: { items: [], failed: [], config: { databases: [], warnings: [] }, audit: [], stateUpdates: [] }, run: () => fetchPubmed(pubmedPmcConfig, shared("pubmed_pmc")) },
    { key: "openalex", enabled: openalexEnabled, disabled: { items: [], failed: [], config: { enabled: false, warnings: [] }, audit: [], stateUpdates: [], metrics: { source: "openalex", normalized: 0, degraded: false, zeroReason: "disabled" } }, run: () => fetchOpenalex({ ...(openAlexConfig || loadOpenAlexConfig({ root })), ...(searchIntent ? { search_intent: searchIntent } : {}) }, { ...shared("openalex"), apiKey:openAlexApiKey }) },
    { key: "semanticScholar", failureSource: "semantic_scholar", enabled: semanticScholarEnabled, disabled: { items: [], failed: [], config: { enabled: false, warnings: [] }, audit: [], stateUpdates: [], metrics: { source: "semantic_scholar", normalized: 0, degraded: false, zeroReason: "disabled" } }, run: () => fetchSemanticScholar(semanticScholarIntent || searchIntent, { ...semanticScholarConfig, enabled: true }, { profile, stateRoot, now, apiKey: semanticScholarApiKey }) },
  ];
  const settled = await Promise.allSettled(tasks.map(async (task) => task.enabled ? [task.key, await task.run()] : [task.key, task.disabled]));
  const result = {};
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const entry = settled[index];
    if (entry.status === "fulfilled") {
      const [key, value] = entry.value;
      result[key] = value;
    } else {
      result[task.key] = retrievalFailureResult(task.failureSource || task.key, entry.reason);
    }
  }
  return result;
}
