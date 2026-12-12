#!/usr/bin/env node
// Parse -> normalize -> validate -> publish, with a fail-safe: invalid or
// mostly-failed source data never overwrites out/feed.json.

import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { source as frequentmiler } from './sources/frequentmiler.mjs';
import { source as awardwallet } from './sources/awardwallet.mjs';
import { source as livelo } from './sources/livelo.mjs';
import { source as esfera } from './sources/esfera.mjs';
import { excludedCampaign, windowExpired } from './campaign-terms.mjs';
import { resolvePartner } from './aliases.mjs';
import { invalidCampaignDates, normalize, parseEndDate } from './normalize.mjs';
import { recordHistory, rawHistory } from './history.mjs';
import {fitRecurrenceForecast,prepareCampaigns,predictRecurrenceForecast,predictMonthlyRecurrenceForecast} from './recurrence-forecast.mjs';
import {fitPooledForecast,predictPooledForecast,derivePooledHistory} from './pooled-forecast.mjs';
import { loadLedger, updateLedger, toRawWindows, toRecurrenceWindows } from './observed.mjs';
import { DIRECTORY_SOURCES, directoryIncomplete, mergeDirectory } from './sources/partner-directory.mjs';
import { fetchPage, PUBLIC_CLIENT_USER_AGENT } from './fetch-page.mjs';
import { validatePartners } from '../scripts/validate-feed.mjs';
import { updateForecastRecords, summarizeForecastRecords, forecastHistoryReport, confirmForecastPublication, withCampaignProvenance } from './forecast-records.mjs';
import { loadForecastStore, saveForecastStore } from './forecast-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const SOURCES = [frequentmiler, awardwallet, livelo, esfera];

// Route-count cliff guard. A run that publishes less than half the previous
// feed is far more likely a parser quietly breaking (site redesign -> selectors
// match nothing -> warn-and-skip -> short feed) than the market really losing
// half its bonuses overnight, so abort instead of shipping the shrunken feed.
// Below MIN_PREV_ROUTES the feed is small enough that ordinary churn (one bonus
// ending) reads as a >50% drop, so the guard stays off there.
const CLIFF_MAX_DROP = 0.5;
const CLIFF_MIN_PREV_ROUTES = 4;

// The FM archive is the training population. Live listings and the observations
// ledger alone can still converge numerically, with almost no exposure. Check
// resolved campaigns *before* adding either of those sets or carrying routes.
// The live floor follows test/archive-coverage.test.mjs. Small offline fixtures
// may model as few as two campaigns, but the drop guard applies to both.
const MIN_ARCHIVE_WINDOWS = 220;
function archiveHealth(archive, now, source, previous, fixtures, archiveComplete) {
  const entries = prepareCampaigns(archive, now).length;
  const minimum = Math.max(fixtures ? 2 : MIN_ARCHIVE_WINDOWS,
    Math.ceil((previous?.entries ?? 0) * (1 - CLIFF_MAX_DROP)));
  const status = source.status === 'failed' || !entries ? 'failed'
    : source.status !== 'ok' || !archiveComplete || entries < minimum ? 'degraded' : 'ok';
  const checkedAt = now.toISOString();
  const lastSuccessAt = status === 'ok' ? checkedAt : previous?.lastSuccessAt;
  return { status, checkedAt, entries, ...(lastSuccessAt ? {lastSuccessAt} : {}),
    ...(status === 'ok' ? {} : { error: source.status !== 'ok'
      ? 'Forecasts paused: Frequent Miler collection incomplete'
      : !archiveComplete ? 'Forecasts paused: Frequent Miler archive rows incomplete'
      : `Forecasts paused: only ${entries} archived campaigns (minimum ${minimum})` }) };
}

// These fields describe the last original model run. Never copy an offer,
// evidence timestamp or new announcement over the current observation.
function retainForecast(route, previous) {
  if (!previous) return;
  for (const key of ['mp','p2','typical','hist','wait','forecast','nextCampaignForecast','monthlyCampaignForecast']) {
    if (previous[key] !== undefined) route[key] = previous[key];
  }
}

function pauseForecasts(archive, previous, reason) {
  archive.status = 'failed';
  archive.error = 'Forecasts paused: ' + reason;
  delete archive.lastSuccessAt;
  if (previous?.lastSuccessAt) archive.lastSuccessAt = previous.lastSuccessAt;
}

