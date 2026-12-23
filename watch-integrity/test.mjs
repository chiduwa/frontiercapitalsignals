import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {auditWatches} from './audit.mjs';
import {collect,marks} from './read.mjs';
const H=3600000,S=300000,T=Date.UTC(2026,11,23,1,20);
const symbols=['BTC','ETH','NEAR','XLM'];
const net=(p)=>10000*(101/p-1)-14;
function event(phase,i,detail){
  const observed_ms=T+i*S;
  return {symbol:'BTC',setup_ms:T,phase,observed_ms,detail:JSON.stringify(detail),
    recorded_at:new Date(observed_ms+12000).toISOString().slice(0,19).replace('T',' ')};
}
const prices={base:96.5,quiet:96.5,follow:97,combined:97};
function fixture(){
  const events=[
    event('start',0,{at:T,until:T+H,sign:1,regime:'regular',quiet:true,low:95,high:105,trigger:96,mid:95.5,invalid:94,target:100}),
    event('decision',1,{price:96.5,status:'observed',follow:true,combined:true}),
    event('delayed',2,{price:97,follow:true,combined:true}),
    event('terminal',3,{at:T+3*S,close:100,status:'Midpoint reached',marks:prices}),
    event('outcome',4,{exit:101,costBp:14,marks:prices})];
  const book={n:1};
  for(const [k,p] of Object.entries(prices)) book[k]={n:1,net:net(p),positive:1};
  const f=T-4*S;
  const states=symbols.map(symbol=>({symbol,at:T+4*S,price:101,forecast:{at:f,ref:98,lo:94,hi:102,onTime:true},
    stats:{n:1,inside:1},audit:{n:1,above:0,below:0,loss:10,naive:20,skipped:0,first:f-H,last:{at:f-H,lo:90,hi:105,close:98}},
    active:null,history:symbol==='BTC'?[{at:T,notify:true,sign:1,trigger:96,result:{at:T+3*S,close:100,status:'Midpoint reached'}}]:[],confirmation:{book:symbol==='BTC'?book:{}}}));
  return {states,events,now:T+4*S+20000};
}
const pack=s=>({name:s.symbol.toLowerCase()+'-watch',observed_at:new Date(s.at).toISOString(),body:JSON.stringify(s)});
const run=({states,events,now})=>auditWatches(states.map(pack),events,now);
test('rebuilds from individual prices in any row order, leaves source snapshots unchanged',()=>{
  const x=fixture(); x.events.reverse(); const before=structuredClone(x);
  const a=run(x);
  assert.deepEqual(a.issues,[]);
  assert.equal(a.watches.ETH.n,0);
  assert.equal(a.watches.BTC.combined.n,1);
  assert.deepEqual(a,run(x));
  assert.deepEqual(x,before);
});
for(const [name,damage] of Object.entries({
  'stale price':x=>x.now+=2*S,
  'future quote':x=>x.now-=S,
  'wrong forecast hour':x=>x.states[0].forecast.at+=H,
  'wrong settlement':x=>x.states[0].audit.last.close++,
  'invalid counters':x=>x.states[0].audit.above++,
  'missing setup':x=>x.events=[],
  'removed decision':x=>x.events.splice(1,1),
  'duplicate':x=>x.events.push(x.events[1]),
  'overdue outcome':x=>x.events.pop(),
  'revised marks':x=>x.events[4].detail=JSON.stringify({exit:101,costBp:14,marks:{...prices,base:99}}),
  'changed decision':x=>x.events[1].detail=JSON.stringify({price:96.5,status:'clock',follow:true,combined:false}),
  'late recording':x=>x.events[1].recorded_at=x.events[2].recorded_at,
  'misaligned entry':x=>x.events[2].observed_ms++,
  'changed recent history':x=>x.states[0].history[0].result.close++,
  'dashboard drift':x=>x.states[0].confirmation.book.base.net++,
  'outcome after gap':x=>x.events.push(event('gap',5,{}))
})) test('detects '+name,()=>{const x=fixture();damage(x);assert.ok(run(x).issues.length);});

test('allows an unfinished decision and a pending exit, never grades a data gap',()=>{
  const x=fixture(), s=x.states[0];
  s.confirmation.book={};
  s.at=T+S; x.now=s.at+10000;for(const other of x.states) other.at=s.at;
  s.active={at:T,notify:true};s.history=[];
  s.confirmation.live={at:T,status:'observed',marks:{base:96.5,quiet:96.5}};
  assert.deepEqual(run({...x,events:x.events.slice(0,2)}).issues,[]);
  s.active=null;s.at=T+3*S;x.now=s.at+10000;for(const other of x.states) other.at=s.at;
  s.confirmation.pending={at:T,sign:1,marks:prices,due:s.at+S};
  assert.deepEqual(run({...x,events:x.events.slice(0,4)}).issues,[]);
  s.confirmation.pending=null;s.at=T+5*S;x.now=s.at+10000;for(const other of x.states) other.at=s.at;
  s.confirmation.book.gaps=1;
  x.events[4]=event('gap',5,{reason:'Missing observation'});
  assert.deepEqual(run(x).issues,[]);
  assert.equal(run(x).watches.BTC.n,0);
});
test('invalidation before first mark counts the skip at zero',()=>{
  const x=fixture();
  x.events=[x.events[0],event('terminal',1,{at:T+S,status:'Invalidated',close:93,marks:{}}),event('outcome',2,{exit:92,costBp:14,marks:{}})];
  x.states[0].confirmation.book={n:1}; x.states[0].history=[];
  assert.deepEqual(run(x).issues,[]);
  assert.equal(run(x).watches.BTC.combined.n,0);
});
test('paged reads use frozen per-coin cutoffs even if another scan commits during the audit',async()=>{
  const {states,events,now}=fixture();
  const db=new DatabaseSync(':memory:');
  for(const file of ['0067_live_quotes','0071_watch_entry_observations'])
    db.exec(readFileSync(new URL('../signals-worker/migrations/'+file+'.sql',import.meta.url),'utf8'));
  for(const s of states) db.prepare('INSERT INTO live_quotes(name,observed_at,body) VALUES(?,?,?)').run(...Object.values(pack(s)));
  for(const e of [...events,event('gap',6,{})])
    db.prepare('INSERT INTO watch_entry_observations(symbol,setup_ms,phase,observed_ms,detail,recorded_at,version) VALUES(?,?,?,?,?,?,1)').run(...Object.values(e));
  db.exec('PRAGMA query_only=1');
  const result=await collect((sql,params=[])=>db.prepare(sql).all(...params),()=>now,2);
  assert.deepEqual(result.report.issues,[]);
  assert.equal(result.events.length,5);
  assert.equal(marks(result.events,now).length,5);
  db.close();
});
