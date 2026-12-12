import { campaignWindow, windowExpired, windowUpcoming } from './campaign-terms.mjs';
// Turns RawBonus[] (raw strings as scraped) into contract-shaped routes.
//
// RawBonus = { bankName, partnerName, pct, endDateRaw, sourceUrl }

import { readFileSync } from 'node:fs';

import { resolveBank, resolvePartner, partnerDisplayName } from './aliases.mjs';
import { deriveHistory } from './history.mjs';

// mp/hist/typical used to be seeded by copying them out of sample/feed.json
// whenever a route id matched. sample/feed.json is SIMULATED demo data, so the
// public feed was shipping invented past bonus windows as if they were real —
// and the extension's quality badge ("BEST EVER", "ALL-TIME HIGH") was being
// computed from them. That seeding is gone and must never come back: the only
// admissible source of history is a real scraped archive (see history.mjs).
// A route with no archived window gets hist: [], mp: all zeros, no `next`.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "we have no evidence", not "it's unlikely" - zeros, not a nonzero guess.
const NO_HISTORY_MP = Array(12).fill(0);

// Forecast-only routes are capped so the feed can't balloon as the archive
// grows. 120 also accommodates pairs with one archived campaign under the
// pooled model — the old cap of 25 silently dropped routes
// like c1-af and bilt-vs, so the client's by-airline cards showed an airline
// with HALF its banks missing, which reads as "this bank never bonuses here".
const MAX_FORECAST_ROUTES = 120;

// `time` (transfer speed) is curated partner metadata, not something any
// source publishes per bonus. It used to come from the simulated sample feed;
// it now has a real home in sample/partners.json `transferTimes`, transcribed
// from Frequent Miler's published per-bank transfer-time tables.
//
// The map is keyed bank -> airline code because speed genuinely varies by bank
// for the same airline: Amex->Cathay is 4-8 hours while Capital One->Cathay is
// 1-2 days, and Citi reaches Avios programs via Qatar (~1 day) where every
// other bank is instant. A per-airline map would have to pick one and be wrong
// for the rest.
//
// A pair with no published figure is deliberately absent (Livelo/Esfera -> the
// Brazilian carriers are not covered by any source we trust) and falls back to
// the em dash the client already renders for unknown values. An honest blank
// beats an invented "INSTANT" that makes someone miss a transfer deadline.
const UNKNOWN_TIME = '—';
const { transferTimes: TRANSFER_TIMES = {}, directory: DIRECTORY } = JSON.parse(
  readFileSync(new URL('../sample/partners.json', import.meta.url), 'utf8'),
);

const transferTime = (bank, code) => TRANSFER_TIMES[bank]?.[code] ?? UNKNOWN_TIME;

function monthIndex(name) {
  const idx = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  return idx === -1 ? null : idx;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isoFromParts(year, monthIdx, day) {
  const d = new Date(Date.UTC(year, monthIdx, day));
  // reject invalid combos that Date would otherwise silently roll over (e.g. Feb 30)
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIdx || d.getUTCDate() !== day) return null;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

// No-year formats ("25/07", "until Jul 25") use the nearest calendar year.
function yearForMonthDay(monthIdx, day, now) {
  const thisYear = now.getUTCFullYear();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // A banner often lingers after expiry. Rolling every past day into next
  // year resurrects yesterday's promotion for 364 days. The closest year
  // also handles December/January without that false extension.
  return [thisYear - 1, thisYear, thisYear + 1].sort((a, b) =>
    Math.abs(Date.UTC(a, monthIdx, day) - today) - Math.abs(Date.UTC(b, monthIdx, day) - today))[0];
}

/**
 * Parses the date shapes our known sources use:
 *   "July 25, 2026"  - full month name + day + year
 *   "7/25/26"        - M/D/YY or M/D/YYYY (US)
 *   "25/07"          - D/M, no year (BR sources)
 *   "until Jul 25"   - "until" + abbreviated month + day, no year
 * Returns an ISO YYYY-MM-DD string, or null if the string doesn't match any
 * known shape (including empty/missing strings) - callers treat null as "no
 * live bonus, forecast row only".
 */
export function parseEndDate(raw, now = new Date()) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().replace(/^until\s+/i, '');
  if (!s) return null;

  // "July 25, 2026" / "July 25 2026"
  let m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})$/);
  if (m) {
    const mi = monthIndex(m[1]);
    return mi === null ? null : isoFromParts(Number(m[3]), mi, Number(m[2]));
  }

  // "7/25/26" or "7/25/2026" - M/D/Y
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const mi = Number(m[1]) - 1;
    if (mi < 0 || mi > 11) return null;
    return isoFromParts(year, mi, Number(m[2]));
  }

  // "25/07" - D/M, no year
  m = s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (m) {
    const day = Number(m[1]);
    const mi = Number(m[2]) - 1;
    if (mi < 0 || mi > 11) return null;
    return isoFromParts(yearForMonthDay(mi, day, now), mi, day);
  }

  // "Jul 25" (after stripping the "until " prefix above)
  m = s.match(/^([A-Za-z]{3,})\s+(\d{1,2})$/);
  if (m) {
    const mi = monthIndex(m[1]);
    if (mi === null) return null;
    const day = Number(m[2]);
    return isoFromParts(yearForMonthDay(mi, day, now), mi, day);
  }

  return null;
}

