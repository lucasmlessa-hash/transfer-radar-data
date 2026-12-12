import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'cheerio';
import { source as livelo } from '../src/sources/livelo.mjs';
import { source as esfera } from '../src/sources/esfera.mjs';
import { source as awardwallet } from '../src/sources/awardwallet.mjs';
import { source as frequentmiler, parseHistory } from '../src/sources/frequentmiler.mjs';
import { mergeDirectory, parseLiveloDirectory } from '../src/sources/partner-directory.mjs';
import { liveloPartnerUrls } from '../src/sources/br-ratios.mjs';
import { invalidCampaignDates, normalize } from '../src/normalize.mjs';
import { fetchPage } from '../src/fetch-page.mjs';
import { deriveHistory } from '../src/history.mjs';
import { prepareCampaigns } from '../src/recurrence-forecast.mjs';
import { loadLedger, updateLedger, toRawWindows, toRecurrenceWindows } from '../src/observed.mjs';
import { runPipeline } from '../src/publish.mjs';
import { validateFeed } from '../scripts/validate-feed.mjs';

const fixture = name => readFileSync(new URL('../fixtures/' + name + '.html', import.meta.url), 'utf8');
const composer = data => '<script type="application/json" id="__COMPOSER_DATA__">' + JSON.stringify(data) + '</script>';
const at = (rows, instant = '2026-12-11T18:00:00-03:00') => normalize(rows, new Date(instant), new Map()).routes;
// Minimal public fields from the two cards and detail returned by Livelo on Dec 11.
const card = (countdown = {}, title = 'Ganhe até 80% de bônus com a Smiles') => ({
  countdown, status: { variations: [{ status: 'Vigente', statusCard: 'active', title,
    description: '<p>Transfira seus pontos e viaje mais!</p>',
    button: { redirectLink: '/livelo-para-parceiros/smiles/SMLTransfer' } }] },
});
const detail = composer({ campaign: {
  bonus: 'Consulte as regras da campanha na página do parceiro para ganhar até 80% de bônus na Smiles.',
  partnercampaignalert: 'Válido das 10h do dia 09/12 às 23h59 do dia 11/12/2026.',
  offerLink: { href: 'https://www.smiles.com.br/portal/campanhas/bancos-12-2026' },
} });
const smiles = () => livelo.parse(composer([card(), card()]), { loadPage: async () => detail });

test('the two new-format cards resolve to one Smiles offer with the official December deadline and tiers', async () => {
  const rows = await smiles();
  assert.equal(rows.length, 1);
  assert.equal(at(rows, '2026-12-09T09:59:59-03:00')[0].upcoming?.pct, 80);
  for (const when of ['2026-12-09T10:00:00-03:00', '2026-12-11T21:00:00-03:00','2026-12-11T23:59:59-03:00']) {
    const routes = at(rows, when);
    validateFeed({version:1, generatedAt:new Date(when).toISOString(), routes});
    const offer = routes[0].active;
    assert.deepEqual([offer.startDate, offer.endDate], ['2026-12-09', '2026-12-11']);
    assert.equal(offer.terms.endsAt, '2026-12-11T23:59:00-03:00');
    assert.equal(offer.terms.bonusCap, 300000);
    assert.match(offer.terms.url, /smiles\.com\.br\/portal\/campanhas\/bancos-12-2026/);
    assert.deepEqual(offer.terms.levels.map(l => l.pct), [40, 80]);
    assert.ok(!offer.terms.levels.some(l => /Clube Livelo/.test(l.label)));
  }
  assert.equal(at(rows, '2026-12-12T00:00:00-03:00')[0].ended?.endedAt, '2026-12-11');
});

test('a December extension reuses the observation, including during the last three local hours', async () => {
  const now = new Date('2026-12-11T23:59:59-03:00');
  const prior = { id:'liv-g3', bank:'LIV', code:'G3', pct:80, firstSeen:'2026-12-09',lastSeen:'2026-12-10',
    endDate:'2026-12-10',startDate:'2026-12-09', startKnownAt:'2026-12-09',pred:{asOf:'2026-12-08',w1:0.2} };
  const rows = at(await smiles(), now);
  const updated = updateLedger([prior], rows, '2026-12-12', null, now);
  assert.deepEqual(updated, [{...prior, lastSeen:'2026-12-11', endDate:'2026-12-11'}]);
  assert.deepEqual(toRawWindows(updated).map(w=>[w.startDateRaw,w.endDateRaw]), [['12/9/2026','12/11/2026']]);
  assert.equal(toRecurrenceWindows(updated).length,1);
  assert.equal(updateLedger([prior],rows,'2026-12-11').length,1);
});

