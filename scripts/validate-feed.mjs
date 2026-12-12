#!/usr/bin/env node
import {monthlyWindows} from '../src/forecast-windows.mjs';
// ponytail: hand-rolled checks for exactly the constraints in CONTRACT.md /
// schema/*.json, not a generic JSON-Schema engine — add ajv if the schema
// grows past what a few functions can enforce.
'use strict';

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = 'Usage: node validate-feed.mjs <file> [--schema feed|partners]';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function fail(msg) {
  const err = new Error(msg);
  err.isValidationError = true;
  throw err;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkKeys(obj, required, allowed, ctx) {
  for (const k of required) {
    if (!(k in obj)) fail(`${ctx}: missing required key "${k}"`);
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) fail(`${ctx}: unknown key "${k}"`);
  }
}

const CAMPAIGN_KEYS = ['campaignId', 'campaignStartDate', 'firstKnownAt'];
function validateOfficialTerms(window, ctx) {
  if (window.terms !== undefined) {
    const t = window.terms;
    if (!isPlainObject(t)) fail(ctx + ': invalid official terms');
    checkKeys(t, ['url'], ['url','startsAt','endsAt','bonusCap','levels','note'], ctx + '.terms');
    if (typeof t.url !== 'string' || !/^https:\/\/[^\s/@]+\//.test(t.url)) fail(ctx + ': invalid terms URL');
    for (const [key, day] of [['startsAt',window.startDate],['endsAt',window.endDate]]) {
      if (t[key] !== undefined && (typeof t[key] !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(t[key])
        || !Number.isFinite(Date.parse(t[key])) || t[key].slice(0,10) !== day)) fail(ctx + ': invalid official ' + key);
    }
    if (t.startsAt && t.endsAt && Date.parse(t.startsAt) > Date.parse(t.endsAt)) fail(ctx + ': invalid official times');
    if (t.bonusCap !== undefined && (!Number.isSafeInteger(t.bonusCap) || t.bonusCap <= 0)) fail(ctx + ': invalid bonus cap');
    if (t.levels !== undefined && (!Array.isArray(t.levels) || !t.levels.length || t.levels.some(l => !isPlainObject(l)
      || !Number.isFinite(l.pct) || l.pct <= 0 || typeof l.label !== 'string' || !l.label.trim())
      || Math.max(...t.levels.map(l=>l.pct)) !== window.pct)) fail(ctx + ': invalid bonus levels');
    if (t.note !== undefined && typeof t.note !== 'string') fail(ctx + ': invalid terms note');
  }
}
function validateCampaignProvenance(window, generatedAt, ctx) {
  if (!CAMPAIGN_KEYS.some(key => key in window)) return;
  const validDay = value => typeof value === 'string' && ISO_DATE.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!CAMPAIGN_KEYS.every(key => key in window) || typeof window.campaignId !== 'string' || !window.campaignId.trim()
    || !validDay(window.campaignStartDate) || !validDay(window.startDate) || window.campaignStartDate > window.startDate
    || typeof window.firstKnownAt !== 'string' || !ISO_DATETIME.test(window.firstKnownAt)
    || !Number.isFinite(Date.parse(window.firstKnownAt)) || Date.parse(window.firstKnownAt) > Date.parse(generatedAt)) {
    fail(`${ctx}: invalid campaign provenance`);
  }
}

