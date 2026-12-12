import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runPipeline } from '../src/publish.mjs';
import { deriveHistory } from '../src/history.mjs';
import { monthlyWindows } from '../src/forecast-windows.mjs';
import { loadForecastStore } from '../src/forecast-store.mjs';
import { confirmForecastPublication, forecastHistoryReport, serializeForecastRecords, summarizeForecastRecords, updateForecastRecords, validLedger, withCampaignProvenance } from '../src/forecast-records.mjs';

const id = { id:'liv-g3', bank:'LIV', code:'G3', airline:'Smiles (GOL)' };
const offer = { ...id, active:{pct:80, startDate:'2026-12-09', endDate:'2026-12-11',
  terms:{endsAt:'2026-12-11T23:59:00-03:00'}}, offerEvidence:{status:'observed'} };
const feed = (generatedAt, routes = []) => ({ generatedAt, routes, health:{sources:{livelo:{status:'ok'}}} });

test('ledger validation rejects damaged identities, publication dates and horizon definitions before storage', () => {
  const issuedAt='2026-11-10T12:00:00Z';
  const monthlyCampaignForecast={modelVersion:'recurrence-hazard-v4',target:'campaign_start',horizonMode:'rolling_months',issuedAt,
    horizons:monthlyWindows(issuedAt).map(w=>({...w,probability:.2}))};
  const issue=feed(issuedAt,[{...id,monthlyCampaignForecast}]);
  const original=confirmForecastPublication(updateForecastRecords(null,issue),issue,'2026-11-10T12:01:00Z');
  const legacy=original.records[0],monthly=original.records.find(r=>r.horizonMode==='rolling_months');
  assert.equal(monthly.publicationStatus,'confirmed');
  delete legacy.publicationStatus;
  delete legacy.publishedAt;
  delete legacy.airline;
  delete legacy.code;
  assert.equal(validLedger(original),true);
  assert.deepEqual(JSON.parse(serializeForecastRecords(original)),original);
  for (const [label,mutation] of [
    ['duplicate key', s=>s.records.push({...s.records[0]})],
    ['unknown availability', s=>s.records[0].availability='active'],
    ['corrupt outcome', s=>s.records[0].observation={observedAt:'broken',pct:10}],
    ['missing v3 target', s=>{s.records[0].modelVersion='recurrence-hazard-v3';delete s.records[0].target;delete s.records[0].horizonMode;}],
    ['missing bank', s=>delete s.records[0].bank],
    ['empty bank', s=>s.records[0].bank='  '],
    ['missing confirmation time', (s,m)=>m.publishedAt=null],
    ['calendar with rolling mode', s=>s.records[0].horizonMode='rolling_months'],
    ['monthly model with rolling days', (s,m)=>m.horizonMode='rolling_days'],
    ['obsolete model with monthly mode', (s,m)=>m.modelVersion='recurrence-hazard-v3'],
  ]) {
    const broken=structuredClone(original);
    mutation(broken,broken.records.find(r=>r.key===monthly.key));
    assert.equal(validLedger(broken),false,label);
    assert.throws(()=>serializeForecastRecords(broken),/invalid forecast ledger/,label);
  }
});

test('the closing minute is an observation in Brasilia, even after the UTC date rolls over', () => {
  const final = feed('2026-12-12T02:59:59Z',[offer]);
  const last = updateForecastRecords(null,final,[offer]);
  assert.equal(last.samples[0].offers.length,1);
  assert.equal(withCampaignProvenance(final,last).routes[0].active.campaignId,'liv-g3|2026-12-09');
  const over = updateForecastRecords(last,feed('2026-12-12T03:00:00Z'),[offer]);
  assert.equal(over.samples[1].offers.length,0);
  const undated = updateForecastRecords(null,final,[{...offer,active:{pct:80}}]);
  assert.equal(undated.samples[0].offers.length,0);
  const delayed = {...id,upcoming:{...offer.active,terms:{startsAt:'2026-12-09T10:00:00-03:00'}},offerEvidence:offer.offerEvidence};
  const announcement = updateForecastRecords(null,feed('2026-12-09T12:59:00Z'),[delayed]);
  assert.equal(announcement.samples[0].announcements.length,1);
  const open = updateForecastRecords(announcement,feed('2026-12-09T13:00:00Z'),[offer]);
  assert.equal(open.samples[1].offers[0].knownAt,announcement.samples[0].at);
});