test('the November Smiles extension has one history row and preserves both dated observations', () => {
  const sighting = (start, seen) => ({
    id:'liv-g3', bank:'LIV', code:'G3', pct:80,
    firstSeen:seen, lastSeen:seen, startKnownAt:seen, startDate:start, endDate:seen,
  });
  const first = sighting('2026-11-17','2026-11-18');
  const extension = sighting('2026-11-17','2026-11-19');
  const next = sighting('2026-11-25','2026-11-26');
  const observations = [first,extension,next];
  const saved = structuredClone(observations);
  const raw = toRawWindows(observations);
  assert.deepEqual(raw.map(r=>[r.startDateRaw,r.endDateRaw]),[
    ['11/17/2026','11/19/2026'],['11/25/2026','11/26/2026'],
  ]);
  const hist = deriveHistory(new Date('2026-12-12T01:27:00Z'),raw).get('liv-g3').hist;
  assert.deepEqual(hist.map(r=>r.len),['2 days','3 days']);
  assert.deepEqual(toRawWindows([extension,first]),raw.slice(0,1));
  assert.deepEqual(toRecurrenceWindows(observations).map(r=>r.knownAt.slice(0,10)),
    ['2026-11-18','2026-11-19','2026-11-26']);
  assert.deepEqual(observations,saved);
});

test('historical extensions require an unambiguous start, keep separate routes and yield to archive coverage', () => {
  const early = {id:'rove-cm',bank:'ROVE',code:'CM',pct:40,startDate:'2026-11-26',startKnownAt:'2026-11-26',
    firstSeen:'2026-11-26',lastSeen:'2026-11-30',endDate:'2026-11-30'};
  const late = {...early,pct:55,firstSeen:'2026-12-02',startKnownAt:'2026-12-02',lastSeen:'2026-12-11',endDate:'2026-12-31'};
  const other = {...late,id:'rove-af',code:'AF'};
  const combined = toRawWindows([early,late,other]);
  assert.equal(combined.length,2);
  assert.deepEqual(combined[0],{bankName:'ROVE',partnerName:'CM',pct:55,startDateRaw:'11/26/2026',endDateRaw:'12/31/2026'});
  assert.deepEqual(toRawWindows([early,late,other],[{...combined[0],endDateRaw:'11/30/2026'}]),[combined[1]]);
  const versions = toRecurrenceWindows([early,late]);
  const endings = date => prepareCampaigns(versions,new Date(date)).map(w=>w.end.toISOString().slice(0,10));
  assert.deepEqual(endings('2026-12-01'),['2026-11-30']);
  assert.deepEqual(endings('2026-12-02'),['2026-12-31']);
  for (const change of [{startDateConflict:true},{startKnownAt:undefined},{startDate:undefined},
    {startDate:'2026-12-01'},{endDate:undefined},{startKnownAt:'2027-01-01'}]) {
    const separate=toRawWindows([early,{...late,...change}]);
    assert.equal(separate.length,2);
  }
});

test('an active extension removes only its own archived window, not a previous identical percentage', async () => {
  const now = new Date('2026-12-11T18:00:00Z');
  const history = deriveHistory(now, [['12/09/26','12/10/26'],['12/01/26','12/03/26']]
    .map(([startDateRaw,endDateRaw]) => ({bankName:'Livelo',partnerName:'Smiles',pct:80,startDateRaw,endDateRaw})));
  const source = history.get('liv-g3').hist;
  const {routes} = normalize(await smiles(), now, history);
  assert.equal(source.length,2);
  assert.deepEqual(routes[0].hist.map(h => h.endDate),['2026-12-03']);
  assert.deepEqual(Object.keys(routes[0].hist[0]).sort(),['len','pct','w']);
  validateFeed(JSON.parse(JSON.stringify({version:1,generatedAt:now.toISOString(),routes})));
});

