import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { advance, checked, hourlyBand, signal, settle, run, statements } from './scripts/near-watch.mjs';
import { nearPage } from './near-page.js';
const H=3600000, S=300000, t=Date.parse('2026-12-21T00:00Z');
const rows=(end,n=96,step=S)=>Array.from({length:n},(_,i)=>({t:end-(n-i)*step,
  o:100,c:100,h:105,l:95}));
const make=(end=t)=>({at:end,ref:100,width:.02,lo:96,hi:104,onTime:true,day:1,week:-1,trend:'Mixed',
  levels:[4,24].map(n=>({n,low:93,high:107,lower:98,upper:102}))});
const init=()=>advance(null,make(),rows(t),t+12000).state;
const next=(state,bar,end=state.at+S,f=state.forecast)=>{
  const bars=rows(end);
  Object.assign(bars.at(-1),bar);
  return advance(state,f,bars,end+12000);
};
const green={o:94,l:94,c:96,h:97}, red={o:106,l:103,c:104,h:106};

test('rejects gaps, bad prices, unfinished candles and conflicting hourly reads',()=>{
  const row=[t-S,99,102,98,100,2,t-1,200,2];
  assert.equal(checked([row],t,S,1)[0].c,100);
  for(const [i,v] of [[0,t],[1,0],[2,90],[3,101],[4,NaN],[5,0],[6,t],[8,0]]) {
    assert.throws(()=>checked([row.with(i,v)],t,S,1));
  }
  assert.throws(()=>checked([],t,S,1));
  assert.throws(()=>advance(null,{...make(),ref:99},rows(t),t),/conflict/);
  assert.throws(()=>advance(null,make(),rows(t-S),t),/stale/);
});

test('frozen coefficient order, cutoff, hour and weekend',()=>{
  const a=hourlyBand(rows(t,168,H),t);
  const x=Math.log(Math.log(105/95));
  assert.ok(Math.abs(a.width-Math.exp(.12971905038159268 + x*(.3258749596348832+.48129304858243904+.1529151201493289))) < 1e-12);
  const sun=t-23*H;
  assert.ok(Math.abs(hourlyBand(rows(sun,168,H),sun).width/a.width-Math.exp(-.23303299548279047-.0655197073007758))<1e-12);
  assert.throws(()=>hourlyBand(rows(t,167,H),t));
});

test('wait for a reclaim or rejection, then track the frozen midpoint and invalidation',()=>{
  const before=init();
  assert.equal(before.active,null);
  for (const bar of [{...green,l:95},{...green,c:99},{...green,h:106},{...red,c:106}]) {
    assert.equal(next(before,bar).state.active,null);
  }
  for(const [bar,sign] of [[green,1],[red,-1]]) {
    const {state,push}=next(before,bar);
    assert.equal(state.active.sign,sign);
    assert.match(push.message,/It fails if a 5-minute candle closes at or (under|over) /);
    const failed=next(state,{c:state.active.invalid});
    assert.match(failed.push.title,/Setup failed/);
    assert.equal(failed.state.active,null);
    assert.equal(next(failed.state,bar).state.active,null);
    assert.match(next(state,{c:100}).push.title,/Setup reached its mark/);
    const later=rows(state.at+H,12).map(b=>({...b,c:bar.c}));
    assert.equal(settle(state.active,later,state.at+H).status,'Expired');
    assert.equal(settle(state.active,[],state.at+H).status,'History gap');
  }
  assert.equal(signal({...green,t:t-S},before.ref,t),null);
});

test('non-extreme setups stay quiet, separate daily limits for price and setup pushes',()=>{
  const before=init();
  before.forecast.lo=90;
  const quiet=next(before,green);
  assert.ok(quiet.state.active);
  assert.equal(quiet.push,undefined);
  assert.equal(next(quiet.state,{c:100}).push,undefined);
  const hit=next(before,{l:92});
  assert.match(hit.push.title,/Touched 93\.000/);
  assert.equal(next(hit.state,{l:92}).push,undefined);
  before.sent=['setup1'];
  assert.equal(next(before,green).push,undefined);
});