async function fetchHtml(src, fixtures, fixturesDir) {
  if (fixtures) {
    return readFileSync(path.join(fixturesDir, `${src.id}.html`), 'utf8');
  }
  // When a source can distinguish a complete empty listing from a shell,
  // let the existing bounded request policy retry the shell as well.
  return fetchPage(src.url, { ok: src.hasListing });
}

// Runs the plan-001 validator (scripts/validate-feed.mjs) in-process on the
// in-memory candidate, via a scratch file, *before* anything touches
// out/feed.json. Using the real validator script (as a subprocess, since it
// calls process.exit at module scope and isn't safe to import directly)
// keeps this pipeline in lockstep with plan 001's schema without duplicating
// its validation logic here.
function validateCandidate(candidate, outDir) {
  const tmpFile = path.join(outDir, '.candidate.json');
  writeFileSync(tmpFile, JSON.stringify(candidate, null, 2));
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-feed.mjs'), tmpFile], { stdio: 'pipe' });
    return { valid: true };
  } catch (e) {
    const output = `${e.stdout ?? ''}${e.stderr ?? ''}`.toString().trim();
    return { valid: false, message: output || e.message };
  } finally {
    rmSync(tmpFile, { force: true });
  }
}

// Previous published feed, or null when there isn't a readable one (bootstrap
// run, or a corrupt file). Both the partial-failure merge and the cliff guard
// read it.
function readPreviousFeed(outDir) {
  try {
    return JSON.parse(readFileSync(path.join(outDir, 'feed.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Runs the full pipeline and returns a summary instead of calling
 * process.exit, so both the CLI wrapper below and tests can drive it.
 *
 * @param {{fixtures?:boolean, fixturesDir?:string, outDir?:string, now?:Date, injectBadRoute?:boolean}} opts
 *   injectBadRoute is a test-only hook (see test/publish.test.mjs) that
 *   forces a schema-invalid candidate to exercise the abort path without
 *   needing a real source failure. fixturesDir lets tests point the parsers at
 *   degraded HTML (see test/robustness.test.mjs).
 */
export async function runPipeline({
  fixtures = false,
  fixturesDir = path.join(ROOT, 'fixtures'),
  outDir = path.join(ROOT, 'out'),
  now = new Date(),
  injectBadRoute = false,
  // The self-archived history ledger (see observed.mjs). Default null — inert —
  // so tests importing runPipeline can never touch the real committed ledger;
  // the CLI entrypoint below is what passes the production path.
  ledgerPath = null,
  forecastLedgerPath = null,
  // Explicit proof from the public URL. A previous local out/feed.json alone
  // is not proof that a deployment succeeded.
  publicationProof = null,
} = {}) {
  mkdirSync(outDir, { recursive: true });

  const previous = readPreviousFeed(outDir);
  const raw = [];
  const failedSources = [];
  const entryCounts = {};
  const sourceHealth = {};
  let archiveComplete = false;
  // A fetch can throw before the parser replaces its in-process history.
  recordHistory(frequentmiler.id, []);
  recordHistory('observed', []);

  for (const src of SOURCES) {
    entryCounts[src.id] = 0;
    const health = sourceHealth[src.id] = {
      status: 'failed', checkedAt: now.toISOString(), entries: 0,
      ...(previous?.health?.sources?.[src.id]?.lastSuccessAt
        ? { lastSuccessAt: previous.health.sources[src.id].lastSuccessAt } : {}),
    };
    try {
      const html = await fetchHtml(src, fixtures, fixturesDir);
      const entries = (await src.parse(html, {
        now,
        loadPage: async (url) => {
          if (fixtures) {
            const sku = new URL(url).pathname.split('/').pop();
            return readFileSync(path.join(fixturesDir, `livelo-${sku}.html`), 'utf8');
          }
          return fetchPage(url);
        },
      })) ?? [];
      if (src === frequentmiler) archiveComplete = entries.archiveComplete !== false;
      entryCounts[src.id] = entries.length;
      health.entries = entries.length;
      const undated = entries.filter(entry => !parseEndDate(entry.endDateRaw, now));
      health.undated = undated.length;
      if (undated.length) {
        console.warn(`::warning::[${src.id}] ${undated.length}/${entries.length} undated bonus(es) cannot be shown as active: ${undated.map(e => `${e.partnerName} +${e.pct}%`).join(', ')}`);
      }
      // A parse that yields nothing is a broken parser, not an empty listing:
      // none of these four sources is ever legitimately at zero bonuses. The
      // parsers warn-and-skip rather than throw, so this is the only place a
      // page redesign shows up. Same bucket as a thrown error.
      if (entries.length === 0 && !src.isValidEmpty?.(html)) {
        console.warn(`[publish] source "${src.id}" returned 0 entries — treating as failed`);
        health.error = 'No recognizable offers or confirmed empty listing';
        failedSources.push(src.id);
        continue;
      }
      const incomplete = entries.coverageComplete === false || entries.some(entry => invalidCampaignDates(entry, now));
      health.status = undated.length || incomplete ? 'degraded' : 'ok';
      if (incomplete) health.error = 'One or more offer rows could not be parsed completely';
      if (health.status === 'ok') health.lastSuccessAt = now.toISOString();
      raw.push(...entries);
    } catch (e) {
      console.warn(`[publish] source "${src.id}" failed: ${e.message}`);
      health.error = e.message;
      failedSources.push(src.id);
    }
  }
  const sourcesOk = SOURCES.length - failedSources.length; // compatibility: includes partial reads
  const sourcesHealthy = SOURCES.filter(src => sourceHealth[src.id].status === 'ok').length;

  if (failedSources.length / SOURCES.length > 0.5) {
    const reason = `${failedSources.length}/${SOURCES.length} sources failed (>50%): ${failedSources.join(', ')}`;
    console.error(`PUBLISH ABORTED: ${reason}`);
    return { ok: false, reason };
  }

  const ledger = ledgerPath ? loadLedger(ledgerPath) : { ok: false, windows: [] };
  const archivedRaw = rawHistory();
  const previousArchive = previous?.health?.sources?.['forecast-archive'];
  const archive = archiveHealth(archivedRaw, now, sourceHealth.frequentmiler, previousArchive, fixtures, archiveComplete);
  const priorForecasts = previous?.routes?.some(r => r.forecast || r.monthlyCampaignForecast || r.nextCampaignForecast);
  // Missing is a valid bootstrap only before the first issuance. Never start
  // a replacement evaluation population over a previously published series.
  const prospective = forecastLedgerPath ? loadForecastStore(forecastLedgerPath) : null;
  if (priorForecasts && prospective?.ok && !prospective.state.records.length) prospective.ok = false;
  if (prospective && !prospective.ok) pauseForecasts(archive, previousArchive, 'forecast ledger missing or unreadable');
  else if (ledgerPath && !ledger.ok) pauseForecasts(archive, previousArchive, 'observation ledger unreadable');
  let model, legacyModel, history = new Map();
  if (archive.status === 'ok') {
    // Never turn first discovery into a verified campaign start. Legacy
    // calendar-overlap models keep their own historical interpretation.
    const mdy = iso => { const [year,month,day]=iso.split('-');return `${Number(month)}/${Number(day)}/${year}`; };
    const currentStarts = normalize(raw,now,new Map()).routes
      .filter(r=>r.active?.startDate && r.offerEvidence?.status==='observed')
      .map(r=>({bankName:r.bank,partnerName:r.airline,pct:r.active.pct,
        startDateRaw:mdy(r.active.startDate),endDateRaw:mdy(r.active.endDate),knownAt:now.toISOString()}));
    const recurrenceRaw = [...archivedRaw,...(ledger.ok?toRecurrenceWindows(ledger.windows,archivedRaw):[]),...currentStarts];
    model = fitRecurrenceForecast(recurrenceRaw,now);
    if (!model.diagnostics.converged || !model.coefficients) {
      pauseForecasts(archive, previousArchive, 'recurrence fit unavailable');
    } else {
      const historical = [...archivedRaw,...(ledger.ok?toRawWindows(ledger.windows, archivedRaw):[])];
      legacyModel = fitPooledForecast(historical,now);
      history = derivePooledHistory(historical,now,legacyModel);
    }
  }
  // A live-only diagnostic run may have no archive and no forecast consumer.
  // Every scheduled build passes forecastLedgerPath, including on bootstrap.
  if (forecastLedgerPath || archivedRaw.length || previousArchive || priorForecasts)
    sourceHealth['forecast-archive'] = archive;
  const frozen = archive.status !== 'ok';
  const previousById = new Map((previous?.routes ?? []).map(r => [r.id,r]));
  const { routes: candidateRoutes, unmapped } = normalize(raw, now,history);
  for (const route of candidateRoutes) {
    if (frozen) {
      retainForecast(route, previousById.get(route.id));
      continue;
    }
    if (route.forecast?.modelVersion !== 'pooled-recurrence-v2') {
      const forecast = predictPooledForecast(legacyModel,route);
      if (forecast) { route.forecast=forecast; route.wait=forecast.horizons.map(h=>h.probability); }
    }
    const nextCampaignForecast = predictRecurrenceForecast(model,route);
    if (nextCampaignForecast) {route.nextCampaignForecast=nextCampaignForecast;route.monthlyCampaignForecast=predictMonthlyRecurrenceForecast(model,route);}
  }

  // Read BEFORE the ledger update, not just for the merge below: at this point
  // out/feed.json is still what users were actually served (CI seeds it from
  // the live deployment), which makes it the only honest source for the
  // prospective `pred` stamp — what the engine said BEFORE the window opened.

  // Fold THIS run's live sightings into the ledger — before the stale-route
  // merge below, which would otherwise advance lastSeen on bonuses nobody
  // actually saw this run. Day-granular, so the file only changes ~once a day.
  const updatedLedger = ledgerPath && ledger.ok
    ? updateLedger(ledger.windows, candidateRoutes.filter((r) => r.active), now.toISOString().slice(0, 10), previous, now)
    : null;
  // Save the actual sightings before the fallback merge adds older routes.
  const observedRoutes = [...candidateRoutes];

  // ponytail: a route in the contract carries no source tag, so a failed
  // source's prior contribution can't be pulled out individually. The
  // previous full feed already IS the union of every source's last good
  // output, so "merge from previous" is applied feed-wide: previous routes
  // fill in any id this run's candidate didn't produce (staleness beats
  // absence). Upgrade path: tag routes with their source id if per-source
  // fallback ever matters more precisely than this.
  let mergedFromPrevious = 0;
  if ((failedSources.length > 0 || frozen) && previous) {
    const candidateIds = new Set(candidateRoutes.map((r) => r.id));
    for (const r of previous.routes ?? []) {
      if (!candidateIds.has(r.id)) {
        if (excludedCampaign(r.id, r.active?.endDate, r.active?.pct)) continue;
        const carried = { ...r };
        if (!failedSources.length) {
          // Archive-only failure must not resurrect offers absent from a
          // successful live collection. Carry the original prediction alone.
          if (!r.forecast && !r.monthlyCampaignForecast && !r.nextCampaignForecast) continue;
          delete carried.active;
          delete carried.upcoming;
          delete carried.offerEvidence;
        } else if (r.offerEvidence) carried.offerEvidence = { ...r.offerEvidence, status: 'carried' };
        if (windowExpired(carried.active, now)) {
          if (!carried.ended || carried.active.endDate > carried.ended.endedAt) {
            carried.ended = { pct: carried.active.pct, endedAt: carried.active.endDate };
          }
          delete carried.active;
        }
        if (carried.ended && now.getTime() - Date.parse(carried.ended.endedAt) > 30 * 86400000) delete carried.ended;
        if (windowExpired(carried.upcoming, now)) delete carried.upcoming;
        candidateRoutes.push(carried);
        mergedFromPrevious += 1;
      }
    }
  }

  // Cliff guard, after the merge: what's checked is what would actually be
  // published. No previous feed (bootstrap) = nothing to compare, publish.
  const prevRoutes = previous?.routes?.length ?? 0;
  if (prevRoutes >= CLIFF_MIN_PREV_ROUTES && candidateRoutes.length < prevRoutes * CLIFF_MAX_DROP) {
    const reason = `route count fell from ${prevRoutes} to ${candidateRoutes.length}`;
    console.error(`PUBLISH ABORTED: ${reason}`);
    return { ok: false, reason };
  }

  if (injectBadRoute) {
    candidateRoutes.push({ id: 'broken-test-route', bank: 'AMEX', airline: 'Test', code: 'AF' });
  }

  const candidate = {
    version: 1,
    generatedAt: now.toISOString(),
    routes: candidateRoutes,
    health: {
      status: Object.values(sourceHealth).some(s => s.status !== 'ok') ? 'degraded' : 'ok',
      sources: sourceHealth,
      carriedForwardRoutes: mergedFromPrevious,
    },
  };
  candidate.routes = withCampaignProvenance(candidate, null).routes;

  const { valid, message } = validateCandidate(candidate, outDir);
  if (!valid) {
    const reason = `candidate failed schema validation: ${message}`;
    console.error(`PUBLISH ABORTED: ${reason}`);
    return { ok: false, reason };
  }

  // Partner directory refreshed from the official pages on every build —
  // partners join and leave (Esfera dropped AAdvantage; Livelo added United).
  // Failures here never abort the publish and never count toward the source
  // failure guard above: mergeDirectory keeps the curated lists for any bank
  // whose scrape failed, so the worst case is yesterday's directory.
  const partnersDoc = JSON.parse(readFileSync(path.join(ROOT, 'sample', 'partners.json'), 'utf8'));
  const scrapedDir = {};
  candidate.health.directories = {};
  for (const src of DIRECTORY_SOURCES) {
    try {
      const html = fixtures
        ? readFileSync(path.join(fixturesDir, src.fixture), 'utf8')
        : await fetchPage(src.url, {
          // Livelo rejects the legacy Chrome identity on hosted runners.
          headers: { 'User-Agent': src.id === 'livelo-directory' ? PUBLIC_CLIENT_USER_AGENT : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
          ok: body => {
            const parsed = src.parse(body);
            return src.banks.every(bank => !directoryIncomplete(partnersDoc.directory[bank], parsed?.[bank]));
          },
        });
      const parsed = src.parse(html);
      const missing = src.banks.filter(bank => directoryIncomplete(partnersDoc.directory[bank], parsed?.[bank]));
      if (missing.length === src.banks.length) throw new Error('Missing partner listing');
      Object.assign(scrapedDir, parsed);
      candidate.health.directories[src.id] = { status: missing.length ? 'degraded' : 'ok', checkedAt: now.toISOString(),
        ...(missing.length ? { error: `Missing banks: ${missing.join(', ')}` } : {}) };
      if (missing.length) candidate.health.status = 'degraded';
    } catch (e) {
      candidate.health.status = 'degraded';
      candidate.health.directories[src.id] = { status: 'failed', checkedAt: now.toISOString(), error: e.message };
      console.warn(`[publish] directory source "${src.id}" failed (${e.message}) — curated lists kept for ${src.banks.join(', ')}`);
    }
  }
  partnersDoc.directory = mergeDirectory(partnersDoc.directory, scrapedDir, partnersDoc.ratioTiers);
  partnersDoc.routeCodes = Object.fromEntries(Object.values(partnersDoc.directory)
    .flatMap(d => [...d.air,...d.hotel]).map(([name]) => [name, resolvePartner(name)]).filter(([,code]) => code));
  try { validatePartners(partnersDoc); } catch (error) {
    return { ok: false, reason: `Invalid partner directory: ${error.message}` };
  }
  if (forecastLedgerPath) {
    if (prospective.ok) {
      let confirmed = prospective.state;
      if (publicationProof && Number.isFinite(Date.parse(publicationProof.observedAt)) && Date.parse(publicationProof.observedAt) <= now.getTime()) {
        try { confirmed = confirmForecastPublication(confirmed,publicationProof.feed,publicationProof.observedAt); }
        catch (error) { console.warn(`[forecast-records] ignored invalid publication proof: ${error.message}`); }
      }
      const directRoutes = new Set();
      for (const [bank, directory] of Object.entries(partnersDoc.directory)) {
        for (const [name] of [...directory.air,...directory.hotel]) {
          const code = partnersDoc.routeCodes[name];
          if (code) directRoutes.add(`${bank}-${code}`.toLowerCase());
        }
      }
      const updated = updateForecastRecords(confirmed, candidate, observedRoutes, directRoutes);
      candidate.routes = withCampaignProvenance(candidate, updated).routes;
      const provenanceValidation = validateCandidate(candidate, outDir);
      if (!provenanceValidation.valid) return { ok: false, reason: `Invalid campaign provenance: ${provenanceValidation.message}` };
      saveForecastStore(forecastLedgerPath, updated, {expected:prospective.expected});
      const report = forecastHistoryReport(updated);
      const legacyRecords = report.records.filter(r=>r.horizonMode!=='rolling_months');
      const legacyReport = { ...report, records: legacyRecords,
        startedAt: legacyRecords.reduce((first, r) => !first || Date.parse(r.recordedAt) < Date.parse(first) ? r.recordedAt : first, null),
        metrics: report.metrics.filter(m=>m.horizonMode!=='rolling_months') };
      writeFileSync(path.join(outDir, 'forecast-evaluation.json'), JSON.stringify({...summarizeForecastRecords(updated),training:archive}, null, 2) + '\n');
      writeFileSync(path.join(outDir, 'forecast-history.json'), JSON.stringify(legacyReport) + '\n');
      writeFileSync(path.join(outDir,'forecast-history-monthly.json'),JSON.stringify(report)+'\n');
    } else {
      writeFileSync(path.join(outDir, 'forecast-evaluation.json'), JSON.stringify({version:1,status:'unavailable',asOf:candidate.generatedAt,reason:'Forecast ledger missing or unreadable; existing records preserved.'},null,2)+'\n');
      writeFileSync(path.join(outDir, 'forecast-history.json'), JSON.stringify({version:1,status:'unavailable',asOf:candidate.generatedAt,records:[],metrics:[]},null,2)+'\n');
      writeFileSync(path.join(outDir,'forecast-history-monthly.json'),JSON.stringify({version:1,status:'unavailable',asOf:candidate.generatedAt,records:[],metrics:[]})+'\n');
    }
  }
  writeFileSync(path.join(outDir, 'partners.json'), JSON.stringify(partnersDoc, null, 2));
  writeFileSync(path.join(outDir, 'feed.json'), JSON.stringify(candidate, null, 2));
  if (updatedLedger && JSON.stringify(updatedLedger) !== JSON.stringify(ledger.windows)) {
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, JSON.stringify({ version: 1, windows: updatedLedger }, null, 2) + '\n');
    console.log(`[observed] ledger updated: ${updatedLedger.length} window(s)`);
  }

  const activeCount = candidateRoutes.filter((r) => r.active).length;
  const unmappedNames = unmapped.map(u => u.originRegion
    ? `${u.bankName} (${u.originRegion}) → ${u.partnerName}` : u.partnerName || u.bankName);
  // per-source counts so a source quietly sliding toward zero is visible in the
  // Actions log before it hits zero and trips the guard above
  const perSource = SOURCES.map((s) => `${s.id}:${entryCounts[s.id]}`).join(' ');
  console.log(
    `PUBLISH OK: ${candidateRoutes.length} routes (${activeCount} active), sources healthy ${sourcesHealthy}/${SOURCES.length}, partial ${sourcesOk - sourcesHealthy}, failed ${failedSources.length} (${perSource}), unmapped: [${unmappedNames.join(', ')}]`,
  );
  if (mergedFromPrevious > 0) {
    const causes = frozen ? [...failedSources, 'forecast-archive'] : failedSources;
    console.log(`[publish] merged ${mergedFromPrevious} stale route(s) from previous feed for failed source(s): ${causes.join(', ')}`);
  }

  return { ok: true, routes: candidate.routes, unmapped, sourcesOk, sourcesHealthy, sourcesTotal: SOURCES.length, failedSources, entryCounts, health: candidate.health };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const fixtures = process.argv.includes('--fixtures');
  // Real builds (CI cron and operator runs) maintain the ledger; fixture runs
  // must not pollute it with fixture sightings.
  const ledgerPath = fixtures ? null : path.join(ROOT, 'data', 'observed-windows.json');
  const forecastLedgerPath = fixtures ? null : path.join(ROOT, 'data', 'forecast-records.json');
  let publicationProof = null;
  if (!fixtures) {
    const proofFile = path.join(ROOT,'out','previous-publication.json');
    try { publicationProof = JSON.parse(readFileSync(proofFile,'utf8')); } catch { /* No prior public observation. */ }
    rmSync(proofFile,{force:true});
  }
  runPipeline({ fixtures, ledgerPath, forecastLedgerPath, publicationProof }).then((result) => {
    process.exit(result.ok ? 0 : 2);
  });
}