function validateRoute(r, i) {
  const ctx = `routes[${i}]`;
  if (!isPlainObject(r)) fail(`${ctx}: must be an object`);
  const required = ['id', 'bank', 'airline', 'code', 'time', 'typical', 'mp', 'hist'];
  // p2 is allowed-not-required: the merge-from-previous fallback re-publishes
  // routes from feeds that predate it, and a required key would turn a source
  // outage into a publish abort. New builds always emit it (see normalize.mjs).
  const allowed = [...required, 'p2', 'wait', 'forecast', 'nextCampaignForecast', 'monthlyCampaignForecast', 'offerEvidence', 'active', 'upcoming', 'ended', 'next', 'summary'];
  checkKeys(r, required, allowed, ctx);

  if (r.forecast !== undefined) validateForecast(r.forecast, `${ctx}.forecast`);
  if(r.monthlyCampaignForecast!==undefined) {
    validateForecast(r.monthlyCampaignForecast,`${ctx}.monthlyCampaignForecast`);
    if(r.monthlyCampaignForecast.modelVersion!=='recurrence-hazard-v4'||r.monthlyCampaignForecast.horizonMode!=='rolling_months') fail(`${ctx}.monthlyCampaignForecast: invalid monthly model`);
  }
  if (r.nextCampaignForecast !== undefined) {
    validateForecast(r.nextCampaignForecast, `${ctx}.nextCampaignForecast`);
    if (r.nextCampaignForecast.modelVersion !== 'recurrence-hazard-v3' || r.nextCampaignForecast.target !== 'campaign_start') {
      fail(`${ctx}.nextCampaignForecast: must describe the v3 campaign-start model`);
    }
  }
  if (r.offerEvidence !== undefined) validateOfferEvidence(r.offerEvidence, `${ctx}.offerEvidence`);

  for (const k of ['id', 'bank', 'airline', 'code', 'time', 'typical']) {
    if (typeof r[k] !== 'string') fail(`${ctx}.${k}: must be a string`);
  }

  if (!Array.isArray(r.mp) || r.mp.length !== 12) fail(`${ctx}.mp: must be an array of length 12`);
  r.mp.forEach((v, j) => {
    if (typeof v !== 'number' || v < 0 || v > 1) fail(`${ctx}.mp[${j}]: must be a number in 0..1`);
  });

  if ('p2' in r) {
    if (!Array.isArray(r.p2) || r.p2.length !== 12) fail(`${ctx}.p2: must be an array of length 12`);
    r.p2.forEach((v, j) => {
      if (typeof v !== 'number' || v < 0 || v > 1) fail(`${ctx}.p2[${j}]: must be a number in 0..1`);
    });
  }

  if ('wait' in r) {
    if (!Array.isArray(r.wait) || r.wait.length !== 3) fail(`${ctx}.wait: must be an array of length 3`);
    r.wait.forEach((v, j) => {
      if (typeof v !== 'number' || v < 0 || v > 1) fail(`${ctx}.wait[${j}]: must be a number in 0..1`);
    });
    // A curve that goes down says "a bonus within 6 months is less likely than
    // within 3", which is impossible. Cheap to check, and it caught a real
    // defect during development.
    if (r.wait[0] > r.wait[1] + 1e-9 || r.wait[1] > r.wait[2] + 1e-9) {
      fail(`${ctx}.wait: cumulative curve must not decrease (${r.wait.join(' / ')})`);
    }
    if (r.forecast?.horizons?.length === 3 && r.wait.some((p, j) => Math.abs(p - r.forecast.horizons[j].probability) > 1e-9)) {
      fail(`${ctx}.wait: must match the primary forecast, not an additive model`);
    }
  }

  if (!Array.isArray(r.hist)) fail(`${ctx}.hist: must be an array`);
  r.hist.forEach((h, j) => {
    const hctx = `${ctx}.hist[${j}]`;
    if (!isPlainObject(h)) fail(`${hctx}: must be an object`);
    checkKeys(h, ['w', 'pct', 'len'], ['w', 'pct', 'len'], hctx);
    if (typeof h.w !== 'string') fail(`${hctx}.w: must be a string`);
    if (typeof h.pct !== 'number') fail(`${hctx}.pct: must be a number`);
    if (typeof h.len !== 'string') fail(`${hctx}.len: must be a string`);
  });

  if ('active' in r) {
    const actx = `${ctx}.active`;
    if (!isPlainObject(r.active)) fail(`${actx}: must be an object`);
    checkKeys(r.active, ['pct', 'endDate'], ['pct', 'startDate', 'endDate', 'terms', ...CAMPAIGN_KEYS], actx);
    if (typeof r.active.pct !== 'number') fail(`${actx}.pct: must be a number`);
    if (typeof r.active.endDate !== 'string' || !ISO_DATE.test(r.active.endDate)) {
      fail(`${actx}.endDate: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(r.active.endDate)}`);
    }
    if ('startDate' in r.active) {
      if (typeof r.active.startDate !== 'string' || !ISO_DATE.test(r.active.startDate)) {
        fail(`${actx}.startDate: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(r.active.startDate)}`);
      }
      if (r.active.endDate < r.active.startDate) fail(`${actx}: ends before it starts`);
    }
  }

  if ('upcoming' in r) {
    const uctx = `${ctx}.upcoming`;
    if (!isPlainObject(r.upcoming)) fail(`${uctx}: must be an object`);
    checkKeys(r.upcoming, ['pct', 'startDate', 'endDate'], ['pct', 'startDate', 'endDate', 'terms', ...CAMPAIGN_KEYS], uctx);
    if (typeof r.upcoming.pct !== 'number') fail(`${uctx}.pct: must be a number`);
    for (const k of ['startDate', 'endDate']) {
      if (typeof r.upcoming[k] !== 'string' || !ISO_DATE.test(r.upcoming[k])) {
        fail(`${uctx}.${k}: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(r.upcoming[k])}`);
      }
    }
    if (r.upcoming.endDate < r.upcoming.startDate) fail(`${uctx}: ends before it starts`);
    // Announced-but-not-live is mutually exclusive with live: the whole point
    // of the field is that these two must never be confused.
    if ('active' in r) fail(`${ctx}: carries both "active" and "upcoming"`);
  }

  if ('ended' in r) {
    const ectx = `${ctx}.ended`;
    if (!isPlainObject(r.ended)) fail(`${ectx}: must be an object`);
    checkKeys(r.ended, ['pct', 'endedAt'], ['pct', 'endedAt'], ectx);
    if (typeof r.ended.pct !== 'number') fail(`${ectx}.pct: must be a number`);
    if (typeof r.ended.endedAt !== 'string' || !ISO_DATE.test(r.ended.endedAt)) {
      fail(`${ectx}.endedAt: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(r.ended.endedAt)}`);
    }
    // CONTRACT.md: a route carries one or the other. Both would put the same
    // route in ACTIVE NOW and RECENTLY ENDED at once.
    if ('active' in r) fail(`${ctx}: carries both "active" and "ended"`);
  }

  if ('next' in r) {
    const nctx = `${ctx}.next`;
    if (!isPlainObject(r.next)) fail(`${nctx}: must be an object`);
    checkKeys(r.next, ['label', 'prob'], ['label', 'prob'], nctx);
    if (typeof r.next.label !== 'string') fail(`${nctx}.label: must be a string`);
    if (!Number.isInteger(r.next.prob) || r.next.prob < 0 || r.next.prob > 100) {
      fail(`${nctx}.prob: must be an integer in 0..100`);
    }
  }

  if ('summary' in r && typeof r.summary !== 'string') fail(`${ctx}.summary: must be a string`);
}

