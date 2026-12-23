// Run from signals-worker: node --test /path/to/feed-regressions.mjs
// Offline. Assertions describe desired behavior. No accounts or external services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const here = pathToFileURL(process.cwd() + '/');
const w = await import(new URL('worker.js', here));
const a = await import(new URL('scripts/archive.mjs', here));
const checks = await import(new URL('scripts/model-inputs.mjs', here));
const now = Date.parse('2026-12-23T18:05:05Z'), iso = new Date(now).toISOString();
const env = {CLOUDFLARE_API_TOKEN:'t',CLOUDFLARE_ACCOUNT_ID:'a',FCS_D1_DATABASE_ID:'d'};
async function rowsFor(rows, action) {
  const save = globalThis.fetch;
  globalThis.fetch = async () => Response.json({success:true,result:[{success:true,results:rows}]});
  try {return await action(env)} finally {globalThis.fetch = save}
}
test('Friday data cannot clear a Wednesday check after two missing sessions', async () => {
  const r = await checks.checkModelInputs({}, {nowMs:now, sessions:async()=>[Date.parse('2026-12-18T14:30:00Z')/1000], symbols:Array.from({length:290},(_,i)=>'S'+i),
    query:async (_,sql,p)=>p?[{n:p.length-1-(p[1]==='S0'?3:0)}]:[{newest:'2026-12-22'}]});
  console.log('stock audit',r.stocks,r.problems);
  assert.ok(r.problems.length);
});
test('a week is seven dates apart even after a missing day', async () => {
  const rows=[14,15,16,17,18,19,20,22].map((d,i)=>({symbol:'MCAP:TOTAL',date:'2026-12-'+d,close:[100,125,124,123,122,121,120,110][i]}));
  const result=await rowsFor(rows, e=>a.loadMarketReturn(e,now));
  console.log('market',result);
  if(result?.chg7d!=null) assert.ok(Math.abs(result.chg7d+12)<1e-8);
  assert.ok(result?.chg24h==null);
});
test('a future-dated leader cannot reach the scorer',async()=>{
  const result=await rowsFor([{symbol:'QQQ',date:'2027-01-02',close:101}],e=>a.loadRecentBars(e,['QQQ'],15,{nowMs:now}));
  assert.equal(result.QQQ,undefined);
});
test('a coin changing IDs intraday cannot inherit an earlier coin’s range',()=>{
  const live=(id,price,at)=>({crypto:{AERO:{id,price,at}}});
  const board={generated_at:new Date(now-60000).toISOString(),crypto:{breakout:[{symbol:'AERO',id:'replacement',price:11}]},
    highAccuracy:[{symbol:'AERO',asset_class:'crypto'}],dailyRange:{AERO:{samples:365,medianPct:4,p80Pct:6}}};
  const old=w.updateSessionExtremes(null,live('original',10,now-300000),new Date(now-300000).toISOString());
  const tick=live('replacement',11,now);
  const oldRead=w.attachDayRange(board,tick,old).dayRange?.['crypto|AERO'];
  const session=w.updateSessionExtremes(old,tick,iso);
  const after=w.attachDayRange(board,tick,session).dayRange?.['crypto|AERO'];
  console.log('before/after cron',oldRead?.movePct,after?.movePct,after?.state);
  assert.ok(!oldRead && (!after || after.movePct===0));
});
test('a fresh relay envelope cannot make a stale XLM tick veto fresh bars', async () => {
  const start=Date.parse('2026-12-23');
  const zones={date:iso.slice(0,10),bySymbol:{XLM:{open:100,top:106,bottom:95,medianDownPct:3,downLog:0.05,source:'binance-spot',volumeNorms:Array.from({length:24},()=>({day:1e6,hour:1e5}))}}};
  const bars=[]; for(let t=start;t<=now;t+=300000) bars.push([t,93.9,94,1000000,50]);
  const run=async quotes=>{
    const db={prepare:()=>({bind:name=>({first:async()=>({observed_at:iso,body:JSON.stringify(name==='spot-bars'?{bars:{XLM:bars}}:{quotes})})})})};
    const q=await w.relayedDayZoneQuotes({FCS_DB:db},zones,iso);
    return w.dueDayZoneAlerts(zones,{},iso,{},q).map(x=>x.symbol);
  };
  const clean=await run({}), old=await run({XLM:[100,0,now-3600000]});
  console.log('XLM without/with old tick',clean,old);
  assert.deepEqual(clean,['XLM']); assert.deepEqual(old,clean);
});
test('a late daily job can recover a proven previous close while today is open and blank',async()=>{
  const seconds = day=>Date.parse('2026-12-'+day+'T14:30:00Z')/1000;
  const r={timestamp:[seconds(21),seconds(22),seconds(23)],meta:{exchangeTimezoneName:'America/New_York',instrumentType:'EQUITY',regularMarketTime:now/1000,regularMarketPrice:102},indicators:{quote:[{close:[99,null,null],high:[101,104,104],low:[98,99,97]}]}};
  const oneDay=async()=>({timestamp:[seconds(23)],meta:{exchangeTimezoneName:'America/New_York',chartPreviousClose:101}});
  const closes=await w.yahooCloses(r,{final:true,oneDay});
  console.log('two blanks',closes);
  assert.deepEqual(closes,[99,101,null]);
});
test('a provider lag cannot replace a newer same-ID tick when both still qualify',async()=>{
  const ms=Date.now();
  const previous={crypto:{XLM:{price:101,at:ms-60000,id:'stellar'}}};
  const cached={generated_at:new Date(ms-3600000).toISOString(),binanceSpotSymbols:['XLM'],crypto:{favorites:[{id:'stellar',price:99,symbol:'XLM'}]}};
  const db={prepare:()=>({bind:()=>({first:async()=>({observed_at:new Date(ms).toISOString(),body:JSON.stringify({quotes:{XLM:[100,0,ms-240000]}})})})})};
  const save=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error('offline')};
  try {
    const layer=await w.buildLivePrices({FCS_DB:db},cached,{previous});
    console.log('tick age in seconds before/after',60,(ms-layer.crypto.XLM.at)/1000);
    assert.equal(layer.crypto.XLM.at,previous.crypto.XLM.at);
  } finally {globalThis.fetch=save}
});