test('phone wording is short, plain and true to where price is',()=>{
  const before=init(), first=(bar)=>{const b=rows(t); Object.assign(b.at(-1),bar); const f={...make(),ref:b.at(-1).c}; return advance(null,f,b,t+12000).push;};
  const calm=first({});
  assert.equal(calm.title,'NEAR | Daily watch');
  assert.equal(calm.priority,'low');
  assert.match(calm.message,/Watch for a dip under 95\.000 that closes back above it, or a rise over 105\.000 that closes back under it/);
  assert.match(calm.message,/low 93\.000, high 107\.000\. Each is reached about 1 day in 5/);
  // The reference is the previous four-hour candle, so price can already be past it.
  const past=(price)=>{const s=init(); return next({...s,active:null,sent:[]},{o:price,c:price,l:Math.min(price,92),h:Math.max(price,97)}).push.message;};
  assert.match(past(92.5),/Already under 95\.000\. Watch for a 5-minute candle that closes back above it/);
  assert.doesNotMatch(past(92.5),/Watch for a dip/);
  const up=next(before,green).push, down=next(before,red).push;
  assert.equal(up.title,'NEAR | Back above 95.000 after a dip');
  assert.equal(down.title,'NEAR | Back under 105.000 after a spike');
  assert.equal(up.priority,'default');
  assert.match(up.message,/528 alerts like this: 80 reached the mark, 279 failed first, 169 ran out of time/);
  const open=next(before,green).state, end=next(open,{c:94}).push;
  assert.match(end.message,/^The 00:05 UTC setup \(back above 95\.000\) ended at 00:10 UTC, price 94\.000/);
  for (const p of [calm,up,down,end,next(before,{l:92}).push]) {
    assert.ok(p.message.length<420,p.message);
    assert.doesNotMatch(p.message,/undefined|null|NaN|\bpp\b|\b5m\b|close band|[Mm]idpoint|[Ii]nvalid/);
  }
});

test('duplicate runs cannot double-count. Skipped and partial hours earn no credit',()=>{
  const before=init();
  assert.equal(advance(before,make(),rows(t),t),null);
  const hour=next(before,{},t+H,make(t+H));
  assert.deepEqual(hour.state.stats,{n:1,inside:1});
  assert.equal(next(before,{},t+2*H,make(t+2*H)).state.stats.n,0);
  before.forecast.onTime=false;
  assert.equal(next(before,{},t+H,make(t+H)).state.stats.n,0);
});

test('D1 statements are idempotent and hide stale readings from the page', async()=>{
  const db=new DatabaseSync(':memory:');
  for(const n of ['0067_live_quotes','0068_push_outbox','0071_watch_entry_observations']) db.exec(readFileSync(new URL('./migrations/'+n+'.sql',import.meta.url),'utf8'));
  db.exec('ALTER TABLE push_outbox ADD COLUMN dedupe_key TEXT; CREATE UNIQUE INDEX uq ON push_outbox(dedupe_key)');
  const output=next(init(),green), initial=advance(null,make(),rows(t),t);
  for(const x of [output,output,initial]) {
    for(const stmt of statements(x,x.state.at+12000)) db.prepare(stmt.sql).run(...stmt.params);
  }
  const pushes=db.prepare('SELECT * FROM push_outbox').all();
  assert.equal(pushes.length,1);
  assert.equal(Date.parse(pushes[0].expires_at),t+2*S);
  const wrapper={prepare:sql=>({bind:name=>({first:()=>db.prepare(sql).get(name)})})};
  const page=await nearPage(wrapper,t+S+30000);
  assert.match(page,/Low reclaimed/);
  assert.match(page,/96.000/);
  assert.doesNotMatch(page,/dedupe_key/);
  assert.doesNotMatch(await nearPage(wrapper,t+3*S),/Low reclaimed/);
  assert.match(await nearPage(wrapper,t),/Waiting for fresh/);
  db.close();
});

test('automated scanner caches the same forecast across five-minute ticks and refuses late output',async()=>{
  let now=t+12000, state, loads=[];
  const opts={clock:()=>now, read:async()=>state,
    write:async q=>{state=JSON.parse(q[0].params.at(-1))},
    load:async(step,end,n)=>{loads.push(n);return rows(end,n,step).map((b,i)=>({...b,c:step===H && (n-i)%2===0 ? 99 : 100}))}};
  assert.match((await run(opts)).push.title,/Daily watch/);
  now+=S;
  await run(opts);
  assert.deepEqual(loads,[8761,96,96]);
  now+=S+92000;
  await assert.rejects(run(opts),/too late/);
});

