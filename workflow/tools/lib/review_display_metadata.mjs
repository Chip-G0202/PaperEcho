import { sanitizeSourceUrl } from '../stage1/source_state.mjs';
import { getPublicationVenue, cleanJournalName } from './journal_name_cleaner.mjs';
import { existingTranslatedTitle } from './title_translation_generation.mjs';
import { resolveCachedTranslation } from './title_translation_support.mjs';

// Match only the same sanitized Feed identity used by retrieval. Redacted URL
// collisions are ambiguous, even if their current labels happen to agree.
export function buildRssPublicationLookup(sources = []) {
  const lookup = new Map();
  for (const source of sources) {
    const url = typeof source === 'string' ? source : source?.url;
    const key = sanitizeSourceUrl(url);
    if (!key) continue;
    const previous = lookup.get(key);
    lookup.set(key, previous ? { ambiguous:true } : {
      title: cleanJournalName(source?.publicationTitle || ''),
      name: typeof source?.name === 'string' ? source.name.trim() : '',
    });
  }
  return lookup;
}

// Feed aliases are not publication venues. Config-derived names can be refreshed
// without rewriting historical papers; intrinsic article metadata still wins.
function displayPublicationVenue(item, lookup) {
  const venue = getPublicationVenue(item);
  const configured = lookup?.get(sanitizeSourceUrl(item.feed_url));
  if (configured && !configured.ambiguous && (!venue || item.rss_publication_title_origin === 'config')) return configured.title;
  return venue;
}

// Both review queues use this projection.
export function getReviewDisplayMetadata(item = {}, { translationCache = null, rssPublicationLookup = null } = {}) {
  const rawSource = String(item.source_platform || item.source_channel || item.source_type || item.source || '').trim();
  const source = ({ rss:'RSS', pubmed:'PubMed', pmc:'PMC', pubmed_pmc:'PubMed/PMC', openalex:'OpenAlex', semantic_scholar:'Semantic Scholar', crossref:'Crossref', europe_pmc:'Europe PMC', zotero:'Zotero', local_import:'Local' })[rawSource.toLowerCase()] || rawSource;
  const translatedTitle = existingTranslatedTitle(item) || existingTranslatedTitle({ title:item.title, translatedTitle:resolveCachedTranslation(translationCache,item.title) });
  const journal = displayPublicationVenue(item, rssPublicationLookup);
  const feed = source === 'RSS' ? rssPublicationLookup?.get(sanitizeSourceUrl(item.feed_url)) : null;
  // This is a presentation-only source label, never academic journal metadata.
  const feedDisplayName = !journal && feed && !feed.ambiguous ? feed.name || '' : '';
  const date = String(item.publication_date || item.pubdate || item.date || '').trim();
  const dateYear = date ? new Date(date).getUTCFullYear() : NaN;
  return {
    title:String(item.title || ''), translatedTitle, journal, feedDisplayName, source,
    year:String(item.year || item.publication_year || (Number.isFinite(dateYear) ? dateYear : '')), date,
    rawSourceLabel:String(item.feed_title || item.feed_name || (source === 'RSS' ? item.journal : '') || ''),
  };
}