test('new Livelo payload covers the directory, transfer URLs, and a healthy shopping-only listing', async () => {
  const listing = fixture('partner-livelo').replaceAll('__NEXT_DATA__','__COMPOSER_DATA__');
  assert.deepEqual(parseLiveloDirectory(listing), parseLiveloDirectory(fixture('partner-livelo')));
  assert.deepEqual(liveloPartnerUrls(listing), liveloPartnerUrls(fixture('partner-livelo')));
  assert.ok(livelo.isValidEmpty(fixture('livelo-shopping-2026-10').replaceAll('__NEXT_DATA__','__COMPOSER_DATA__')));
  assert.equal(parseLiveloDirectory('<script id="__COMPOSER_DATA__">{bad</script>'),null);
  assert.deepEqual(liveloPartnerUrls('<script id="__COMPOSER_DATA__">{bad</script>'),[]);
});

test('a truncated listing cannot replace all 14 saved partners with one', () => {
  const saved = JSON.parse(readFileSync(new URL('../sample/partners.json',import.meta.url))).directory.LIV;
  const truncated = parseLiveloDirectory(composer({listPartners:[{nomeParceiro:'Smiles',status:'Ativo'}]}));
  assert.equal(truncated.air.size,1);
  assert.deepEqual(mergeDirectory({LIV:saved},{LIV:truncated}).LIV,saved);
});

test('date and time fields survive independent Livelo cards outside known campaigns', async () => {
  const old = await livelo.parse(composer(card({}, 'Transfira para Smiles até 11/12/2025 e ganhe 60% de bônus')));
  assert.equal(at(old)[0].active, undefined);
  const rows = await livelo.parse(composer(card({startDate:'2026-12-14T13:30:00Z',endDate:'2026-12-21T02:59:59Z'})));
  assert.equal(at(rows)[0].upcoming.startDate, '2026-12-14');
  assert.equal(at(rows, '2026-12-14T10:29:59-03:00')[0].upcoming.pct,80);
  assert.equal(at(rows, '2026-12-20T23:59:59-03:00')[0].active.endDate,'2026-12-20');
  const other = await livelo.parse(composer(card()),{loadPage:async()=>detail.replace('09/12','15/12').replace('11/12/2026','17/12/2026').replace('23h59','19h15')});
  assert.equal(at(other)[0].upcoming.terms.endsAt,'2026-12-17T19:15:00-03:00');
  assert.equal(at(other)[0].upcoming.terms.levels,undefined);
});

test('Esfera interprets explicit years as Brazilian day/month/year, including ambiguous dates', async () => {
  const route = async date => at(await esfera.parse(fixture('esfera').replaceAll('26/07',date)))[0];
  assert.equal((await route('11/12/2026')).active.endDate, '2026-12-11');
  assert.equal((await route('12/11/2026')).ended.endedAt, '2026-11-12');
  assert.equal((await route('26/12/26')).active.endDate, '2026-12-26');
});

test('a date without an hour includes the entire local day without inventing a published cutoff', async () => {
  for (const rows of [
    await esfera.parse(fixture('esfera').replaceAll('26/07','11/12/2026')),
    await livelo.parse(composer(card({endDate:'2026-12-11'}, 'Transfira para Smiles e ganhe 60% de bônus'))),
  ]) {
    const {active} = at(rows,'2026-12-11T23:59:59-03:00')[0];
    assert.equal(active.endDate,'2026-12-11');
    assert.equal(active.terms.endsAt,undefined);
    assert.equal(at(rows,'2026-12-12T00:00:00-03:00')[0].ended.endedAt,'2026-12-11');
  }
});

test('invalid starts and reversed windows cannot produce an active campaign', async () => {
  const [item] = await smiles();
  for (const startDateRaw of ['02/30/26','12/12/26']) {
    const invalid = {...item,startDateRaw};
    assert.equal(invalidCampaignDates(invalid),true);
    assert.deepEqual(at([invalid]),[]);
  }
  assert.equal(invalidCampaignDates({...item,startDateRaw:item.endDateRaw,startTime:'15:00',endTime:'10:00'}),true);
});

test('a temporary HTTP 200 without any readable listing is retried before declaring zero Brazilian offers', async () => {
  for (const [src,empty,full] of [
    [esfera,fixture('esfera-empty-2026-10'),fixture('esfera')],
    [livelo,fixture('livelo-shopping-2026-10'),composer(card())],
  ]) {
    assert.equal(src.hasListing(full),true);
    assert.equal(src.isValidEmpty(full),false);
    assert.equal(src.isValidEmpty('<html>temporarily unavailable</html>'),false);
    let attempts=0;
    const result=await fetchPage(src.url, {ok:src.hasListing, wait:async()=>{},
      fetcher:async()=>new Response(++attempts===1?'<html>temporarily unavailable</html>':empty)});
    assert.equal(src.isValidEmpty(result),true);
    assert.equal(attempts,2);
  }
});

