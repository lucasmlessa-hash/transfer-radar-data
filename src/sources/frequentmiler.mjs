import * as cheerio from 'cheerio';
import { recordHistory } from '../history.mjs';

// DOM verified live on 2026-07-24 against
// https://frequentmiler.com/current-point-transfer-bonuses/ (HTTP 200).
//
// The page renders bonus data via TablePress. Two tables matter:
//   - `#tablepress-33-no-5` — the CURRENT/upcoming bonus table (what we want),
//     preceded by an <h3>Current and Upcoming Transfer Bonuses</h3> heading.
//   - `#tablepress-33-no-6` — a ~460-row HISTORICAL archive. Must NOT be
//     parsed as current bonuses.
// TablePress ids are regenerated whenever the page is re-saved in the CMS,
// so we don't hardcode "no-5". Instead, findBonusTable() below walks a
// fallback chain from the most specific signal to the loosest.
function findBonusTable($) {
  // (a) The table immediately following the "Current and Upcoming" heading.
  const heading = $('h1,h2,h3,h4,h5,h6')
    .filter((_, el) => /current\s+and\s+upcoming/i.test($(el).text()))
    .first();
  if (heading.length) {
    const table = heading.nextAll('table').first();
    if (table.length) return table;
  }

  // (b) Else, the first TablePress table on the page (current bonuses are
  // listed before the historical archive in document order).
  const firstTablepress = $('table.tablepress').first();
  if (firstTablepress.length) return firstTablepress;

  // (c) Else, any table whose header row mentions the bonus-details column.
  const byHeader = $('table').filter(
    (_, el) => $(el).find('th, tr:first-child td').text().includes('Transfer Bonus Details'),
  );
  if (byHeader.length) return byHeader.first();

  return null;
}

// The archive table (`#tablepress-33-no-6` today) sits under an
// <h3>Expired Transfer Bonuses</h3> heading and carries ~463 rows in the same
// 4-column shape. Same reasoning as findBonusTable: ids get regenerated on
// re-save, so locate by heading first, then by structure — of the TablePress
// tables that are NOT the current-bonus table, the archive is by far the
// largest (463 rows vs 6). If neither signal fires we return null and simply
// publish no history: degraded, never wrong.
function findHistoryTable($, currentTable) {
  const currentEl = currentTable?.[0];

  const heading = $('h1,h2,h3,h4,h5,h6')
    .filter((_, el) => /expired|past\s+transfer|previous\s+transfer/i.test($(el).text()))
    .first();
  if (heading.length) {
    const table = heading.nextAll('table').first();
    // guard: if the heading somehow leads back to the current-bonus table,
    // fall through rather than ingest live bonuses as "history"
    if (table.length && table[0] !== currentEl) return table;
  }

  let best = null;
  let bestRows = 0;
  $('table.tablepress').each((_, el) => {
    if (el === currentEl) return;
    const rows = $(el).find('tr').length;
    if (rows > bestRows) {
      best = $(el);
      bestRows = rows;
    }
  });
  return best;
}

// Both tables hide a numeric sort-serial in the date cells, e.g.
// <p style='display:none'>46233</p>07/30/26 — without stripping it the text
// reads "4623307/30/26".
function cellText($, td) {
  const $c = $(td).clone();
  $c.find('p').remove();
  return $c.text().trim();
}

const DETAILS_RE = /(\d+)%\s*transfer bonus\s+from\s+(.+?)\s+to\s+(.+)/i;

// Capital One explicitly replaced the Dec 1 deadline for its Copa launch.
// Match only the superseded row (also when FM moves it to the archive).
// A different percentage, campaign, or later deadline needs fresh verification.
function applyVerifiedDeadline(entry, details) {
  if (details !== '30% transfer bonus from Capital One Miles to Copa Airlines ConnectMiles'
      || entry.bankName !== 'Capital One Miles'
      || !/^11\/0?2\/(?:20)?26$/.test(entry.startDateRaw)
      || !/^12\/0?1\/(?:20)?26$/.test(entry.endDateRaw)) return entry;

  const corrected = { ...entry, endDateRaw: '12/31/2026' };
  if (entry.sourceId) {
    corrected.sourceId = 'Capital One';
    corrected.campaignUrl = 'https://awardwallet.com/blog/wp-content/uploads/2026/11/Capital-One-Copa-updated-transfer-bonus-900x264.png';
    corrected.conditionsText = 'Capital One prorrogou o bônus de 30% de 01/12 para 31/12/2026, às 23h59 no horário de Nova York.';
  }
  return corrected;
}

// 2026-10-13: both tables gained a "Transfer To" column. Read the column
// headers so the original four-column archive and the five-column layout
// keep their dates and details aligned. Unknown layouts fail closed.
function columnsFor($, table) {
  const headers = table.find('tr').first().find('th,td')
    .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim().toLowerCase()).get();
  const columns = {
    bank: headers.indexOf('transfer from'),
    details: headers.indexOf('transfer bonus details'),
    start: headers.indexOf('start date'),
    end: headers.indexOf('end date'),
  };
  return Object.values(columns).every(index => index >= 0) ? columns : null;
}

