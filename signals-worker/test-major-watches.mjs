import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as BTC from './scripts/btc-watch.mjs';
import * as ETH from './scripts/eth-watch.mjs';
import * as XLM from './scripts/xlm-watch.mjs';
import * as NEAR from './scripts/near-watch.mjs';
import {profiles} from './watch-profiles.js';
import {watchPage} from './near-page.js';
import worker from './worker.js';

const H=3600000, S=300000, at=Date.parse('2026-12-21T00:00Z');
const coins={BTC,ETH,XLM,NEAR};
function bars(step,end,n){
  return Array.from({length:n},(_,i)=>({t:end-(n-i)*step,
    l:980,h:1020,o:1000,c:step===H && (n-i)%2===0 ? 990 : 1000,volume:2+i%24}));
}
async function scan(symbol,prev=null,now=at,load=bars){
  const writes=[];
  const output=await coins[symbol].run({loud:true,clock:()=>now+28000,read:async()=>prev,
    write:async rows=>writes.push(...rows),load});
  return {output,writes};
}
const view=state=>({prepare:()=>({bind:()=>({first:async()=>({body:JSON.stringify(state)})})})});
for(const [symbol,other,precision,alerts,hit] of [['BTC','ETH',1,433,56],['ETH','BTC',2,541,68]]){
  test(symbol+' requests the right peers and can lose one without using an older price',async()=>{
    const seen=[];
    const {output:{state,push}}=await scan(symbol,null,at,async(step,end,n,peer)=>{
      if(peer) seen.push(peer);
      if(peer==='SOL') throw Error('missing');
      return bars(step,end,n);
    });
    assert.deepEqual(seen,[other,'SOL']);
    assert.equal(state.symbol,symbol);
    assert.ok(push.message.includes('Now '+(1000).toFixed(precision)+' on Binance futures'));
    assert.ok(push.message.includes('level with '+other));
    assert.ok(!push.message.includes('SOL'));
    const page=await watchPage(view(state),symbol,at+S);
    assert.ok(page.includes(symbol+' vs SOL</th><td>Unavailable'));
    assert.ok(page.includes('Study '+symbol));
    assert.ok(page.includes(alerts+' simulated phone alerts, '+hit));
    await assert.rejects(scan(other,state,at+S),/Wrong watch state/);
    assert.match(await watchPage(view(state),other,at+S),/Waiting for fresh/);
    assert.doesNotMatch(await watchPage(view(state),symbol,at+390000),/id="practice"/);
  });
  test(symbol+' emits its own evidence, fixed levels and expiry on a qualifying sweep',async()=>{
    const {output:{state}}=await scan(symbol);
    state.forecast.lo=970;
    const series=bars(S,at+S,96);
    Object.assign(series.at(-1),{o:975,l:970,h:986,c:982});
    const {push,state:next}=coins[symbol].advance(state,state.forecast,series,at+S+28000);
    assert.ok(push.title.startsWith(symbol+' |'));
    assert.ok(push.message.includes(alerts+' alerts like this: '+hit+' reached'));
    assert.ok(push.message.includes((970).toFixed(precision)));
    assert.equal(next.active.target,1000);
    assert.equal(next.active.until,at+S+H);
    assert.equal(profiles[symbol].expired+profiles[symbol].invalid+hit,alerts);
  });
}
test('four independent market rows and pushes on the same candle, no duplicate pushes on retry',async()=>{
  const db=new DatabaseSync(':memory:');
  for(const n of ['0067_live_quotes','0068_push_outbox','0071_watch_entry_observations']) db.exec(readFileSync(new URL('./migrations/'+n+'.sql',import.meta.url),'utf8'));
  db.exec('ALTER TABLE push_outbox ADD COLUMN dedupe_key TEXT; CREATE UNIQUE INDEX uq ON push_outbox(dedupe_key)');
  for (const sym of Object.keys(coins)){
    const {writes}=await scan(sym);
    for(const q of [...writes,...writes]) db.prepare(q.sql).run(...q.params);
    const msg=JSON.parse(db.prepare('SELECT body FROM push_outbox WHERE dedupe_key=?').get(sym.toLowerCase()+':'+new Date(at).toISOString()).body);
    assert.equal(msg.click,'https://frontiercapitalsignals.com/signals/'+sym.toLowerCase());
  }
  for(const table of ['push_outbox','live_quotes']) assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,4);
  db.close();
});
test('public Worker routes load the correct coin, with separate browser practice histories',async t=>{
  const memory=new Map(), now=at+S;
  t.mock.method(Date,'now',()=>now+28000);
  for(const sym of ['BTC','ETH','XLM','NEAR']){
    const slug=sym.toLowerCase();
    const {output:{state}}=await scan(sym,null,now);
    const env={FCS_DB:{prepare:()=>({bind:key=>{
      assert.equal(key,slug+'-watch');
      return {first:()=>({body:JSON.stringify(state)})};
    }})}};
    const res=await worker.fetch(new Request('https://frontiercapitalsignals.com/signals/'+slug),env,{});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const page=await res.text();
    assert.ok(page.includes(sym+' / USDT'));
    if(sym==='NEAR'){ assert.doesNotMatch(page,/id="practice"/); continue; }
    const script=page.match(/<script>\(function\(\)\{[\s\S]*?<\/script>/)[0];
    const btn={dataset:{side:'1'}},fields={reason:{value:'2',options:[]},feedback:{},report:{},clear:{}};
    runInNewContext(script.slice(8,-9),{localStorage:{getItem:k=>memory.get(k),setItem:(k,v)=>memory.set(k,v)},
      document:{getElementById:id=>fields[id],querySelectorAll:()=>[btn]},Date:{now:()=>state.forecast.at+50000},setTimeout:()=>{}});
    btn.onclick();
    assert.equal(JSON.parse(memory.get('fcs.'+slug+'.practice.v1'))[0].reason,2);
  }
  assert.equal(memory.size,3);
});

import {calibration} from './watch-calibration.js';
test('all displayed hour cautions and coverage match the paired bootstrap report', async()=>{
  const rows=readFileSync(new URL('./docs/watch-coverage.csv',import.meta.url),'utf8').trim().split('\n').slice(1);
  assert.equal(rows.length,124);
  for (const [symbol,profile] of Object.entries(profiles)){
    const coin=rows.map(row=>row.split(',')).filter(r=>r[0]===symbol);
    assert.equal(Math.round(+coin[0][4]*16776/100),profile.inside);
    const hourly=coin.filter(r=>r[1].endsWith(' UTC'));
    assert.equal(hourly.length,24);
    assert.deepEqual(hourly.map(r=>Number(Number(r[4]).toFixed(1))),calibration[symbol].hours);
    assert.deepEqual(hourly.filter(r=>r[7]==='True').map(r=>parseInt(r[1])),calibration[symbol].flagged);
    const now=at+14*H, {output:{state}}=await scan(symbol,null,now);
    const page=await watchPage(view(state),symbol,now+30000);
    assert.equal(page.includes('More misses than expected'),['BTC','XLM'].includes(symbol));
    assert.ok(page.includes('699 days'));
  }
});