const awRow = (origin, country, partner, text) => '<div class="tt-row"><div class="tt-body tt-from">'+origin+
  '<div class="tt-from-region">'+country+'</div></div><div class="tt-body tt-to">'+partner+
  '</div><div class="tt-body tt-ratio"><div class="tt-bonus">'+text+'</div></div></div>';
const aw = rows => awardwallet.parse('<div class="transfer-times">'+rows.join('')+'</div>');
const accor = (country,pct) => awRow('Amex (Membership Rewards)', country, 'Accor Group (ALL - Accor Live Limitless)',pct+'% transfer bonus through December 13, 2026');

test('country on an AwardWallet origin is checked before matching, merging and archiving', async () => {
  const foreign = [accor('United Kingdom',40),accor('Canada',30)];
  for (const rows of [[foreign[0]],[foreign[1]],foreign]) {
    const parsed = await aw(rows);
    assert.equal(parsed.coverageComplete,true);
    assert.equal(parsed.length,rows.length);
    assert.equal(at(parsed).length,0);
  }
  const us = awRow('Amex (Membership Rewards)','United States','Avianca (LifeMiles)','10% bonus through December 16, 2026.');
  assert.deepEqual(at(await aw([...foreign,us])).map(r=>r.id),['amex-av']);
  const legacy = [{id:'amex-accor',bank:'AMEX',code:'ACCOR',pct:40,firstSeen:'2026-12-03',lastSeen:'2026-12-11',endDate:'2026-12-13'}];
  assert.deepEqual(toRawWindows(legacy),[]);
  assert.equal(legacy.length,1);
  assert.equal(toRawWindows([{...legacy[0],endDate:'2027-01-10'}]).length,1);
});

test('an unlabelled AwardWallet offer needs a known issuer-partner relationship', async () => {
  const rows = await aw([accor('',40),awRow('Chase','','Virgin Atlantic','40% bonus through December 30, 2026')]);
  const {routes,unmapped} = normalize(rows, new Date('2026-12-11'), new Map());
  assert.deepEqual(routes.map(r=>r.id),['chase-vs']);
  assert.equal(unmapped[0].partnerName,'Accor Group (ALL - Accor Live Limitless)');
  assert.match(unmapped[0].reason,/market/);
});

test('AwardWallet can read a British deadline without degrading coverage for US offers', async () => {
  const parsed=await aw([awRow('Revolut (RevPoints)','','Accor','25% bonus through 31 December 2026')]);
  assert.equal(parsed.coverageComplete,true);
  assert.equal(parsed[0].endDateRaw,'December 31, 2026');
  assert.equal(at(parsed).length,0);
});

test('a contradictory percentage cannot make an announced campaign live early or enter the ledger', () => {
  const future = {bankName:'Chase',partnerName:'Virgin Atlantic',pct:20,startDateRaw:'12/15/26',endDateRaw:'12/30/26',sourceUrl:'https://example.org/fm'};
  const other = {...future,startDateRaw:undefined,pct:25,sourceUrl:'https://example.org/aw'};
  for(const inputs of [[future,other],[other,future]]) {
    const [route]=at(inputs);
    assert.equal(route.active,undefined);
    assert.equal(route.upcoming.startDate,'2026-12-15');
    assert.equal(route.offerEvidence.status,'conflict');
    const active=at(inputs,'2026-12-15T12:00:00Z');
    assert.deepEqual(updateLedger([],active,'2026-12-15'),[]);
  }
});

function scratch(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'radar-collection-'));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  return folder;
}

test('a read error or malformed observation cannot discard an existing ledger', t => {
  const dir = scratch(t), file = path.join(dir,'observed.json');
  assert.equal(loadLedger(dir).ok,false);
  writeFileSync(file,JSON.stringify({version:1,windows:[{firstSeen:'2026-12-11'}]}));
  assert.equal(loadLedger(file).ok,false);
});

