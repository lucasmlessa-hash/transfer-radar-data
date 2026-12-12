// A small index replaces the v1 file only after every month round-trips.
// Two slots per changing month keep the committed index readable until rename.
import {closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {serializeForecastRecords, validLedger} from './forecast-records.mjs';

const folder = file => path.join(path.dirname(file),path.parse(file).name);
const digest = text => createHash('sha256').update(text).digest('hex');
const sections = ['records','samples'];
const monthOf = (key,row) => new Date(key === 'records' ? row.issuedAt : row.at).toISOString().slice(0,7);
function atomic(file,text) {
  const temp = file+'.'+randomUUID()+'.tmp';
  try {
    const fd=openSync(temp,'wx',0o600);
    try {writeFileSync(fd,text);fsyncSync(fd);} finally {closeSync(fd);}
    renameSync(temp,file);
  } finally {rmSync(temp,{force:true});}
}

function restore(file, index) {
  if (index?.format !== 'forecast-months-v1') return index;
  const state={...index.metadata,records:[],samples:[]};
  for (const part of index.parts) {
    if (!/^\d{4}-\d{2}-[ab]\.json$/.test(part.file)) throw Error('invalid month filename');
    const text=readFileSync(path.join(folder(file),part.file),'utf8');
    if (digest(text)!==part.sha256) throw Error('month failed integrity check: '+part.file);
    const monthly=JSON.parse(text);
    for(const key of sections) for(const [position,row] of monthly[key]){
      if (!Number.isSafeInteger(position) || position<0 || position>=index.counts[key]
          || Object.hasOwn(state[key],position) || monthOf(key,row)!==part.file.slice(0,7)) throw Error('invalid month position');
      state[key][position]=row;
    }
  }
  for (const key of sections) {
    if (state[key].length!==index.counts[key] || Object.keys(state[key]).length!==index.counts[key]) throw Error('missing forecast entries');
  }
  return state;
}

export function loadForecastStore(file) {
  let expected=null;
  try {
    if(!existsSync(file) && !existsSync(folder(file))) return {ok:true,state:{version:1,records:[],samples:[]},expected};
    expected=readFileSync(file,'utf8');
    const index=JSON.parse(expected);
    const state=restore(file,index);
    if(!validLedger(state)) throw Error('invalid forecast ledger');
    return {ok:true,state,expected};
  } catch(error) {
    console.warn('[forecast-store] preserving unreadable ledger:',error.message);
    return {ok:false,state:null,expected};
  }
}

export function saveForecastStore(file, state, {monthly=process.env.TRANSFER_RADAR_FORECAST_STORE==='monthly',expected}={}) {
  if (!validLedger(state)) throw Error('invalid forecast ledger');
  mkdirSync(path.dirname(file),{recursive:true});
  // Only the writer that acquired this lock may remove it. A competing
  // writer could otherwise overwrite the same staging slot before its
  // final index comparison detects that the old slot has become live.
  const lock=file+'.lock';
  let fd;
  try {fd=openSync(lock,'wx',0o600);}
  catch(error) {
    if(error.code==='EEXIST') throw Error('Forecast ledger locked: '+lock);
    throw error;
  }
  try {
    closeSync(fd);
    writeLocked(file,state,monthly,expected);
  } finally {rmSync(lock,{force:true});}
}

function writeLocked(file,state,monthly,expected) {
  const before=existsSync(file)?readFileSync(file,'utf8'):null;
  if(expected!==undefined && expected!==before) throw Error('Forecast ledger changed since it was read');
  const previous=before===null ? null : JSON.parse(before);
  if(previous?.format==='forecast-months-v1') monthly=true;
  if (before===null ? existsSync(folder(file)) : !validLedger(restore(file,previous))) throw Error('invalid forecast ledger – refusing to replace');
  if(!monthly){
    const text=serializeForecastRecords(state);
    if(text!==before)atomic(file,text);
    return;
  }
  const {records,samples,...metadata}=state;
  const months=new Map();
  for(const key of sections) state[key].forEach((row,position)=>{
    const month=monthOf(key,row);
    if(!months.has(month))months.set(month,{records:[],samples:[]});
    months.get(month)[key].push(JSON.stringify([position,row]));
  });
  const index={format:'forecast-months-v1',metadata,counts:{records:records.length,samples:samples.length},parts:[]};
  mkdirSync(folder(file),{recursive:true});
  for(const month of [...months.keys()].sort()){
    const rows=months.get(month);
    const text='{"records":[\n'+rows.records.join(',\n')+'\n],"samples":[\n'+rows.samples.join(',\n')+'\n]}\n';
    const sha256=digest(text);
    const old=previous?.parts?.find(p=>p.file.startsWith(month+'-'));
    if(old?.sha256===sha256){index.parts.push(old);continue;}
    const name=month+(old?.file.endsWith('-a.json')?'-b.json':'-a.json');
    atomic(path.join(folder(file),name),text);
    index.parts.push({file:name,sha256});
  }
  if(!isDeepStrictEqual(restore(file,index),state)) throw Error('Forecast ledger changed on monthly round trip');
  const text=JSON.stringify(index,null,2)+'\n';
  if(text!==before){
    if((existsSync(file)?readFileSync(file,'utf8'):null)!==before)throw Error('Forecast ledger changed during write');
    atomic(file,text);
  }
}
