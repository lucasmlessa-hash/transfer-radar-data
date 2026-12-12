import * as cheerio from 'cheerio';

import { liveloData, nodes } from './livelo-data.mjs';
import { brazilianDate } from './br-dates.mjs';

// Both public page formats carry the same offer cards.
//   props.pageProps.page.components[]        // type "cbc_previsibility"
//     .props.card.children[]                 // one node per offer card
//       .countdown            = { startDate, endDate }        // often null
//       .status.variations[]  = { status: "Vigente", title, description,
//                                 button: { redirectLink } }
//
// A transfer-bonus card is one whose CTA points at a transfer product page
// (/livelo-para-parceiros/<slug>/<SKU>) and whose copy says "N% de bônus".
// Everything else on /ofertas is shopping/points-earning promos.
//
// We walk the payload generically instead of hardcoding the component path:
// Livelo reshuffles carousels constantly, but the card node shape is stable.
//
// Livelo is its own bank, so bankName is the constant 'Livelo'.

const PDP_LINK = /\/livelo-para-parceiros\/([a-z0-9-]+)\//i;
const BONUS_PCT = /(\d+(?:[.,]\d+)?)\s*%\s*de\s*b[oô]nus/i;
const UNTIL_DDMM = /\bat[ée]\s+(?:(?:(?:às|as)\s+)?(\d{1,2})(?:h|:)(\d{2})?\s+(?:do\s+dia|de)\s+)?(\d{1,2}\/\d{1,2}(?:\/\d{4}|\/\d{2})?)\b(?!\/)/i;
const PARA_TAIL = /\bpara\s+(?:o|a|os|as)\s+(.+?)\s*$/i;
const INTERNAL_ACCOUNT_TRANSFER = /\b(?:transfer[eê]ncias?|transfira|transferir)\s+(?:(?:de\s+)?(?:seus\s+)?pontos\s+)?entre\s+(?:as\s+)?contas\s+(?:da\s+)?Livelo\b/gi;

// Clube Premium lists an airport ride as a perk. Only ignore the exact
// ground-transport phrase; the same card may still mention a points transfer.
const AIRPORT_RIDE = /\btransfer\s+para\s+(?:o\s+)?aeroporto\b/gi;

function cardText(variation) {
  return `${variation?.title ?? ''} ${variation?.description ?? ''}`.replace(/<[^>]+>|&nbsp;/gi, ' ');
}

