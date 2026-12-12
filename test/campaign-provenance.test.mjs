import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as records from '../src/forecast-records.mjs';
import {normalize} from '../src/normalize.mjs';
import {validateFeed} from '../scripts/validate-feed.mjs';

const feed=(at,routes=[])=>({version:1,generatedAt:at,routes});
const route=(startDate='2026-11-10',endDate='2026-11-30',key='active',status='observed')=>({id:'chase-ac',bank:'CHASE',code:'AC',airline:'Aeroplan',
  [key]:{pct:20,...(startDate?{startDate}:{}),endDate},offerEvidence:{status}});
const update=(state,at,r)=>records.updateForecastRecords(state,feed(at),[r]);

test('public campaign provenance preserves announcement time and original identity through an extension',()=>{
  const announcement=route('2026-11-10','2026-11-30','upcoming');
  let state=update(null,'2026-11-01T10:00:00Z',announcement);
  const before=structuredClone(state);
  let annotated=records.withCampaignProvenance(feed('2026-11-01T10:00:00Z',[announcement]),state);
  assert.deepEqual(annotated.routes[0].upcoming,{...announcement.upcoming,campaignId:'chase-ac|2026-11-10',campaignStartDate:'2026-11-10',firstKnownAt:'2026-11-01T10:00:00Z'});
  assert.deepEqual(state,before,'export cannot alter ledger evidence');
  assert.equal(announcement.upcoming.campaignId,undefined,'input feed is unchanged');
  const extension=route('2026-11-20','2026-12-15');
  state=update(state,'2026-11-20T10:00:00Z',extension);
  annotated=records.withCampaignProvenance(feed('2026-11-20T10:00:00Z',[extension]),state);
  assert.equal(annotated.routes[0].active.campaignId,'chase-ac|2026-11-10');
  assert.equal(annotated.routes[0].active.campaignStartDate,'2026-11-10');
  assert.equal(annotated.routes[0].active.firstKnownAt,'2026-11-01T10:00:00Z');
});

test('unknown, conflicting, carried or unmatched offers cannot inherit campaign provenance',()=>{
  const at='2026-11-20T10:00:00Z',r=route();
  const state=update(null,at,r);
  for(const status of ['conflict','carried',undefined]) {
    const stale={...r,offerEvidence:{status},active:{...r.active,campaignId:'old',campaignStartDate:'2026-11-10',firstKnownAt:'2026-11-01T10:00:00Z'}};
    assert.equal(records.withCampaignProvenance(feed(at,[stale]),state).routes[0].active.campaignId,undefined);
  }
  assert.equal(records.withCampaignProvenance(feed('2026-11-21T10:00:00Z',[r]),state).routes[0].active.campaignId,undefined);
  assert.equal(records.withCampaignProvenance(feed(at,[route('2026-11-10','2026-12-30')]),state).routes[0].active.campaignId,undefined);
  assert.equal(records.withCampaignProvenance(feed(at,[r]),null).routes[0].active.campaignId,undefined);
  const unknown=route(null),unknownState=update(null,at,unknown);
  assert.equal(records.withCampaignProvenance(feed(at,[unknown]),unknownState).routes[0].active.campaignId,undefined);
  const contradictory=route('2026-11-21');
  const later=update(unknownState,'2026-11-21T10:00:00Z',contradictory);
  assert.equal(records.withCampaignProvenance(feed('2026-11-21T10:00:00Z',[contradictory]),later).routes[0].active.campaignId,undefined);
});

test('a nonoverlapping campaign receives its own identity and first-known time',()=>{
  let state=update(null,'2026-11-20T10:00:00Z',route());
  const next=route('2026-12-10','2026-12-30');
  state=update(state,'2026-12-10T10:00:00Z',next);
  const active=records.withCampaignProvenance(feed('2026-12-10T10:00:00Z',[next]),state).routes[0].active;
  assert.equal(active.campaignId,'chase-ac|2026-12-10');
  assert.equal(active.firstKnownAt,'2026-12-10T10:00:00Z');
});

const normalized=()=>normalize([{bankName:'Chase',partnerName:'Air Canada Aeroplan',pct:20,startDateRaw:'11/10/2026',endDateRaw:'11/30/2026',sourceId:'frequentmiler',sourceUrl:'https://example.com/offer'}],new Date('2026-11-20T10:00:00Z'),new Map()).routes[0];
test('wire contract accepts legacy windows and requires complete valid provenance when present',()=>{
  const r=normalized(),doc=feed('2026-11-20T10:00:00Z',[r]);
  assert.doesNotThrow(()=>validateFeed(doc));
  const metadata={campaignId:'chase-ac|2026-11-10',campaignStartDate:'2026-11-10',firstKnownAt:'2026-11-01T10:00:00Z'};
  Object.assign(r.active,metadata);
  assert.doesNotThrow(()=>validateFeed(doc));
  for(const field of Object.keys(metadata)) {
    const invalid=structuredClone(doc);delete invalid.routes[0].active[field];
    assert.throws(()=>validateFeed(invalid),/campaign|provenance/i);
  }
  for(const bad of [{campaignId:''},{campaignStartDate:'2026-11-31'},{campaignStartDate:'2026-12-01'},{firstKnownAt:'invalid'},{firstKnownAt:'2026-11-21T10:00:00Z'}]) {
    const invalid=structuredClone(doc);Object.assign(invalid.routes[0].active,bad);
    assert.throws(()=>validateFeed(invalid),/campaign|provenance/i);
  }
});