test('the real November archive excludes targeted offers and fixed awards without flagging missing columns', async () => {
  const html = fixture('frequentmiler-recurrence-2026-11');
  assert.match(html,/\[targeted\]/i);
  assert.match(html,/5,000 bonus point transfer bonus/i);
  const entries = await frequentmiler.parse(html);
  assert.equal(entries.archiveComplete,true);
  assert.equal(parseHistory(html).length,468);
});

test('even a single truncated archive row pauses training without degrading live offers', async t => {
  const fixturesDir = scratch(t), outDir = path.join(fixturesDir,'out');
  const $ = load(fixture('frequentmiler-recurrence-2026-11'));
  const row = $('table.tablepress').eq(1).find('tbody tr').first();
  assert.equal(row.children('td').length,5);
  row.children('td').last().remove();
  const partial = $.html();
  const entries = await frequentmiler.parse(partial);
  assert.equal(entries.coverageComplete,true);
  assert.equal(entries.archiveComplete,false);
  const pages = {
    frequentmiler:partial, awardwallet:fixture('awardwallet'),
    livelo:composer(card()), 'livelo-SMLTransfer':detail,
    esfera:fixture('esfera-empty-2026-10'), 'partner-fm':fixture('partner-fm'), 'partner-livelo':fixture('partner-livelo'),
  };
  for (const [name,page] of Object.entries(pages)) writeFileSync(path.join(fixturesDir,name+'.html'),page);
  const run = await runPipeline({fixtures:true,fixturesDir,outDir,now:new Date('2026-12-11T23:59:59-03:00')});
  assert.equal(run.ok,true,run.reason);
  assert.equal(run.health.sources.frequentmiler.status,'ok');
  const archive = run.health.sources['forecast-archive'];
  assert.ok(archive.entries > 220);
  assert.equal(archive.status,'degraded');
  assert.match(archive.error,/archive rows incomplete/i);
  assert.equal(run.routes.find(r=>r.id==='liv-g3').active.pct,80);
  assert.ok(!run.routes.some(r=>r.monthlyCampaignForecast));
});

test('publication keeps Smiles to the last minute, isolates foreign offers and retains the full directory', async t => {
  const fixturesDir = scratch(t), outDir = path.join(fixturesDir,'out');
  const ledgerPath = path.join(fixturesDir,'observed.json');
  const pages = {
    frequentmiler:fixture('frequentmiler-recurrence-2026-11'),
    awardwallet:'<div class="transfer-times">'+accor('Canada',30)+accor('United Kingdom',40)+'</div>',
    livelo:composer([card(),card()]),
    'livelo-SMLTransfer':detail,
    esfera:fixture('esfera-empty-2026-10'),
    'partner-fm':fixture('partner-fm'),
    'partner-livelo':composer({listPartners:[{nomeParceiro:'Smiles',status:'Ativo'}]}),
  };
  for (const [name,html] of Object.entries(pages)) writeFileSync(path.join(fixturesDir,name+'.html'),html);
  const prior = { id:'liv-g3', bank:'LIV', code:'G3', pct:80, firstSeen:'2026-12-09',lastSeen:'2026-12-10',
    startDate:'2026-12-09',startKnownAt:'2026-12-09',endDate:'2026-12-10' };
  writeFileSync(ledgerPath,JSON.stringify({version:1,windows:[prior]}));
  const run = await runPipeline({fixtures:true,fixturesDir,outDir,ledgerPath,now:new Date('2026-12-11T23:59:59-03:00')});
  assert.equal(run.ok,true,run.reason);
  assert.equal(run.health.sources.livelo.status,'ok');
  assert.equal(run.health.sources.awardwallet.status,'ok');
  assert.equal(run.health.directories['livelo-directory'].status,'failed');
  assert.equal(run.routes.find(r=>r.id==='liv-g3').active.endDate,'2026-12-11');
  assert.ok(!run.routes.some(r=>r.id==='amex-accor'));
  const saved = JSON.parse(readFileSync(new URL('../sample/partners.json',import.meta.url))).directory.LIV;
  assert.deepEqual(JSON.parse(readFileSync(path.join(outDir,'partners.json'))).directory.LIV,saved);
  assert.deepEqual(loadLedger(ledgerPath).windows.filter(w=>w.id==='liv-g3'),[
    {...prior, lastSeen:'2026-12-11', endDate:'2026-12-11'},
  ]);
});