const validDate = value => typeof value === 'string' && ISO_DATE.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function validateForecast(f, ctx) {
  if (!isPlainObject(f)) fail(`${ctx}: must be an object`);
  checkKeys(f, ['modelVersion', 'issuedAt', 'evidence', 'horizons'], ['modelVersion', 'issuedAt', 'evidence', 'horizons', 'target', 'horizonMode', 'context'], ctx);
  if (typeof f.modelVersion !== 'string' || !f.modelVersion || !ISO_DATETIME.test(f.issuedAt) || !Number.isFinite(Date.parse(f.issuedAt))) fail(`${ctx}: invalid version or issue date`);
  const rolling = f.target === 'campaign_start', monthly=f.horizonMode==='rolling_months';
  if(f.modelVersion==='recurrence-hazard-v4'&&!monthly) fail(`${ctx}: invalid monthly target`);
  if(f.modelVersion==='recurrence-hazard-v3'&&f.horizonMode!=='rolling_days') fail(`${ctx}: invalid daily target`);
  if (rolling) {
    if (!['rolling_days','rolling_months'].includes(f.horizonMode) || (monthly && f.modelVersion!=='recurrence-hazard-v4')) fail(`${ctx}: invalid campaign-start horizon mode`);
    validateForecastContext(f.context, `${ctx}.context`);
  } else if (f.target !== undefined || f.horizonMode !== undefined || f.context !== undefined || ['recurrence-hazard-v3','recurrence-hazard-v4'].includes(f.modelVersion)) {
    fail(`${ctx}: invalid forecast target definition`);
  }
  const e = f.evidence;
  if (!isPlainObject(e)) fail(`${ctx}.evidence: must be an object`);
  checkKeys(e, ['windowCount', 'firstDate', 'lastDate', 'spanMonths', 'level'], ['windowCount', 'firstDate', 'lastDate', 'spanMonths', 'level'], `${ctx}.evidence`);
  if (![e.windowCount, e.spanMonths].every(n => Number.isInteger(n) && n >= 0)
    || !['limited', 'established_history'].includes(e.level)) fail(`${ctx}: invalid evidence`);
  if (e.windowCount ? (!validDate(e.firstDate) || !validDate(e.lastDate) || e.firstDate > e.lastDate)
    : (e.firstDate !== null || e.lastDate !== null || e.spanMonths !== 0)) fail(`${ctx}: invalid evidence date`);
  if (e.level === 'established_history' && (e.windowCount < 6 || e.spanMonths < 24)) fail(`${ctx}: insufficient evidence for level`);
  if (!Array.isArray(f.horizons) || !(rolling ? [3] : [0, 3]).includes(f.horizons.length)) fail(`${ctx}: invalid horizons`);
  f.horizons.forEach((h, i) => {
    if (!isPlainObject(h)) fail(`${ctx}: invalid horizon`);
    checkKeys(h, ['months', 'startDate', 'endDate', 'probability', ...(rolling ? ['days'] : [])],
      ['months', 'startDate', 'endDate', 'probability', ...(rolling ? ['days'] : [])], ctx);
    if (h.months !== (monthly?[1,2,3]:[1,3,6])[i] || !validDate(h.startDate) || !validDate(h.endDate) || h.startDate > h.endDate) fail(`${ctx}: invalid horizon date`);
    const issue = new Date(f.issuedAt);
    const day = Date.UTC(issue.getUTCFullYear(), issue.getUTCMonth(), issue.getUTCDate());
    if (rolling && h.days !== (monthly?monthlyWindows(f.issuedAt)[i].days:[30,90,180][i])) fail(`${ctx}: invalid horizon days`);
    const expectedStart = rolling ? new Date(day + 86400000).toISOString().slice(0, 10)
      : new Date(Date.UTC(issue.getUTCFullYear(), issue.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const expectedEnd = rolling ? new Date(day + h.days * 86400000).toISOString().slice(0, 10)
      : new Date(Date.UTC(issue.getUTCFullYear(), issue.getUTCMonth() + h.months + 1, 0)).toISOString().slice(0, 10);
    if (h.startDate !== expectedStart || h.endDate !== expectedEnd) fail(`${ctx}: horizon date does not match issue date`);
    if (!Number.isFinite(h.probability) || h.probability < 0 || h.probability > 1) fail(`${ctx}: invalid probability`);
    if (i && h.probability < f.horizons[i - 1].probability) fail(`${ctx}: cumulative probabilities must not decrease`);
  });
}

function validateForecastContext(c, ctx) {
  if (!isPlainObject(c)) fail(`${ctx}: must be an object`);
  const counts = ['campaignsThisYear', 'campaignsLast365Days', 'completeYears', 'nextCampaignOrdinal'];
  const intervals = ['daysSinceLastStart', 'daysSinceLastEnd'];
  const rates = ['annualMedian', 'medianIntervalDays'];
  const keys = [...counts, ...intervals, ...rates, 'recentIntervalsDays'];
  checkKeys(c, keys, keys, ctx);
  for (const key of counts) if (!Number.isInteger(c[key]) || c[key] < 0) fail(`${ctx}: invalid count`);
  if (c.nextCampaignOrdinal !== c.campaignsThisYear + 1) fail(`${ctx}: invalid next campaign ordinal`);
  for (const key of intervals) if (c[key] !== null && (!Number.isInteger(c[key]) || c[key] < 0)) fail(`${ctx}: invalid interval`);
  for (const key of rates) if (c[key] !== null && (!Number.isFinite(c[key]) || c[key] < 0)) fail(`${ctx}: invalid historical value`);
  if (!Array.isArray(c.recentIntervalsDays) || c.recentIntervalsDays.some(n => !Number.isFinite(n) || n < 0)) fail(`${ctx}: invalid recent intervals`);
}

function validateOfferEvidence(e, ctx) {
  if (!isPlainObject(e)) fail(`${ctx}: must be an object`);
  checkKeys(e, ['status', 'checkedAt', 'observations'], ['status', 'checkedAt', 'observations'], ctx);
  if (!['observed', 'conflict', 'carried'].includes(e.status) || !ISO_DATETIME.test(e.checkedAt) || !Number.isFinite(Date.parse(e.checkedAt))) fail(`${ctx}: invalid status or date`);
  if (!Array.isArray(e.observations) || !e.observations.length) fail(`${ctx}: missing observations`);
  for (const o of e.observations) {
    if (!isPlainObject(o)) fail(`${ctx}: invalid observation`);
    checkKeys(o, ['sourceId', 'url', 'pct', 'bonusKind'], ['sourceId', 'url', 'pct', 'bonusKind', 'startDate', 'endDate', 'conditionsText'], ctx);
    if (typeof o.sourceId !== 'string' || !o.sourceId || !Number.isFinite(o.pct) || o.pct < 0 || !['fixed', 'up_to', 'unknown'].includes(o.bonusKind)) fail(`${ctx}: invalid observation`);
    let url; try { url = new URL(o.url); } catch { fail(`${ctx}: invalid url`); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail(`${ctx}: invalid url`);
    for (const key of ['startDate', 'endDate']) if (o[key] !== undefined && !validDate(o[key])) fail(`${ctx}: invalid date`);
    if (o.startDate && o.endDate && o.startDate > o.endDate) fail(`${ctx}: reversed dates`);
    if (o.conditionsText !== undefined && (typeof o.conditionsText !== 'string' || o.conditionsText.length > 600)) fail(`${ctx}: invalid conditions`);
  }
}

export function validateFeed(doc) {
  if (!isPlainObject(doc)) fail('feed: must be an object');
  checkKeys(doc, ['version', 'generatedAt', 'routes'], ['version', 'generatedAt', 'routes', 'health'], 'feed');
  if (doc.version !== 1) fail(`feed.version: must be 1, got ${JSON.stringify(doc.version)}`);
  if (typeof doc.generatedAt !== 'string' || !ISO_DATETIME.test(doc.generatedAt) || !Number.isFinite(Date.parse(doc.generatedAt))) {
    fail(`feed.generatedAt: must be an ISO-8601 UTC date-time, got ${JSON.stringify(doc.generatedAt)}`);
  }
  if (!Array.isArray(doc.routes)) fail('feed.routes: must be an array');
  doc.routes.forEach(validateRoute);
  for (const [i, route] of doc.routes.entries()) for (const key of ['active', 'upcoming']) {
    if (route[key]) validateOfficialTerms(route[key], `routes[${i}].${key}`);
    if (route[key]) validateCampaignProvenance(route[key], doc.generatedAt, `routes[${i}].${key}`);
  }
  if ('health' in doc) {
    const h = doc.health;
    if (!isPlainObject(h)) fail('feed.health: must be an object');
    checkKeys(h, ['status', 'sources', 'carriedForwardRoutes'], ['status', 'sources', 'carriedForwardRoutes', 'directories'], 'feed.health');
    if (!['ok', 'degraded'].includes(h.status)) fail('feed.health.status: invalid status');
    if (!Number.isInteger(h.carriedForwardRoutes) || h.carriedForwardRoutes < 0) fail('feed.health.carriedForwardRoutes: invalid count');
    for (const group of ['sources', 'directories']) {
      if (!(group in h)) continue;
      if (!isPlainObject(h[group])) fail(`feed.health.${group}: must be an object`);
      for (const [id, s] of Object.entries(h[group])) {
        const ctx = `feed.health.${group}.${id}`;
        if (!isPlainObject(s)) fail(`${ctx}: must be an object`);
        checkKeys(s, ['status', 'checkedAt'], ['status', 'checkedAt', 'lastSuccessAt', 'entries', 'undated', 'error'], ctx);
        if (!['ok', 'degraded', 'failed'].includes(s.status)) fail(`${ctx}.status: invalid status`);
        for (const key of ['checkedAt', 'lastSuccessAt']) {
          if (key in s && (typeof s[key] !== 'string' || !ISO_DATETIME.test(s[key]) || !Number.isFinite(Date.parse(s[key])))) fail(`${ctx}.${key}: invalid time`);
        }
        for (const key of ['entries', 'undated']) {
          if (key in s && (!Number.isInteger(s[key]) || s[key] < 0)) fail(`${ctx}.${key}: invalid count`);
        }
        if ('error' in s && typeof s.error !== 'string') fail(`${ctx}.error: must be a string`);
      }
    }
  }
}

function validatePartnerTuple(t, ctx) {
  if (!Array.isArray(t) || t.length !== 2 || typeof t[0] !== 'string' || typeof t[1] !== 'string') {
    fail(`${ctx}: must be a [string, string] tuple`);
  }
}

const positiveDecimal = '(?:[1-9][0-9]*(?:\\.[0-9]+)?|0\\.0*[1-9][0-9]*)';
const tierRatio = new RegExp(`^${positiveDecimal}:${positiveDecimal}$`);

function validateTierOptions(options, ctx) {
  if (!Array.isArray(options) || options.length < 2) fail(`${ctx}: expected at least two card groups`);
  const groups = new Set();
  options.forEach((option, index) => {
    const item = `${ctx}[${index}]`;
    if (!isPlainObject(option)) fail(`${item}: must be an object`);
    checkKeys(option, ['ratio', 'cards'], ['ratio', 'cards'], item);
    if (typeof option.ratio !== 'string' || !tierRatio.test(option.ratio)) {
      fail(`${item}.ratio: expected a positive decimal ratio a:b`);
    }
    if (typeof option.cards !== 'string' || !option.cards.trim()) fail(`${item}.cards: expected a nonblank card group`);
    const label = option.cards.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
    if (groups.has(label)) fail(`${item}.cards: duplicate card group`);
    groups.add(label);
  });
}

function validateRatioTiers(doc) {
  if (!isPlainObject(doc.ratioTiers)) fail('partners.ratioTiers: must be an object');
  for (const [bank, destinations] of Object.entries(doc.ratioTiers)) {
    const ctx = `partners.ratioTiers.${bank}`;
    if (!Object.hasOwn(doc.banks, bank) || !Object.hasOwn(doc.directory, bank)) fail(`${ctx}: unknown directory bank`);
    if (!isPlainObject(destinations) || !Object.keys(destinations).length) fail(`${ctx}: expected a map of destinations`);
    const { air, hotel } = doc.directory[bank];
    const rows = [...air, ...hotel];
    for (const [name, options] of Object.entries(destinations)) {
      const route = `${ctx}.${name}`;
      const matches = rows.filter(([destination]) => destination === name);
      if (matches.length !== 1) fail(`${route}: expected one matching directory destination`);
      if (matches[0][1] !== '—') fail(`${route}: the directory ratio must be an em dash`);
      validateTierOptions(options, route);
    }
  }
}

export function validatePartners(doc) {
  if (!isPlainObject(doc)) fail('partners: must be an object');
  const required = ['version', 'banks', 'airlineDomains', 'bankDomains', 'airlineValues', 'directory'];
  // Curated extras, all optional: per-airline logo overrides, per-bank transfer
  // speeds, and provenance for each airlineValues number.
  // ratioProvenance: quando e de onde uma razão de transferência SEM scraper foi
  // conferida à mão. Razões mudam (desvalorização é rotina), e uma errada
  // corrompe o ¢/pt e a ordenação BEST VALUE sem barulho — por isso a data é
  // obrigatória por banco e um teste falha quando ela envelhece.
  const optional = ['routeCodes', 'airlineIconUrls', 'transferTimes', 'transferTimeMeta', 'airlineValueMeta', 'ratioProvenance', 'ratioTiers'];
  checkKeys(doc, required, [...required, ...optional], 'partners');
  if (doc.version !== 1) fail(`partners.version: must be 1, got ${JSON.stringify(doc.version)}`);

  if ('ratioProvenance' in doc) {
    if (!isPlainObject(doc.ratioProvenance)) fail('partners.ratioProvenance: must be an object');
    for (const [bank, m] of Object.entries(doc.ratioProvenance)) {
      const ctx = `partners.ratioProvenance.${bank}`;
      if (!isPlainObject(m)) fail(`${ctx}: must be an object`);
      checkKeys(m, ['asOf', 'source'], ['asOf', 'source', 'note'], ctx);
      if (typeof m.asOf !== 'string' || !ISO_DATE.test(m.asOf)) fail(`${ctx}.asOf: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(m.asOf)}`);
      if (typeof m.source !== 'string' || !/^https:\/\//.test(m.source)) fail(`${ctx}.source: must be an https URL`);
    }
  }

  if (!isPlainObject(doc.banks)) fail('partners.banks: must be an object');
  for (const [k, v] of Object.entries(doc.banks)) {
    const ctx = `partners.banks.${k}`;
    if (!isPlainObject(v)) fail(`${ctx}: must be an object`);
    checkKeys(v, ['name', 'short', 'bg', 'fg'], ['name', 'short', 'bg', 'fg'], ctx);
    for (const f of ['name', 'short', 'bg', 'fg']) {
      if (typeof v[f] !== 'string') fail(`${ctx}.${f}: must be a string`);
    }
  }

  for (const mapKey of ['airlineDomains', 'bankDomains']) {
    if (!isPlainObject(doc[mapKey])) fail(`partners.${mapKey}: must be an object`);
    for (const [k, v] of Object.entries(doc[mapKey])) {
      if (typeof v !== 'string') fail(`partners.${mapKey}.${k}: must be a string`);
    }
  }

  if (!isPlainObject(doc.airlineValues)) fail('partners.airlineValues: must be an object');
  for (const [k, v] of Object.entries(doc.airlineValues)) {
    if (typeof v !== 'number') fail(`partners.airlineValues.${k}: must be a number`);
  }

  // A code typo in any of these three maps degrades silently (a wrong
  // transferTimes key just means the route shows "—" forever), so each key is
  // checked against the map it is supposed to shadow.
  if ('airlineIconUrls' in doc) {
    if (!isPlainObject(doc.airlineIconUrls)) fail('partners.airlineIconUrls: must be an object');
    for (const [k, v] of Object.entries(doc.airlineIconUrls)) {
      const ctx = `partners.airlineIconUrls.${k}`;
      if (!(k in doc.airlineDomains)) fail(`${ctx}: unknown airline code`);
      if (typeof v !== 'string' || !v.startsWith('https://')) fail(`${ctx}: must be an https:// URL, got ${JSON.stringify(v)}`);
    }
  }

  if ('transferTimes' in doc) {
    if (!isPlainObject(doc.transferTimes)) fail('partners.transferTimes: must be an object');
    for (const [bank, byCode] of Object.entries(doc.transferTimes)) {
      const ctx = `partners.transferTimes.${bank}`;
      if (!isPlainObject(byCode)) fail(`${ctx}: must be an object`);
      if (!(bank in doc.banks)) fail(`${ctx}: unknown bank code`);
      for (const [code, v] of Object.entries(byCode)) {
        if (!(code in doc.airlineDomains)) fail(`${ctx}.${code}: unknown airline code`);
        if (typeof v !== 'string' || v === '') fail(`${ctx}.${code}: must be a non-empty string`);
      }
    }
  }

  if ('transferTimeMeta' in doc) {
    if (!isPlainObject(doc.transferTimeMeta)) fail('partners.transferTimeMeta: must be an object');
    for (const [bank, byCode] of Object.entries(doc.transferTimeMeta)) {
      const ctx = `partners.transferTimeMeta.${bank}`;
      if (!(bank in doc.banks)) fail(`${ctx}: unknown bank code`);
      if (!isPlainObject(byCode)) fail(`${ctx}: must be an object`);
      for (const [code, m] of Object.entries(byCode)) {
        const item = `${ctx}.${code}`;
        if (!isPlainObject(m)) fail(`${item}: must be an object`);
        checkKeys(m, ['source', 'asOf', 'estimate'], ['source', 'asOf', 'estimate'], item);
        if (!doc.transferTimes?.[bank]?.[code]) fail(`${item}: no matching transferTimes entry`);
        let source;
        try { source = new URL(m.source); } catch { fail(`${item}.source: must be an https URL`); }
        if (source.protocol !== 'https:' || !source.hostname || source.username || source.password) fail(`${item}.source: must be an https URL`);
        const date = Date.parse(m.asOf);
        if (typeof m.asOf !== 'string' || !ISO_DATE.test(m.asOf) || !Number.isFinite(date)
          || new Date(date).toISOString().slice(0, 10) !== m.asOf) fail(`${item}.asOf: must be a real ISO date`);
        if (typeof m.estimate !== 'boolean') fail(`${item}.estimate: must be a boolean`);
      }
    }
  }

  if ('airlineValueMeta' in doc) {
    if (!isPlainObject(doc.airlineValueMeta)) fail('partners.airlineValueMeta: must be an object');
    for (const [code, m] of Object.entries(doc.airlineValueMeta)) {
      const ctx = `partners.airlineValueMeta.${code}`;
      if (!isPlainObject(m)) fail(`${ctx}: must be an object`);
      checkKeys(m, ['currency', 'asOf', 'source'],
        ['currency', 'asOf', 'source', 'note', 'sourceValue', 'sourceCurrency', 'fxRate', 'estimate', 'method', 'sources', 'fxSource'], ctx);
      if (!(code in doc.airlineValues)) fail(`${ctx}: no matching airlineValues entry`);
      if (!['USD','BRL','EUR'].includes(m.currency)) fail(`${ctx}.currency: unrecognized currency`);
      if (typeof m.asOf !== 'string' || !ISO_DATE.test(m.asOf)) fail(`${ctx}.asOf: must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(m.asOf)}`);
      for (const f of ['source', 'note']) {
        if (f in m && (typeof m[f] !== 'string' || m[f] === '')) fail(`${ctx}.${f}: must be a non-empty string`);
      }
      // A non-USD valuation must carry enough to re-derive it when FX moves, rather than
      // silently drifting: the native figure, its currency, and the rate used on asOf.
      for (const f of ['sourceValue', 'fxRate']) {
        if (f in m && (typeof m[f] !== 'number' || !(m[f] > 0))) fail(`${ctx}.${f}: must be a positive number`);
      }
      if ('sourceCurrency' in m && !['USD','BRL','EUR'].includes(m.sourceCurrency)) {
        fail(`${ctx}.sourceCurrency: must be USD, BRL or EUR, got ${JSON.stringify(m.sourceCurrency)}`);
      }
      if ('estimate' in m && typeof m.estimate !== 'boolean') fail(`${ctx}.estimate: must be a boolean`);
      if ('method' in m || 'sources' in m || 'fxSource' in m || m.currency === 'EUR') {
        const realDate = day => typeof day === 'string' && ISO_DATE.test(day) && Number.isFinite(Date.parse(day))
          && new Date(day).toISOString().slice(0,10) === day;
        const https = url => typeof url === 'string' && URL.canParse(url) && new URL(url).protocol === 'https:';
        if (!realDate(m.asOf) || !https(m.source)) fail(`${ctx}: invalid dated citation`);
        if (m.method === 'official-fx') {
          if (code !== 'ACCOR' || m.currency !== 'EUR' || m.sourceCurrency !== 'EUR' || !m.fxRate || !m.sourceValue ||
              !https(m.fxSource) || m.sources || Math.abs(doc.airlineValues[code] - m.sourceValue * m.fxRate * 100) > 0.000001)
            fail(`${ctx}: invalid official EUR redemption or exchange rate`);
        } else if (m.method === 'editorial-mean') {
          if (code === 'ACCOR' || m.currency === 'EUR' || m.fxSource || !Array.isArray(m.sources) || !m.sources.length) fail(`${ctx}: invalid editorial mean`);
          const publishers = new Set();
          let sum = 0;
          for (const item of m.sources) {
            const keys = ['name','source','value','asOf','checkedOn','validUntil'];
            if (!isPlainObject(item)) fail(`${ctx}: invalid valuation source`);
            checkKeys(item, keys, keys, ctx);
            if (!https(item.source) || typeof item.name !== 'string' || !item.name.trim() || !Number.isFinite(item.value) || item.value <= 0 ||
                ![item.asOf,item.checkedOn,item.validUntil].every(realDate) || item.asOf > item.checkedOn || item.checkedOn > item.validUntil ||
                (m.currency !== 'BRL' && item.checkedOn > m.asOf)) fail(`${ctx}: invalid dated source`);
            const publisher = new URL(item.source).hostname.replace(/^www\./, '');
            if (publishers.has(publisher)) fail(`${ctx}: repeated valuation publisher`);
            publishers.add(publisher);
            sum += item.value;
          }
          if (!m.sources.some(item => item.source === m.source) || Math.abs(doc.airlineValues[code] - sum / publishers.size) > 0.000001)
            fail(`${ctx}: published value differs from source average`);
        } else fail(`${ctx}: unknown valuation method`);
      }
      if (m.currency === 'BRL' && !('sourceValue' in m && 'fxRate' in m)) {
        fail(`${ctx}: a BRL-denominated value must record sourceValue and fxRate so it can be re-converted`);
      }
    }
  }

  if (!isPlainObject(doc.directory)) fail('partners.directory: must be an object');
  for (const [bank, entry] of Object.entries(doc.directory)) {
    const ctx = `partners.directory.${bank}`;
    if (!isPlainObject(entry)) fail(`${ctx}: must be an object`);
    checkKeys(entry, ['air', 'hotel'], ['air', 'hotel'], ctx);
    for (const g of ['air', 'hotel']) {
      if (!Array.isArray(entry[g])) fail(`${ctx}.${g}: must be an array`);
      entry[g].forEach((t, j) => validatePartnerTuple(t, `${ctx}.${g}[${j}]`));
    }
  }
  if (Object.hasOwn(doc, 'routeCodes')) {
    if (!isPlainObject(doc.routeCodes)) fail('partners.routeCodes: must be an object');
    const names = new Set(Object.values(doc.directory).flatMap(d => [...d.air, ...d.hotel].map(([name]) => name)));
    for (const [name, code] of Object.entries(doc.routeCodes)) {
      if (!names.has(name) || typeof code !== 'string' || !/^[A-Z0-9]+$/.test(code)) fail('partners.routeCodes: invalid partner ' + name);
    }
  }
  if (Object.hasOwn(doc, 'ratioTiers')) validateRatioTiers(doc);
}

function main(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }

  const file = argv[0];
  let schema = 'feed';
  const schemaFlagIdx = argv.indexOf('--schema');
  if (schemaFlagIdx !== -1) {
    schema = argv[schemaFlagIdx + 1];
    if (schema !== 'feed' && schema !== 'partners') {
      console.error(`INVALID: --schema must be "feed" or "partners", got ${JSON.stringify(schema)}`);
      return 1;
    }
  }

  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`INVALID: ${file} — could not read file: ${e.message}`);
    return 1;
  }

  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    console.error(`INVALID: ${file} — not valid JSON: ${e.message}`);
    return 1;
  }

  try {
    if (schema === 'partners') validatePartners(doc);
    else validateFeed(doc);
  } catch (e) {
    if (e.isValidationError) {
      console.error(`INVALID: ${file} — ${e.message}`);
      return 1;
    }
    throw e;
  }

  console.log(`VALID: ${file}`);
  return 0;
}

// Only exit when run as a CLI: the tests import validateFeed to check the
// copy of the feed bundled into the extension, and a module-level exit would
// kill the test runner on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
