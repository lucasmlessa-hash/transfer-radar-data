#!/usr/bin/env node
// Each estimate keeps its previous value and review date until its publisher
// supplies a verified replacement in the expected currency and unit.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VALUATION_SOURCES, parsePointValuations } from '../src/sources/point-valuations.mjs';
import { ADDITIONAL_VALUATION_SOURCES, parseAdditionalPointValuations } from '../src/sources/additional-point-valuations.mjs';
import { BR_REDEMPTION_SOURCE } from '../src/sources/br-redemption-point-valuations.mjs';
import { POINTS_FROG_AIRLINES } from '../src/sources/points-frog-airlines.mjs';
import { ACCOR_VALUATION_SOURCE } from '../src/sources/accor-point-valuation.mjs';
import { SMILES_VALUATION_SOURCE } from '../src/sources/smiles-point-valuation.mjs';
import { applyPointValuations } from '../src/valuation-mean.mjs';
import { validatePartners } from './validate-feed.mjs';

const DEFAULT_PARTNERS = fileURLToPath(new URL('../sample/partners.json', import.meta.url));
const MAX_DIAGNOSTIC_BYTES = 2 * 1024 * 1024;
const SOURCES = [
  ...VALUATION_SOURCES,
  ...ADDITIONAL_VALUATION_SOURCES.map(source => ({ ...source, parse: parseAdditionalPointValuations })),
  SMILES_VALUATION_SOURCE, BR_REDEMPTION_SOURCE, ACCOR_VALUATION_SOURCE, POINTS_FROG_AIRLINES,
];

function captureHtml(diagnosticsDir, sourceId, attempt, html) {
  if (!diagnosticsDir || typeof html !== 'string') return undefined;
  try {
    mkdirSync(diagnosticsDir, { recursive: true });
    const body = Buffer.from(html, 'utf8'), captured = body.subarray(0, MAX_DIAGNOSTIC_BYTES);
    const file = `${sourceId}-attempt${attempt}.html`;
    writeFileSync(path.join(diagnosticsDir, file), captured);
    return { file, bytes: captured.length, truncated: body.length > captured.length };
  } catch (error) { return { error: error.message }; }
}

export async function refreshPointValuations({
  partnersPath = DEFAULT_PARTNERS, reportPath = null, dryRun = false, diagnosticsDir = null,
  fetchImpl = fetch, now = new Date(), log = console.log, sources = SOURCES,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const doc = JSON.parse(readFileSync(partnersPath, 'utf8'));
  validatePartners(doc);
  const before = JSON.stringify(doc);
  const checkedAt = now.toISOString(), asOf = checkedAt.slice(0, 10);
  const report = { ok: true, checkedAt, verified: 0, changed: false, written: false, sources: {}, changes: [], failures: [] };
  const collected = await Promise.all(sources.map(async source => {
    const attempts = [];
    let selected;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let html, parsed, error, diagnostics;
      try {
        if (source.collect) {
          parsed = await source.collect({ fetchImpl, now, previousMeta: doc.airlineValueMeta?.[source.codes[0]] });
        } else {
          const response = await fetchImpl(source.url, {
            headers: { 'User-Agent': 'TransferRadar/1.0 (public editorial valuation check)' },
            signal: AbortSignal.timeout(25000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          html = await response.text();
          parsed = (source.parse ?? parsePointValuations)(html, source.id, { now });
        }
      } catch (failure) { error = failure.message; diagnostics = failure.diagnostics; }
      const extractedCodes = Object.keys(parsed?.values ?? {}), missingCodes = parsed?.missingCodes ?? source.codes;
      const status = error ? 'failed' : missingCodes.length ? 'degraded' : 'ok';
      const evidence = parsed?.diagnostics ?? diagnostics;
      const attemptReport = { attempt, status, extractedCodes, missingCodes,
        ...(error ? { error } : {}), ...(evidence ? { diagnostics: evidence } : {}) };
      if (status !== 'ok') {
        // Capture each failed public response before retrying, even if a later
        // response succeeds. Raw HTML stays outside reports and partner data.
        const htmlCapture = captureHtml(diagnosticsDir, source.id, attempt, html);
        if (htmlCapture) attemptReport.htmlCapture = htmlCapture;
        log(`[valuations] ${source.id} attempt ${attempt}/3: ${extractedCodes.length}/${source.codes.length} extracted (${status})${error ? ': ' + error : ''}`);
        if (status === 'degraded' && evidence) log(`[valuations] ${source.id} diagnostics: ${JSON.stringify(evidence)}`);
      }
      attempts.push(attemptReport);
      // Pick exactly one response. A later network error does not erase the
      // last parsed partial, and partial responses are never merged together.
      if (parsed || !selected?.parsed) selected = { source, parsed, error, diagnostics, selectedAttempt: attempt };
      if (status === 'ok') break;
      if (attempt < 3) await sleepImpl(1000);
    }
    return { ...selected, attempts };
  }));
  const accepted = applyPointValuations(doc, collected, asOf, report);
  for (const { source, parsed, error, diagnostics, selectedAttempt, attempts } of collected) {
    const extractedCodes = Object.keys(parsed?.values ?? {});
    const verifiedCodes = extractedCodes.filter(code => accepted.get(source.id).has(code));
    const rejectedCodes = extractedCodes.filter(code => !accepted.get(source.id).has(code));
    const missingCodes = parsed?.missingCodes ?? source.codes;
    const status = error ? 'failed' : missingCodes.length || rejectedCodes.length ? 'degraded' : 'ok';
    const evidence = parsed?.diagnostics ?? diagnostics;
    report.sources[source.id] = { status, checkedAt, source: source.url, selectedAttempt, attempts,
      extractedCodes, verifiedCodes, rejectedCodes, missingCodes, ...(error ? { error } : {}),
      ...(parsed?.evidence ? { evidence: parsed.evidence } : {}),
      ...(status !== 'ok' && evidence ? { diagnostics: evidence } : {}) };
    if (status !== 'ok') {
      report.ok = false;
      report.failures.push({ source: source.id, error: error ?? (rejectedCodes.length
        ? 'Extracted valuations excluded by freshness or publisher checks' : 'Missing or unreadable valuation cells'),
        missingCodes, rejectedCodes });
    }
    log(`[valuations] ${source.id}: ${verifiedCodes.length}/${source.codes.length} verified (${status})`);
  }
  validatePartners(doc);
  report.changed = JSON.stringify(doc) !== before;
  if (!dryRun && report.changed) {
    writeFileSync(partnersPath, JSON.stringify(doc, null, 2) + '\n');
    report.written = true;
  }
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  return report;
}

function cliOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--partners' || arg === '--report' || arg === '--diagnostics-dir') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing path after ${arg}`);
      const key = { '--partners': 'partnersPath', '--report': 'reportPath', '--diagnostics-dir': 'diagnosticsDir' }[arg];
      options[key] = path.resolve(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await refreshPointValuations(cliOptions(process.argv.slice(2)));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error('[valuations] ' + error.message);
    process.exitCode = 1;
  }
}