import {volatilityReference,scoreBand,trackScores} from './scripts/watch-scores.mjs';
import {midpoint} from './watch-profiles.js';
test('no type coercion, duplicate timestamps or partial hours in model features',()=>{
  const r=[t-S,'99','102','98','100',2,t-1,200,2];
  for(const [i,v] of [[1,true],[1,[99]],[5,'Infinity'],[2,'0x66'],[8,1.5],[8,'2']])
    assert.throws(()=>checked([r.with(i,v)],t,S,1));
  assert.throws(()=>checked([r],t+1,S,1));
  const history=rows(t,169,H);
  for(const bad of [history[40],{...history[41],t}])
    assert.throws(()=>hourlyBand(history.with(41,bad),t));
});
test('fixed reference survives exchange revisions and a delayed start has no anchor',()=>{
  const state=init();
  const bars=rows(t+S);
  bars[58].h=200;
  assert.deepEqual(advance(state,make(),bars,t+S).state.ref,state.ref);
  assert.equal(advance(null,{...make(),onTime:false},bars,t+S).state.anchor,null);
  assert.equal(midpoint(1.0025,3),'1.0025');
  const s=signal({t,o:.998,l:.997,h:1,c:1},{start:t,low:.999,high:1.007,mid:1.003},t+S);
  assert.equal(s.target,1.003);
  assert.equal(settle({...s,target:1.0030000000000001},[{t:t+S,c:1.003}],t+2*S).status,'Midpoint reached');
});
test('paired loss charges both tails, skips late issues and does not rescore reruns',()=>{
  const old={...make(),lo:100*Math.exp(-.01),hi:100*Math.exp(.01),baseline:{half:.01,regime:'regular'}};
  const f=make(t+H);
  const a=trackScores(null,old,f);
  assert.ok(Math.abs(a.loss-200)<1e-8 && Math.abs(a.naive-200)<1e-8);
  assert.deepEqual(trackScores(a,f,f),a);
  assert.equal(trackScores(a,{...f,onTime:false},make(t+2*H)).skipped,1);
  assert.equal(trackScores(a,f,make(t+4*H)).skipped,3);
  assert.equal(a.n,1);
  for(const sign of [-1,1]){
    const s=scoreBand(old,100*Math.exp(.02*sign));
    assert.equal(s.below,Number(sign<0));
    assert.equal(s.above,Number(sign>0));
    assert.ok(Math.abs(s.loss-1200)<1e-8);
  }
  const h=rows(t,169,H);
  assert.equal(volatilityReference(h.with(168,{...h[168],c:101})).regime,'busy');
  assert.equal(volatilityReference(h.with(2,{...h[2],c:101})).regime,'calm');
});
test('repair a corrupt cache without backdating, changing history or enabling phone delivery',async()=>{
  let now=t+12000,state,loads=[];
  const opts={clock:()=>now,read:async()=>state,
    write:async q=>{assert.equal(q.length,1);state=JSON.parse(q[0].params.at(-1))},
    load:async(step,end,n)=>{loads.push(n);return rows(end,n,step).map((b,i)=>({...b,c:step===H && (n-i)%2===0 ? 99 : 100}))}};
  await run(opts);
  state.forecast.lo=null;
  const page=()=>nearPage({prepare:()=>({bind:()=>({first:async()=>({body:JSON.stringify(state)})})})},now);
  assert.doesNotMatch(await page(),/Live close coverage/);
  now+=S;
  await run(opts);
  assert.deepEqual(loads,[8761,96,721,96]);
  assert.equal(state.forecast.onTime,false);
  assert.ok(state.forecast.lo>0);
  assert.match(await page(),/Late reading/);
  state.factors.values[2]=null;
  now=t+H+12000;
  await run(opts);
  assert.equal(loads.at(-2),8761);
  assert.equal(state.stats.n,0);
  assert.equal(state.audit.skipped,1);
  now+=H;
  await run(opts);
  assert.equal(state.audit.n,1);
  assert.equal(state.stats.n,1);
  now-=S;
  await assert.rejects(run(opts),/clock behind/);
});

test('one bounded retry uses the same range, never repeats a write or retries throttles and invalid candles',async ctx=>{
  let replies=[], calls=[], writes=0,now=t+S+12000;
  ctx.mock.method(globalThis,'fetch',async url=>{
    calls.push(url);
    const response=replies.shift();
    if(response==='timeout') throw new DOMException('timeout','TimeoutError');
    if(response==='late'){now+=36000;throw new DOMException('timeout','TimeoutError');}
    if(response===200) return Response.json(rows(t+S).map(b=>[b.t,b.o,b.h,b.l,b.c,5,b.t+S-1,500,2]));
    if(response==='empty') return Response.json([]);
    return new Response('',{status:response});
  });
  const scan=()=>run({clock:()=>now,read:async()=>init(),write:async()=>{writes++;}});
  replies=['timeout',200];
  await scan();
  assert.equal(writes,1);
  assert.equal(calls.length,2);
  assert.equal(calls[0],calls[1]);
  for(const [sequence,n] of [[[503,504,200],2],[[429,200],1],[[400,200],1],[['empty',200],1],[['late',200],1]]){
    calls=[];
    replies=sequence;
    await assert.rejects(scan());
    assert.equal(calls.length,n);
    assert.equal(writes,1);
  }
});