test('monthly and legacy counts reconcile and a closed coverage loss is explained without rewriting history', () => {
  const issuedAt = '2026-11-10T12:00:00Z';
  const monthlyCampaignForecast = {modelVersion:'recurrence-hazard-v4',target:'campaign_start',horizonMode:'rolling_months',issuedAt,
    horizons:monthlyWindows(issuedAt).map(w=>({...w,probability:.2}))};
  const issue = feed(issuedAt,[{...id,monthlyCampaignForecast}]);
  let state = confirmForecastPublication(updateForecastRecords(null,issue),issue,'2026-11-10T12:01:00Z');
  state = updateForecastRecords(state,feed('2026-11-11T00:00:00Z'));
  state = updateForecastRecords(state,feed('2026-12-11T00:00:00Z'));
  const original = structuredClone(state);
  const summary = summarizeForecastRecords(state);
  const count = rows=>rows.reduce((n,row)=>n+row.pending+row.unknown+row.observed+row.not_observed,0);
  assert.equal(count(summary.horizons),state.records.length);
  assert.equal(summary.horizons.find(h=>h.months===2).pending,1);
  assert.equal(count(summary.bySeries),state.records.length);
  const r = forecastHistoryReport(state).records.find(r=>r.months===1&&r.target==='campaign_start');
  assert.equal(r.evaluationExclusion,'unknown');
  assert.deepEqual(r.coverageIssue,{reason:'collection_gap',at:'2026-12-11T00:00:00Z',previousAt:'2026-11-11T00:00:00Z'});
  assert.deepEqual(state,original);
  const scenario = (change) => {
    const untrusted=structuredClone(state); change(untrusted.samples[1]);
    return forecastHistoryReport(untrusted).records.find(r=>r.months===1&&r.target==='campaign_start').coverageIssue;
  };
  assert.deepEqual(scenario(s=>s.sources.livelo='degraded'),{reason:'source_unavailable',at:'2026-11-11T00:00:00Z',source:'livelo',status:'degraded'});
  assert.equal(scenario(s=>s.uncertainRoutes.push(id.id)).reason,'conflicting_offer');
  assert.equal(scenario(s=>s.uncertainStartRoutes.push(id.id)).reason,'unknown_campaign_start');
});

test('exact historical dates stay internal so only the actual overlapping campaign can be removed', () => {
  const raw=['09','11'].map(m=>({bankName:'Chase',partnerName:'British Airways',pct:30,startDateRaw:m+'/01/2026',endDateRaw:m+'/15/2026'}));
  const hist=deriveHistory(new Date('2026-11-14'),raw).get('chase-ba').hist;
  assert.deepEqual(hist.map(r=>r.endDate).sort(),['2026-09-15','2026-11-15']);
  assert.ok(hist.every(r=>r.startDate));
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(hist))[0]).sort(),['len','pct','w']);
});

test('historical partnerships are not counted as displayed after leaving the directory', () => {
  const issuedAt='2026-11-10T12:00:00Z';
  const forecast={modelVersion:'pooled-recurrence-v2',issuedAt,
    horizons:[{months:1, startDate:'2026-12-01',endDate:'2026-12-31',probability:.4}]};
  const routes=['amex-ey','amex-af'].map(id=>({id,bank:'AMEX',code:id.slice(-2).toUpperCase(),airline:id,forecast}));
  const issue=feed(issuedAt,routes);
  const state=updateForecastRecords(null,issue,[],new Set(['amex-af']));
  assert.deepEqual(state.records.map(r=>r.availability),['unavailable','displayed']);
  assert.equal(state.records[0].probability,.4);
  const confirmed=confirmForecastPublication(state,issue,'2026-11-10T12:01:00Z');
  assert.equal(forecastHistoryReport(confirmed).records[0].evaluationExclusion,'unavailable');
  assert.equal(updateForecastRecords(confirmed,issue,[],new Set(['amex-ey'])).records[0].availability,'unavailable');
});

