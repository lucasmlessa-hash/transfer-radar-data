import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {loadForecastStore, saveForecastStore} from '../src/forecast-store.mjs';
import {updateForecastRecords} from '../src/forecast-records.mjs';
import {runPipeline} from '../src/publish.mjs';
import {DIRECTORY_SOURCES} from '../src/sources/partner-directory.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(),'radar-store-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'forecast-records.json');
  let state;
  for(const month of ['11','12']) {
    const issuedAt = '2026-' + month + '-07T09:00:00Z';
    state = updateForecastRecords(state, {generatedAt:issuedAt,routes:[{id:'citi-cx',bank:'CITI',code:'CX',airline:'Cathay',forecast:{
      issuedAt,modelVersion:'pooled-recurrence-v2',evidence:{level:'limited'},horizons:[{months:1,probability:.1,startDate:'2027-01-01',endDate:'2027-01-31'}]
    }}]});
  }
  state.samples.reverse();
  state.records.push({...state.records[0], key:'later'});
  writeFileSync(file,JSON.stringify(state));
  return {file,state,dir};
}
test('monthly store keeps interleaved order, prior evidence, extra fields and reuses unchanged parts',t=>{
  const {file,state}=fixture(t);
  assert.deepEqual(loadForecastStore(file).state,state);
  saveForecastStore(file,state,{monthly:true});
  const index=JSON.parse(readFileSync(file));
  assert.equal(index.parts.length,2);
  assert.deepEqual(loadForecastStore(file).state,state);
  state.records[0].probability=.2;
  saveForecastStore(file,state);
  assert.deepEqual(loadForecastStore(file).state,state);
  assert.deepEqual(JSON.parse(readFileSync(file)).parts[1],index.parts[1]);
  assert.throws(()=>saveForecastStore(file,state,{expected:'stale'}),/changed/);
  assert.deepEqual(loadForecastStore(file).state,state);
});
test('missing or damaged part cannot be read as an empty history or overwritten',t=>{
  const {file,state,dir}=fixture(t);
  saveForecastStore(file,state,{monthly:true});
  const before=readFileSync(file,'utf8');
  const part=path.join(dir,'forecast-records', JSON.parse(before).parts[0].file);
  writeFileSync(part,'{}');
  assert.equal(loadForecastStore(file).ok,false);
  assert.throws(()=>saveForecastStore(file,state),/ledger|integrity/);
  assert.equal(readFileSync(file,'utf8'),before);
  rmSync(part);
  assert.equal(loadForecastStore(file).ok,false);
  rmSync(file);
  assert.equal(loadForecastStore(file).ok,false);
});

for (const monthly of [false,true]) {
  test('an older build cannot undo a concurrent confirmation in '+(monthly?'monthly':'legacy')+' storage',t=>{
    const {file,state}=fixture(t);
    if (monthly) saveForecastStore(file,state,{monthly});
    const build=loadForecastStore(file);
    assert.equal(build.expected,readFileSync(file,'utf8'));
    const confirmation=loadForecastStore(file);
    Object.assign(confirmation.state.records[0],{publicationStatus:'confirmed',publishedAt:'2026-11-07T09:01:00Z'});
    saveForecastStore(file,confirmation.state,{monthly,expected:confirmation.expected});
    const committed=readFileSync(file,'utf8');
    assert.throws(()=>saveForecastStore(file,build.state,{monthly,expected:build.expected}),/changed/);
    assert.equal(existsSync(file+'.lock'),false);
    assert.equal(readFileSync(file,'utf8'),committed);
    assert.deepEqual(loadForecastStore(file).state,confirmation.state);
  });
}

test('two initial builds that saw no ledger cannot replace one another',t=>{
  const {dir,state}=fixture(t);
  const file=path.join(dir,'new.json');
  const first=loadForecastStore(file), second=loadForecastStore(file);
  assert.equal(first.expected,null);
  saveForecastStore(file,state,{monthly:true,expected:first.expected});
  assert.throws(()=>saveForecastStore(file,second.state,{monthly:true,expected:second.expected}),/changed/);
  assert.deepEqual(loadForecastStore(file).state,state);
});

test('a confirmation during directory collection prevents publishing the stale build',async t=>{
  const {file,state,dir}=fixture(t);
  saveForecastStore(file,state,{monthly:true});
  const outDir=path.join(dir,'out'), source=DIRECTORY_SOURCES[0], parse=source.parse;
  const confirmed=loadForecastStore(file);
  Object.assign(confirmed.state.records[0],{publicationStatus:'confirmed',publishedAt:'2026-12-08T09:00:01Z'});
  // Interleave the second write after runPipeline reads the ledger and before
  // it publishes any output. This needs neither a live request nor a timer.
  t.mock.method(source,'parse',function (...args) {
    saveForecastStore(file,confirmed.state,{expected:confirmed.expected});
    return parse.apply(this,args);
  },{times:1});
  await assert.rejects(runPipeline({fixtures:true,forecastLedgerPath:file,outDir,
    now:new Date('2026-12-08T09:00:00Z')}),/ledger changed/);
  assert.deepEqual(loadForecastStore(file).state,confirmed.state);
  assert.equal(existsSync(path.join(outDir,'feed.json')),false);
  assert.equal(existsSync(file+'.lock'),false);
});

test('a second writer cannot touch the inactive monthly slot or remove the first writer’s lock',t=>{
  const {file,state,dir}=fixture(t);
  saveForecastStore(file,state,{monthly:true});
  const loaded=loadForecastStore(file);
  const next=path.join(dir,'forecast-records','2026-11-b.json');
  writeFileSync(file+'.lock','other writer',{flag:'wx'});
  writeFileSync(next,'first writer is staging November');
  loaded.state.records[0].probability=.65;
  assert.throws(()=>saveForecastStore(file,loaded.state,{expected:loaded.expected}),/locked/);
  assert.equal(readFileSync(file+'.lock','utf8'),'other writer');
  assert.equal(readFileSync(next,'utf8'),'first writer is staging November');
  assert.deepEqual(loadForecastStore(file).state,state);
  rmSync(file+'.lock');
  saveForecastStore(file,loaded.state,{expected:loaded.expected});
  assert.equal(existsSync(file+'.lock'),false);
  assert.deepEqual(loadForecastStore(file).state,loaded.state);
});