function isPartnerTransferCandidate(link, text) {
  if (PDP_LINK.test(link)) return true;
  if (/\/instituicoes-financeiras\//i.test(link)) return false;
  // A Clube subscription can advertise transfers between two Livelo accounts.
  // Remove only that phrase so a separate partner transfer still gets checked.
  return /transf(?:er|ir)/i.test(text.replace(INTERNAL_ACCOUNT_TRANSFER, ' ').replace(AIRPORT_RIDE, ' '));
}

function clock(hour, minute = '00') {
  return hour && Number(hour) < 24 && Number(minute) < 60 ? hour.padStart(2, '0') + ':' + minute : null;
}

// "hilton-honors" -> "Hilton Honors". The URL slug is Livelo's own stable
// partner identity; the card title's phrasing is marketing copy that varies.
function fromSlug(slug) {
  return slug
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Convert dated instants to the local day and minute only once. Date-only
// countdowns are already local, so do not shift those across midnight.
function countdown(iso) {
  if (typeof iso !== 'string' || !iso) return {};
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (dateOnly) return { date: dateOnly[2] + '/' + dateOnly[3] + '/' + dateOnly[1] };
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(iso) || !Number.isFinite(Date.parse(iso))) return {};
  const local = new Date(Date.parse(iso) - 3 * 3600000).toISOString();
  return { date: local.slice(5, 7) + '/' + local.slice(8, 10) + '/' + local.slice(0, 4), time: local.slice(11, 16) };
}

// Campaign pages carry the validity separately from the undated offer card.
// Keep explicit years: D/M alone would roll an expired campaign into next year.
// Return M/D/YYYY, the year-bearing format understood by normalize.mjs.
function campaignDates(html, pct) {
  for (const node of nodes(liveloData(html))) {
    const campaign = node.campaign;
    if (!campaign) continue;
    const copy = cheerio.load(`${campaign.bonus ?? ''} ${campaign.longDescription ?? ''}`).text();
    const percentages = [...copy.matchAll(new RegExp(BONUS_PCT.source, 'gi'))]
      .map(m => Number(m[1].replace(',', '.')));
    // Avoid combining a stale card's percentage with a different campaign's dates.
    if (!percentages.includes(pct)) continue;
    const text = cheerio.load(`${campaign.partnercampaignalert ?? ''} ${campaign.longDescription ?? ''}`)
      .text().replace(/\s+/g, ' ');
    const m = text.match(/(?:(\d{1,2})(?:h|:)(\d{2})?\s+(?:do\s+dia|de)\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?\s+(?:at[ée]\s+(?:(?:as|às)\s+)?|às\s+)(?:(\d{1,2})(?:h|:)(\d{2})?\s+(?:(?:do\s+dia|de)\s+)?)?(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/i);
    if (!m) continue;
    const [, sh, si, sd, sm, sy, eh, ei, ed, em, ey] = m;
    const startTime = clock(sh, si), endTime = clock(eh, ei);
    if ((sh && !startTime) || (eh && !endTime)) continue;
    const endYear = ey.length === 2 ? 2000 + Number(ey) : Number(ey);
    const startYear = sy ? Number(sy) + (sy.length === 2 ? 2000 : 0) : endYear - (Number(sm) > Number(em) ? 1 : 0);
    const valid = (y, month, day) => {
      const d = new Date(Date.UTC(y, Number(month) - 1, Number(day)));
      return d.getUTCFullYear() === y && d.getUTCMonth() === Number(month) - 1 && d.getUTCDate() === Number(day);
    };
    if (!valid(startYear, sm, sd) || !valid(endYear, em, ed)) continue;
    if (Date.UTC(startYear, Number(sm) - 1, Number(sd)) > Date.UTC(endYear, Number(em) - 1, Number(ed))) continue;
    return { startDateRaw: sm + '/' + sd + '/' + startYear, endDateRaw: em + '/' + ed + '/' + endYear, startTime, endTime };
  }
  return null;
}

function* currentCards(data) {
  for (const node of nodes(data)) {
    if (!Array.isArray(node?.status?.variations) || node.status.forceClose) continue;
    for (const variation of node.status.variations) {
      if (!variation || (variation.status && !/vigente/i.test(variation.status))) continue;
      if (variation.statusCard && variation.statusCard !== 'active') continue;
      yield { node, variation };
    }
  }
}

function listingStatus(html) {
  let status = 'unreadable';
  for (const {variation} of currentCards(liveloData(html))) {
    const link = String(variation.button?.redirectLink ?? '');
    const copy = cardText(variation);
    if (isPartnerTransferCandidate(link, copy)) return 'offers';
    if (/\/juntar-pontos\/parceiros\//i.test(link) && /pontos|compr/i.test(copy)) status = 'empty';
  }
  return status;
}

export const source = {
  id: 'livelo',
  url: 'https://www.livelo.com.br/ofertas',
  hasListing: html => listingStatus(html) !== 'unreadable',
  isValidEmpty: html => listingStatus(html) === 'empty',
  async parse(html, { loadPage } = {}) {
    const out = [];
    Object.defineProperty(out, 'coverageComplete', {value: true, writable: true});

    const data = liveloData(html);
    if (!data) {
      console.warn('[livelo] public offer data missing or unreadable');
      out.coverageComplete = false;
      return out;
    }

    const seen = new Set();
    for (const {node, variation: v} of currentCards(data)) {
      const start = countdown(node?.countdown?.startDate);
      const end = countdown(node?.countdown?.endDate);

      const title = String(v?.title ?? '');
      const link = String(v?.button?.redirectLink ?? '');
      const text = cardText(v);
      if (!isPartnerTransferCandidate(link, text)) continue;
      const slug = link.match(PDP_LINK)?.[1];
      const pctMatch = text.match(BONUS_PCT);
      if (!pctMatch) {
        out.coverageComplete = false;
        console.warn(`[livelo] unrecognized transfer bonus: title=${JSON.stringify(title)} link=${JSON.stringify(link)}`);
        continue;
      }

      const partnerName = slug ? fromSlug(slug) : (title.match(PARA_TAIL)?.[1] ?? '').trim();
      const pct = Number(pctMatch[1].replace(',', '.'));
      if (!partnerName || !Number.isFinite(pct)) {
        out.coverageComplete = false;
        console.warn(
          `[livelo] skipping malformed offer: title=${JSON.stringify(title)} link=${JSON.stringify(link)}`,
        );
        continue;
      }

      const until = text.match(UNTIL_DDMM);
      let endDateRaw = end.date || brazilianDate(until?.[3]);
      let endTime = end.date ? end.time : clock(until?.[1], until?.[2]);
      let startDateRaw = start.date, startTime = start.time;
      const key = [partnerName, pct, link, startDateRaw, endDateRaw, startTime, endTime].join('|');
      if (seen.has(key)) continue;
      seen.add(key);

      // Only an official page for this exact transfer can supply terms.
      let campaignUrl;
      if (slug) {
        try {
          const url = new URL(link, source.url);
          if (url.origin !== new URL(source.url).origin || url.username || url.password) throw new Error('unexpected campaign origin');
          campaignUrl = url.href;
          if (!endDateRaw && loadPage) {
            const dates = campaignDates(await loadPage(campaignUrl), pct);
            if (dates) ({ endDateRaw, startDateRaw, startTime, endTime } = dates);
          }
        } catch (e) {
          console.warn(`[livelo] campaign details unavailable for ${partnerName}: ${e.message}`);
        }
      }
      if (!endDateRaw) {
        console.warn(`[livelo] no end date published for ${partnerName} +${pct}% — emitting undated`);
      }

      out.push({ bankName: 'Livelo', partnerName, pct, endDateRaw, ...(startDateRaw ? { startDateRaw } : {}), sourceUrl: source.url,
        sourceId: source.id, bonusKind: /at[ée]\s+\d+(?:[.,]\d+)?\s*%/i.test(text) ? 'up_to' : 'fixed',
        conditionsText: text.trim().slice(0, 600), ...(campaignUrl ? { campaignUrl } : {}),
        ...(startTime ? { startTime } : {}), ...(endTime ? { endTime } : {}),
      });
    }

    return out;
  },
};