test('FM loss on 18 Nov freezes all models, not live offers or observations, and cannot reissue across UTC midnight', async () => {
  const dir=mkdtempSync(path.join(tmpdir(),'radar-archive-guard-'));
  const fixturesDir=path.join(dir,'fixtures'),outDir=path.join(dir,'out'),forecastLedgerPath=path.join(dir,'ledger.json');
  const fm=path.join(fixturesDir,'frequentmiler.html');
  const run=at=>runPipeline({fixtures:true,fixturesDir,outDir,forecastLedgerPath,now:new Date(at)});
  try {
    cpSync(new URL('../fixtures/',import.meta.url),fixturesDir,{recursive:true});
    const liveOnly=readFileSync(fm,'utf8').replaceAll('07/01/26','11/01/26').replaceAll('07/31/26','12/31/26');
    copyFileSync(path.join(fixturesDir,'frequentmiler-recurrence-2026-11.html'),fm);
    const first=await run('2026-11-18T05:00:49.596Z');
    assert.ok(first.ok,first.reason);
    const baseline=first.routes.find(r=>r.id==='citi-cx');
    assert.ok(baseline?.monthlyCampaignForecast);
    const before=loadForecastStore(forecastLedgerPath).state;
    const historical=before.records.filter(r=>r.routeId==='amex-ey');
    assert.ok(historical.length>0 && historical.every(r=>r.availability==='unavailable'));
    writeFileSync(fm,'<html>Unavailable</html>');
    const failed=await run('2026-11-18T09:02:21.861Z');
    assert.ok(failed.ok,failed.reason);
    const frozen=failed.routes.find(r=>r.id===baseline.id);
    for (const key of ['forecast','nextCampaignForecast','monthlyCampaignForecast','wait']) assert.deepEqual(frozen[key],baseline[key]);
    assert.equal(failed.health.sources['forecast-archive'].status,'failed');
    assert.equal(failed.health.sources['forecast-archive'].lastSuccessAt,first.health.sources['forecast-archive'].lastSuccessAt);
    writeFileSync(fm,liveOnly);
    const withoutArchive=await run('2026-11-19T00:01:00Z');
    assert.ok(withoutArchive.ok,withoutArchive.reason);
    assert.equal(withoutArchive.health.sources.frequentmiler.status,'ok');
    assert.notEqual(withoutArchive.health.sources['forecast-archive'].status,'ok');
    assert.ok(withoutArchive.routes.some(r=>r.offerEvidence?.status==='observed'&&r.active?.endDate==='2026-12-31'));
    for(const r of withoutArchive.routes) {
      if(!r.monthlyCampaignForecast)continue;
      assert.equal(r.monthlyCampaignForecast.issuedAt,baseline.monthlyCampaignForecast.issuedAt);
      assert.equal(r.monthlyCampaignForecast.horizons[0].startDate,'2026-11-19');
    }
    const after=loadForecastStore(forecastLedgerPath).state;
    assert.equal(after.samples.length,before.samples.length+2);
    assert.equal(after.records.length,before.records.length);
    const noPrevious=await runPipeline({fixtures:true,fixturesDir,outDir:path.join(dir,'bootstrap'),forecastLedgerPath:path.join(dir,'fresh.json'),now:new Date('2026-11-19T00:00:00Z')});
    assert.ok(noPrevious.ok,noPrevious.reason);
    assert.ok(noPrevious.routes.length);
    assert.ok(noPrevious.routes.every(r=>!r.forecast&&!r.nextCampaignForecast&&!r.monthlyCampaignForecast));
    writeFileSync(fm,liveOnly.replace('11/01/26','02/30/26'));
    const badStart=await run('2026-11-19T04:01:00Z');
    assert.equal(badStart.health.sources.frequentmiler.status,'degraded');
    assert.ok(badStart.sourcesHealthy<badStart.sourcesOk);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a damaged or lost ledger pauses forecasts without losing current observations or starting a replacement series', async () => {
  const dir=mkdtempSync(path.join(tmpdir(),'radar-lost-ledger-'));
  const fixturesDir=path.join(dir,'fixtures'),outDir=path.join(dir,'out'),forecastLedgerPath=path.join(dir,'records.json');
  const run=at=>runPipeline({fixtures:true,fixturesDir,outDir,forecastLedgerPath,now:new Date(at)});
  try {
    cpSync(new URL('../fixtures/',import.meta.url),fixturesDir,{recursive:true});
    copyFileSync(path.join(fixturesDir,'frequentmiler-2026-10.html'),path.join(fixturesDir,'frequentmiler.html'));
    const first=await run('2026-10-13T01:00:00Z');
    assert.ok(first.ok,first.reason);
    const old=first.routes.find(r=>r.monthlyCampaignForecast);
    assert.ok(old);
    const damaged=loadForecastStore(forecastLedgerPath).state;
    damaged.samples[0].offers.push(null);
    for (const bytes of [JSON.stringify(damaged),'{invalid',null,'{"version":1,"records":[],"samples":[]}']) {
      if (bytes===null) rmSync(forecastLedgerPath);
      else writeFileSync(forecastLedgerPath,bytes);
      const current=await run('2026-10-13T05:00:00Z');
      assert.ok(current.ok,current.reason);
      assert.match(current.health.sources['forecast-archive'].error,/ledger/);
      assert.ok(current.routes.some(r=>r.active&&r.offerEvidence?.checkedAt==='2026-10-13T05:00:00.000Z'));
      assert.deepEqual(current.routes.find(r=>r.id===old.id)?.monthlyCampaignForecast,old.monthlyCampaignForecast);
      assert.equal(JSON.parse(readFileSync(path.join(outDir,'forecast-history-monthly.json'))).status,'unavailable');
      assert.equal(existsSync(forecastLedgerPath)?readFileSync(forecastLedgerPath,'utf8'):null,bytes);
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a monthly CI build can be confirmed on a fresh runner without the build-time flag', async () => {
  const dir=mkdtempSync(path.join(tmpdir(),'radar-confirm-monthly-'));
  const fixturesDir=path.join(dir,'fixtures'), outDir=path.join(dir,'out'), forecastLedgerPath=path.join(dir,'forecast-records.json');
  const flag=process.env.TRANSFER_RADAR_FORECAST_STORE;
  try {
    cpSync(new URL('../fixtures/',import.meta.url),fixturesDir,{recursive:true});
    copyFileSync(path.join(fixturesDir,'frequentmiler-2026-10.html'),path.join(fixturesDir,'frequentmiler.html'));
    const original=updateForecastRecords(null,feed('2026-10-31T21:00:00Z',[id]));
    writeFileSync(forecastLedgerPath,JSON.stringify(original));
    process.env.TRANSFER_RADAR_FORECAST_STORE='monthly';
    const result=await runPipeline({fixtures:true,fixturesDir,outDir,forecastLedgerPath,now:new Date('2026-11-02T13:00:00Z')});
    assert.ok(result.ok,result.reason);
    delete process.env.TRANSFER_RADAR_FORECAST_STORE;
    assert.equal(JSON.parse(readFileSync(forecastLedgerPath)).parts.length,2);
    const load=()=>loadForecastStore(forecastLedgerPath).state;
    const before=load();
    assert.deepEqual(before.records.slice(0,original.records.length),original.records);
    assert.deepEqual(before.samples[0],original.samples[0]);
    const feedPath=path.join(outDir,'feed.json'),at='2026-11-02T13:01:00Z';
    const cli=fileURLToPath(new URL('../scripts/confirm-forecast-publication.mjs',import.meta.url));
    const confirm=()=>JSON.parse(execFileSync(process.execPath,[cli,'--ledger',forecastLedgerPath,'--feed',feedPath,'--published-at',at])).confirmed;
    assert.ok(confirm()>0);
    assert.equal(confirm(),0);
    assert.deepEqual(load(),confirmForecastPublication(before,JSON.parse(readFileSync(feedPath)),at));
  } finally {
    if (flag===undefined) delete process.env.TRANSFER_RADAR_FORECAST_STORE;
    else process.env.TRANSFER_RADAR_FORECAST_STORE=flag;
    rmSync(dir,{recursive:true,force:true});
  }
});
