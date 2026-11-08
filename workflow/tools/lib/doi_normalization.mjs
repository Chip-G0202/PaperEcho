export function normalizeDoi(value) {
  if (value === null || value === undefined) return "";
  let normalized = String(value)
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\ufeff]/g, "")
    .trim()
    .toLowerCase()
    .replace(/^doi:\s*/, "")
    .trim();
  if (/^https?:\/\/(?:dx\.)?doi\.org\//.test(normalized)) {
    try { normalized = decodeURIComponent(new URL(normalized).pathname.slice(1)).toLowerCase(); }
    catch { return ""; }
  }
  return /^10\.\d{4,9}\/\S+$/.test(normalized) ? normalized : "";
}
