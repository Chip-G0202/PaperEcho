import { feedbackIdentity } from './control_feedback_service.mjs';
import { LABELS } from './grade_primitives.mjs';
import { DEFAULT_MANAGED_ROOT_NAME, DEFAULT_ROOT_CHILD_SPECIAL_COLLECTION_NAMES, collectionKey, collectionName, parentCollectionKey } from './zotero_collection_guard.mjs';

export const zoteroKey = value => typeof value === 'string' && /^[A-Z0-9]{8}$/.test(value);
const bibliographicKeys = paper => {
  try { return feedbackIdentity(paper).filter(key => !key.startsWith('review:')); }
  catch { return []; }
};

export function sharesZoteroIdentity(left, right) {
  const other = new Map(right.map(key => [key.split(':', 1)[0], key]));
  let exact = false;
  for (const key of left) {
    const prior = other.get(key.split(':', 1)[0]);
    if (prior && prior !== key) return false;
    if (prior === key) exact = true;
  }
  return exact;
}

export function ratingBinding(summary, paper, backend) {
  const library = summary?.rating_sync_library;
  if (library?.backend !== backend || typeof library?.id !== 'string' || !library.id) return null;
  const keys = bibliographicKeys(paper);
  const rows = (summary.verified_write_items || []).filter(row => sharesZoteroIdentity(keys, bibliographicKeys(row)));
  if (rows.length !== 1) return null;
  const [row] = rows;
  if ((summary.rating_sync_unverified_items || []).includes(row.itemKey)) return null;
  const grade = Object.values(summary.grade_collections || {}).includes(row.grade_collection_key);
  const source = Object.values(summary.source_collections || {}).includes(row.source_collection_key);
  const { itemKey, source_collection_key: sourceKey } = row;
  const { pool_collection_key: rootKey, month_collection_key: monthKey, date_collection_key: dayKey } = summary;
  if (!grade || !source || ![itemKey, rootKey, monthKey, dayKey, sourceKey].every(zoteroKey)) return null;
  return { library:{ backend:library.backend, id:library.id }, itemKey, keys, rootKey, monthKey, dayKey, sourceKey,
    monthName:summary.month_collection_name, dayName:summary.date_collection_name };
}

export function verifyRatingSubject(binding, remote) {
  return remote?.key === binding.itemKey && !remote.missing && !remote.deleted && !remote.data?.deleted
    && !remote.data?.parentItem && !['attachment','note','annotation'].includes(remote.data?.itemType)
    && Array.isArray(remote.data?.collections) && remote.data.collections.every(zoteroKey)
    && remote.data.collections.includes(binding.sourceKey)
    && sharesZoteroIdentity(binding.keys, bibliographicKeys({
      ...remote.data,
      pmid: remote.data?.pmid || String(remote.data?.extra || '').match(/^PMID:\s*(\d+)/mi)?.[1],
      pmcid: remote.data?.pmcid || String(remote.data?.extra || '').match(/^PMCID:\s*(PMC\d+)/mi)?.[1],
    }));
}

const gradeNames = { ...LABELS, D:DEFAULT_ROOT_CHILD_SPECIAL_COLLECTION_NAMES[0] };

export function planRatingCollections(binding, grade, flat, current) {
  const match = (name, parent) => {
    const candidates = flat.filter(node => !node.deleted && collectionName(node) === name
      && (parentCollectionKey(node) || '') === parent);
    return candidates.length === 1 && zoteroKey(collectionKey(candidates[0])) ? candidates[0] : null;
  };
  const root = match(DEFAULT_MANAGED_ROOT_NAME, '');
  const month = match(binding.monthName, binding.rootKey);
  const day = match(binding.dayName, binding.monthKey);
  const source = flat.find(node => !node.deleted && collectionKey(node) === binding.sourceKey
    && parentCollectionKey(node) === binding.dayKey && ['RSS订阅','数据库检索'].includes(collectionName(node)));
  if (!root || !month || !day || !source || collectionKey(root) !== binding.rootKey
    || collectionKey(month) !== binding.monthKey || collectionKey(day) !== binding.dayKey) return null;
  const grades = Object.entries(gradeNames).map(([letter, name]) =>
    [letter, match(name, letter === 'D' ? binding.rootKey : binding.dayKey)]);
  // An ambiguous grade may be an old membership. Never guess which one to remove.
  if (grades.some(([letter, node]) => !node && flat.some(candidate => !candidate.deleted
    && collectionName(candidate) === gradeNames[letter] && parentCollectionKey(candidate) === (letter === 'D' ? binding.rootKey : binding.dayKey)))) return null;
  const target = collectionKey(grades.find(([letter]) => letter === grade)?.[1]);
  if (!target) return null;
  const remove = grades.map(([, node]) => collectionKey(node)).filter(key => key && key !== target && current.includes(key));
  const next = [...current.filter(key => !remove.includes(key))];
  if (!next.includes(target)) next.push(target);
  const checks = [root, month, day, source, ...grades.map(([, node]) => node).filter(Boolean)]
    .map(node => ({ key:collectionKey(node), name:collectionName(node), parent:parentCollectionKey(node) || '' }));
  return { target, remove, next, checks };
}
