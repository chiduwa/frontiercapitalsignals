// Run from signals-worker with node --test. The earlier candles qualify.
// A later observation in another relay batch shows a rebound before evaluation.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const w=await import(pathToFileURL(process.cwd()+'/worker.js'));
test('an older low must not trigger Buy watch after a demonstrably newer rebound',async()=>{
  const day='2026-12-23', start=Date.parse(day), now=start+5*60_000+5000;
  const iso=ms=>new Date(ms).toISOString();
  const zones={date:day,bySymbol:{XLM:{open:100,top:106,bottom:95,downLog:0.05,medianDownPct:3,source:'binance-spot',volumeNorms:Array.from({length:24},()=>({day:1e6,hour:1e5}))}}};
  const data={'spot-bars':{observed_at:iso(start+90000),body:JSON.stringify({bars:{XLM:[[start,93.9,94,3000000,50]]}})}};
  const run=async price=>{
    data['spot-quotes']={observed_at:iso(now),body:JSON.stringify({quotes:{XLM:[price,0,now-1000]}})};
    const db={prepare:()=>({bind:name=>({first:async()=>data[name]})})};
    const q=await w.relayedDayZoneQuotes({FCS_DB:db},zones,iso(now));
    return w.dueDayZoneAlerts(zones,{},iso(now),{},q).map(x=>[x.symbol,x.price]);
  };
  const stillLow=await run(94), rebounded=await run(100);
  console.log({stillLow,rebounded});
  assert.deepEqual(stillLow,[['XLM',94]]);
  assert.deepEqual(rebounded,[]);
});
test('a missing weekly endpoint cannot silently shift back one day',async()=>{
  const {loadMarketReturn}=await import(pathToFileURL(process.cwd()+'/scripts/archive.mjs'));
  const series=(symbol,dates)=>dates.map(d=>({symbol,date:'2026-12-'+d,close:d===18?100:d===25?110:99}));
  const total=series('MCAP:TOTAL',[16,17,19,20,21,22,23,24,25]), broad=series('MCAP:BROAD',[17,18,19,20,21,22,23,24,25]);
  async function run(rows) {
    const save=globalThis.fetch;
    globalThis.fetch=async()=>Response.json({success:true,result:[{success:true,results:rows}]});
    try {return await loadMarketReturn({CLOUDFLARE_API_TOKEN:'t',CLOUDFLARE_ACCOUNT_ID:'a',FCS_D1_DATABASE_ID:'d'},Date.parse('2026-12-25T09:00:00Z'))}
    finally {globalThis.fetch=save}
  }
  const missing=await run(total), fallback=await run([...broad,...total]);
  console.log({missing,fallback});
  assert.ok(missing?.chg7d==null);
  assert.ok(Math.abs(fallback.chg7d-10)<1e-8);
});