// Only the originating account determines the relevant market. The destination
// region can describe the partner airline and must never select the bank.
function supportedMarket(raw, bank, code) {
  const region = raw.originRegion?.trim();
  if (region) return ['LIV','ESF'].includes(bank) ? /^(br|bra[sz]il)$/i.test(region)
    : /^(u\.?s\.?(?:a\.?)?|united states(?: of america)?)$/i.test(region);
  if (raw.sourceId !== 'awardwallet') return true;
  // AW omits region labels on some domestic rows. Without one, require the
  // known direct relationship. New/unknown pairs remain in the review list.
  const directory = DIRECTORY[bank];
  return [directory?.air, directory?.hotel].some(rows => rows?.some(([name]) => resolvePartner(name) === code));
}

function publicUrl(value) {
  try {
    const u = new URL(value);
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

// Only transmit times actually published by the issuer.
function localTerms(raw, url, start, end) {
  if (!['livelo','esfera'].includes(raw.sourceId) || !end || !url?.startsWith('https://')) return;
  return {
    url,
    ...(start && raw.startTime ? { startsAt: start + 'T' + raw.startTime + ':00-03:00' } : {}),
    ...(raw.endTime ? { endsAt: end + 'T' + raw.endTime + ':00-03:00' } : {}),
  };
}

function campaignPeriod(raw, now) {
  const start = parseEndDate(raw.startDateRaw, now);
  const end = parseEndDate(raw.endDateRaw, now);
  const invalid = Boolean((raw.startDateRaw && !start) || (start && end && (
    start > end || (start === end && raw.startTime && raw.endTime && raw.startTime > raw.endTime)
  )));
  return { start, end, invalid };
}

// Undated offers are counted separately by the publisher.
export function invalidCampaignDates(raw, now) {
  return campaignPeriod(raw, now).invalid;
}

/**
 * @param {Array<{bankName:string, partnerName:string, pct:number, endDateRaw:string, sourceUrl:string}>} rawBonuses
 * @param {Date} now
 * @param {Map<string, object>} history derived real history, keyed by route id
 *   (defaults to whatever the sources recorded this run - see history.mjs)
 * @returns {{ routes: object[], unmapped: object[], sourceUrlsById: Record<string,string[]> }}
 */
export function normalize(rawBonuses, now = new Date(), history = deriveHistory(now)) {
  const unmapped = [];
  const byId = new Map();
  for (const raw of rawBonuses) {
    const bank = resolveBank(raw.bankName);
    const code = resolvePartner(raw.partnerName);
    if (!bank || !code || !supportedMarket(raw, bank, code)) {
      const reason = !bank ? 'unknown bank "' + raw.bankName + '"'
        : !code ? 'unknown partner "' + raw.partnerName + '"'
          : 'unknown bank market for this route: ' + (raw.originRegion || 'unspecified');
      unmapped.push({ ...raw, reason });
      continue;
    }
    const id = bank.toLowerCase() + '-' + code.toLowerCase();
    const { start, end, invalid } = campaignPeriod(raw, now);
    if (invalid) {
      unmapped.push({ ...raw, reason: 'invalid campaign dates' });
      continue;
    }
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ raw, bank, code, start, end, url: publicUrl(raw.campaignUrl) || publicUrl(raw.sourceUrl) });
  }

  const routes = [];
  const sourceUrlsById = {};
  for (const [id, rows] of byId) {
    // Resolve the start before ranking. Missing start information must never
    // turn an announced bonus into an active one, even if percentages differ.
    const candidates = rows.map(({ raw, start, end, url }) => {
      const known = rows.find(row => end && row.end === end && row.start);
      const first = start || known?.start;
      const window = campaignWindow(id, raw.pct, first, end, localTerms(raw, url, first, end));
      const rank = !end ? 0 : windowExpired(window, now) ? 1 : windowUpcoming(window, now) ? 2 : 3;
      const observation = url && {
        sourceId: raw.sourceId || new URL(url).hostname, url, pct: raw.pct,
        ...(start ? { startDate: start } : {}), ...(end ? { endDate: end } : {}),
        bonusKind: ['fixed', 'up_to'].includes(raw.bonusKind) ? raw.bonusKind : 'unknown',
        ...(raw.conditionsText ? { conditionsText: String(raw.conditionsText).slice(0, 600) } : {}),
      };
      return { window, rank, observation };
    });
    const { window, rank } = candidates.reduce((a, b) =>
      b.rank > a.rank || (b.rank === a.rank && b.window.pct > a.window.pct) ? b : a);
    const { bank, code } = rows[0];
    const h = history.get(id);
    const out = {
      id, bank, airline: partnerDisplayName(code), code,
      time: transferTime(bank, code),
      typical: h?.typical ?? '—',
      mp: h?.mp ?? NO_HISTORY_MP,
      p2: h?.p2 ?? NO_HISTORY_MP,
      ...(h?.wait === undefined ? {} : { wait: h.wait }),
      ...(h?.forecast ? { forecast: h.forecast } : {}),
      hist: h?.hist ?? [],
    };
    const observations = [...new Map(candidates
      .filter(o => o.observation && (o.rank === rank || (o.window.endDate && o.window.endDate === window.endDate)))
      .map(o => [JSON.stringify(o.observation), o.observation])).values()];
    if (observations.length) {
      const disagrees = key => new Set(observations.map(o => o[key]).filter(v => v != null && v !== 'unknown')).size > 1;
      const conflict = ['pct', 'startDate', 'endDate', 'bonusKind'].some(disagrees);
      out.offerEvidence = { status: conflict ? 'conflict' : 'observed', checkedAt: now.toISOString(), observations };
    }
    if (rank === 3) {
      out.active = window;
      // The just-extended campaign may already appear in the archive under
      // its previous deadline. Keep older, non-overlapping campaigns intact.
      out.hist = out.hist.filter(item => !(item.endDate && (item.endDate === window.endDate ||
        (window.startDate && item.startDate <= window.endDate && window.startDate <= item.endDate))));
    } else if (rank === 2) out.upcoming = window;
    else if (rank === 1) {
      const latest = h?.ended?.endedAt > window.endDate ? h.ended : { pct: window.pct, endedAt: window.endDate };
      if (now.getTime() - Date.parse(latest.endedAt) <= 30 * 86400000) out.ended = latest;
    } else if (h?.ended) out.ended = h.ended;
    routes.push(out);
    sourceUrlsById[id] = [...new Set(rows.map(({raw}) => raw.sourceUrl))];
  }

  // Forecast rows: routes with real archived history but no bonus running
  // right now. Without these the client's Forecast tab has nothing to render.
  // `next` is deliberately NOT attached to routes that are live - per
  // CONTRACT.md a route carries `active` alone or `next` alone.
  // A route that just ended earns a row even with no `next` to its name: the
  // Live tab's RECENTLY ENDED list is the whole point, and the routes most
  // likely to lack `next` are exactly the young ones (one archived window)
  // that the Brazilian and Rove sources keep producing.
  const forecasts = [];
  const endedOnly = [];
  for (const [id, h] of history) {
    if (byId.has(id)) continue;
    const hasForecast = h.forecast?.horizons?.length > 0;
    if (!h.next && !h.ended && !hasForecast) continue;
    const row = {
      id,
      bank: h.bank,
      airline: partnerDisplayName(h.code),
      code: h.code,
      time: transferTime(h.bank, h.code),
      typical: h.typical,
      mp: h.mp,
      p2: h.p2,
      ...(h.wait === undefined ? {} : { wait: h.wait }),
      ...(h.forecast ? { forecast: h.forecast } : {}),
      hist: h.hist,
      ...(h.ended === undefined ? {} : { ended: h.ended }),
      ...(h.next === undefined ? {} : { next: h.next }),
    };
    (h.next || hasForecast ? forecasts : endedOnly).push(row);
  }
  // `ended` rows sort to the front so the cap can never silently swallow one:
  // there are at most a handful at a time (a 30-day window), and losing one
  // costs a whole section of the Live tab, where losing a low-probability
  // forecast row costs one card in a list of forty.
  const probability = r => (r.forecast?.horizons?.[0]?.probability ?? (r.next?.prob ?? 0)/100)*100;
  forecasts.sort((a, b) => Number(Boolean(b.ended)) - Number(Boolean(a.ended)) || probability(b) - probability(a));
  const dropped = forecasts.slice(MAX_FORECAST_ROUTES);
  if (dropped.length) {
    console.log(`[normalize] forecast cap ${MAX_FORECAST_ROUTES}: dropped ${dropped.length} lower-probability route(s): ${dropped.map((r) => `${r.id}@${probability(r)}%`).join(', ')}`);
  }
  routes.push(...forecasts.slice(0, MAX_FORECAST_ROUTES), ...endedOnly);

  return { routes, unmapped, sourceUrlsById };
}
