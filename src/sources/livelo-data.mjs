import { load } from 'cheerio';

// Livelo moved its public listings, campaign details and partner directory to
// Composer in December. Keep the previous container for archived pages.
export function liveloData(html) {
  const $ = load(html);
  const raw = $('script#__COMPOSER_DATA__').first().html() ?? $('script#__NEXT_DATA__').first().html();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function* nodes(value) {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value)) yield value;
  for (const child of Object.values(value)) yield* nodes(child);
}

export function liveloPartners(html) {
  for (const node of nodes(liveloData(html))) {
    if (Array.isArray(node.listPartners)) {
      return node.listPartners.filter(p => typeof p?.nomeParceiro === 'string' && p.nomeParceiro.trim()
        && (!p.status || p.status === 'Ativo'));
    }
  }
  return null;
}