import {startCheck,checkNext} from './scripts/watch-confirmation.mjs';
import {entryCard,entryReplay} from './watch-entry.js';

test('the first follow-through candle controls both sides, with no second chance at clock or risk filters',()=>{
  for(const sign of [1,-1]){
    const setup={at:t+4*S,sign,target:100,invalid:100-sign*6};
    const seed=startCheck(setup,init().ref,sign===1?green:red,'calm');
    const bar={t:setup.at,c:100-sign*3.5};
    assert.equal(checkNext(seed,setup,bar).status,'observed');
    assert.equal(checkNext({...seed,quiet:false},setup,bar).status,'volatility');
    assert.equal(checkNext(seed,setup,{...bar,c:100-sign*2}).status,'distance');
    assert.equal(checkNext(seed,setup,{...bar,c:100-sign*5}).status,'no-follow');
    assert.equal(checkNext(seed,setup,{...bar,t:bar.t+S}).status,'gap');
    assert.equal(checkNext({...seed,at:t+2*S},{...setup,at:t+2*S},{...bar,t:t+2*S}).status,'clock');
  }
});
function triggerCheck(){
  const f={...make(),baseline:{half:.01,regime:'regular'}};
  const state=advance(null,f,rows(t+3*S),t+3*S).state;
  return next(state,green).state;
}
test('frozen paper decisions precede delayed marks and D1 duplicates cannot replace an observation',()=>{
  const start=triggerCheck(), decision=next(start,{c:96.5}).state;
  assert.equal(decision.confirmation.live.combined,true);
  assert.equal(start.confirmation.live.status,'waiting');
  assert.equal(decision.confirmation.live.marks.combined,undefined);
  const mark=next(decision,{c:97}).state;
  // next() replaces previously processed bars with 100, a revised close
  // that would have invented a midpoint hit before this delayed mark.
  assert.equal(mark.confirmation.live.marks.combined,97);
  const ended=next(mark,{c:100}).state;
  assert.equal(ended.confirmation.book.n,undefined);
  const scored=next(ended,{c:99}).state;
  const book=scored.confirmation.book;
  assert.equal(book.n,1);
  assert.ok(Math.abs(book.combined.net-((99/97-1)*10000-14))<1e-8);
  assert.equal(next(scored,{c:99}).state.confirmation.book.n,1);
  assert.equal(next(start,{c:94},start.at+2*S).state.confirmation.book.gaps,1);
  assert.equal(next(ended,{c:99},ended.at+2*S).state.confirmation.book.gaps,1);
  const early=next(start,{c:100}).state;
  const skipped=next(early,{c:99}).state.confirmation.book;
  assert.equal(skipped.n,1);
  assert.equal(skipped.combined,undefined);
  const db=new DatabaseSync(':memory:');
  for(const n of ['0067_live_quotes','0071_watch_entry_observations']) db.exec(readFileSync(new URL('./migrations/'+n+'.sql',import.meta.url),'utf8'));
  const save=state=>{for(const q of statements({state},state.at+12000)) db.prepare(q.sql).run(...q.params);};
  for(const state of [start,decision,next(start,{c:95.1}).state,mark,ended,scored,scored,start]) save(state);
  const events=db.prepare('SELECT phase,detail FROM watch_entry_observations ORDER BY observed_ms').all();
  assert.deepEqual(events.map(x=>x.phase),['start','decision','delayed','terminal','outcome']);
  assert.equal(JSON.parse(events[1].detail).combined,true);
  assert.equal(JSON.parse(events[4].detail).exit,99);
  db.close();
  assert.match(entryCard(start,'NEAR'),/00:25 UTC/);
  assert.match(entryCard(decision,'NEAR'),/No validated entry/);
  assert.match(entryCard(scored,'NEAR'),/1 \/ 1/);
});
test('all displayed entry results use the same five-minute delay as the forward comparison',()=>{
  const lines=readFileSync(new URL('./docs/entry-results.csv',import.meta.url),'utf8').trim().split('\n').slice(1);
  for(const [sym,evidence] of Object.entries(entryReplay)){
    const row=lines.find(line=>line.startsWith('filtered,2026,'+sym+',5,combined,')).split(',');
    assert.deepEqual(evidence,[+row[5],+row[6],+row[9]]);
  }
});