// Parses the historical archive out of the SAME html the current-bonus parse
// already has — no second HTTP request. Silent by design: ~300 of the 463 rows
// are banks/partners this product doesn't track (Marriott, Hilton, JetBlue…)
// and warning on each would drown the log (and the current-table warning
// contract other tests assert on).
function parseHistoryFrom($) {
  const out = [];
  Object.defineProperty(out, 'archiveComplete', {value: true, writable: true});
  const current = findBonusTable($);
  const table = findHistoryTable($, current);
  if (!table) return out;
  let columns = columnsFor($, table);
  let inheritedWidth;
  // FM also renders the same TablePress dataset twice with headers enabled
  // only on the current listing. An unrelated table cannot supply a schema.
  if (!columns && current && !table.find('thead, th').length) {
    const dataset = current.attr('class')?.split(/\s+/).find(name => /^tablepress-id-\d+$/.test(name));
    if (dataset && table.hasClass(dataset)) {
      columns = columnsFor($, current);
      inheritedWidth = current.find('tr').first().children('th,td').length;
    }
  }
  if (!columns) return out;
  const requiredCells = Math.max(...Object.values(columns)) + 1;

  table.find('tr').each((_, el) => {
    const cells = $(el).children('td');
    if (!cells.length || (cells.length === 1 && cells.is('[colspan]'))) return;
    // A broken data row can disappear while the remaining archive still
    // exceeds its volume floor. Keep this independent from the live table.
    if (cells.length < requiredCells || (inheritedWidth !== undefined && cells.length !== inheritedWidth)) {
      out.archiveComplete = false;
      return;
    }
    const details = cellText($, cells[columns.details]);
    // "[Targeted]" rows are offers mailed to selected cardholders, not public
    // windows — counting them would inflate the odds an ordinary user ever
    // sees a bonus on that route (27 of 462 archive rows on 2026-07-24).
    // They already fail alias resolution because of the suffix; excluding them
    // here makes that deliberate instead of accidental.
    if (/\[\s*targeted\s*\]/i.test(details)) return;
    const match = details.match(DETAILS_RE);
    if (!match) return; // non-percentage promos ("5,000 bonus points…")
    out.push(applyVerifiedDeadline({
      bankName: cellText($, cells[columns.bank]),
      partnerName: match[3].trim(),
      pct: Number(match[1]),
      startDateRaw: cellText($, cells[columns.start]),
      endDateRaw: cellText($, cells[columns.end]),
    }, details));
  });

  return out;
}

// Exported for tests and for a future publish.mjs that collects history
// explicitly instead of via the history.mjs store (see the ponytail note
// there). Same html in, raw windows out.
export function parseHistory(html) {
  return parseHistoryFrom(cheerio.load(html));
}

export const source = {
  id: 'frequentmiler',
  url: 'https://frequentmiler.com/current-point-transfer-bonuses/',
  async parse(html) {
    const $ = cheerio.load(html);
    const out = [];
    Object.defineProperty(out, 'coverageComplete', {value: true, writable: true});
    const table = findBonusTable($);

    // Hand the archive off before parsing current bonuses: the loop below
    // mutates date cells (find('p').remove()) on this same document.
    const history = parseHistoryFrom($);
    Object.defineProperty(out, 'archiveComplete', {value: history.archiveComplete});
    recordHistory(source.id, history);

    if (!table) {
      console.warn('[frequentmiler] could not locate the current/upcoming bonus table');
      return out;
    }
    const columns = columnsFor($, table);
    if (!columns) {
      console.warn('[frequentmiler] unrecognized current/upcoming bonus table headers');
      return out;
    }
    const requiredCells = Math.max(...Object.values(columns)) + 1;

    table.find('tr').each((_, el) => {
      const $row = $(el);
      const cells = $row.find('td');
      // Header rows (th only) and anything short of the expected columns
      // are skipped here.
      if (cells.length < requiredCells) {
        if (cells.length) out.coverageComplete = false;
        console.warn(`[frequentmiler] skipping row with ${cells.length} cell(s), expected ${requiredCells}`);
        return;
      }

      const bankName = cellText($, cells[columns.bank]);
      const detailsText = cellText($, cells[columns.details]);
      const match = detailsText.match(DETAILS_RE);

      if (!bankName || !match) {
        out.coverageComplete = false;
        console.warn(
          `[frequentmiler] skipping malformed row: bank=${JSON.stringify(bankName)} details=${JSON.stringify(detailsText)}`,
        );
        return;
      }

      // The end-date cell holds a hidden sort-serial <p> before the display
      // date, e.g. <p style='display:none'>46233</p>07/30/26 — strip it or
      // the text comes out as "4623307/30/26".
      const $endCell = $(cells[columns.end]);
      $endCell.find('p').remove();
      const endDateRaw = $endCell.text().trim();

      if (!endDateRaw) {
        out.coverageComplete = false;
        console.warn(`[frequentmiler] skipping row with no end date: bank=${JSON.stringify(bankName)}`);
        return;
      }

      // The table is titled "Current AND UPCOMING", and this parser used to
      // read only the end date — so a bonus announced days ahead was published
      // as live the moment it appeared. That is the one error class this
      // product must never make: on 2026-08-30 it showed "Bilt -> Virgin +100%,
      // ACTIVE NOW, ENDS IN 3D" for a window that existed only on Sep 1.
      // Transferring on the strength of that gets zero bonus, and transfers are
      // irreversible. Bilt makes it acute: 24 of its 26 archived windows last
      // exactly ONE day and start on the 1st of the month.
      const $startCell = $(cells[columns.start]);
      $startCell.find('p').remove();
      const startDateRaw = $startCell.text().trim();

      out.push(applyVerifiedDeadline({
        bankName,
        partnerName: match[3].trim(),
        pct: Number(match[1]),
        startDateRaw,
        endDateRaw,
        sourceUrl: source.url,
        sourceId: source.id,
        bonusKind: /up\s+to\s+\d+(?:\.\d+)?\s*%/i.test(detailsText) ? 'up_to' : 'fixed',
        conditionsText: detailsText.slice(0, 600),
        ...($(cells[columns.details]).find('a[href]').first().attr('href') ? {
          campaignUrl: new URL($(cells[columns.details]).find('a[href]').first().attr('href'), source.url).href,
        } : {}),
      }, detailsText));
    });

    return out;
  },
};
