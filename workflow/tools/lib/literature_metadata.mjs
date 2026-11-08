// Pure normalization primitives shared by existing source adapters; no state or I/O.
export function normalizePublicationDate(value) {
  const parts = Array.isArray(value) ? value : String(value || '').trim().split('-');
  if (!/^\d{4}$/.test(String(parts[0] || ''))) return '';
  const year = Number(parts[0]);
  if (year < 1) return '';
  if (parts[1] === undefined) return String(parts[0]);
  const month = Number(parts[1]);
  if (!Number.isInteger(month) || month < 1 || month > 12) return '';
  const prefix = `${parts[0]}-${String(month).padStart(2, '0')}`;
  if (parts[2] === undefined) return prefix;
  const day = Number(parts[2]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maximum = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return parts.length === 3 && Number.isInteger(day) && day > 0 && day <= maximum ? `${prefix}-${String(day).padStart(2, '0')}` : '';
}

export function publicationTypeMetadata(value, preprint = false) {
  const types = (Array.isArray(value) ? value : [value]).filter(Boolean).map(String);
  const key = types.join(' ').toLowerCase();
  const isPreprint = preprint || /preprint|posted-content/.test(key);
  const itemType = isPreprint ? 'manuscript' : /book[ ._-]?(?:chapter|section)/.test(key) ? 'bookSection'
    : /book|monograph/.test(key) ? 'book' : /conference|proceedings/.test(key) ? 'conferencePaper'
    : /thesis|dissertation/.test(key) ? 'thesis' : /^report$/.test(key) ? 'report' : 'journalArticle';
  return { publication_type: types.join('; '), item_type_hint: itemType, ...(isPreprint ? { is_preprint: true } : {}) };
}
