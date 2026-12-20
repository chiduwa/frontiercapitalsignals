import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {TRACKED, DAY, cmcBars, describeBars, rangeState, liveContext, marketHours, sameWeekday, normalizeMarkets} from './scripts/range-context.mjs';
import {collectRangeContext, digest} from './scripts/range-context-io.mjs';

const end = Date.parse('2026-11-30T00:00:00Z');
const now = end + 13*3600000;
const iso = t => new Date(t).toISOString();
function history(symbol = 'ETH') {
  const quotes = Array.from({length:364},(_,i) => {
    const t = end - (364-i)*DAY, close = 100 + Math.sin(i/3);
    return {timeOpen:iso(t),timeClose:iso(t+DAY-1),quote:{
      open:close,high:close*1.02,low:close*0.98,close,volume:100+new Date(t).getUTCDay()*100
    }};
  });
  return {data:{symbol,id:TRACKED[symbol][0],quotes}};
}
test('completed CMC sessions require the right ID, a full consecutive fixed window and usable prices', () => {
  const b=history(), rows=cmcBars(b,'ETH',end);
  assert.equal(rows.length,364);
  assert.equal(describeBars(rows).volumeRatio,1);
  assert.equal(cmcBars(b,'BTC',end),null);
  b.data.quotes[23].timeClose=iso(end);
  assert.equal(cmcBars(b,'ETH',end),null);
  const c=history(); c.data.quotes.splice(4,1);
  assert.equal(cmcBars(c,'ETH',end),null);
  const d=history();d.data.quotes[0].quote.high=1;
  assert.equal(cmcBars(d,'ETH',end),null);
});
test('label boundaries and absent vote do not invent a prediction', () => {
  assert.equal(rangeState(25,1.2),'Choppy');assert.equal(rangeState(25,.8),'Tight');
  assert.equal(rangeState(25.001,1.2),'Wide');assert.equal(rangeState(26,.8),'Normal');
  assert.equal(liveContext(null),null);
  assert.deepEqual(liveContext({change7d:-5.5,obvSlope:0.6},0).nearCutoffs,['7d change','OBV slope']);
  assert.deepEqual(liveContext({change7d:null,obvSlope:null},null).nearCutoffs,[]);
});
test('volume compares exactly four matching past weekday-hour observations', () => {
  const rows=[4,3,2,1,0].map((w,i)=>[iso(now-w*7*DAY),[48,74,66,54,58.6][i],123,55]);
  assert.equal(sameWeekday(rows,now).medianVolume,60);
  assert.equal(sameWeekday(rows.slice(1),now).ratio,null);
  assert.equal(sameWeekday(rows,now+4*3600000),null);
  const api={data:{quotes:rows.map(([timestamp,vol,cap])=>({timestamp,quote:[{name:'USD',totalVolume24H:vol,totalMarketCap:cap}]}))}};
  assert.equal(marketHours(api,now).length,5);
  api.data.quotes.push(api.data.quotes[0]);
  assert.throws(()=>marketHours(api,now),/Duplicate/);
});
test('source timestamps survive; missing markets and future or stale observations are identified',()=>{
  const rows=normalizeMarkets({cg:{updated_at:iso(now-DAY),volume_24h:40},
    paprika:{last_updated:(now+DAY)/1000, volume_24h_usd:10},
    dex:{totalDataChart:[[end/1000,900],[(end-DAY)/1000,200]]}},now);
  assert.equal(rows[0].status,'unavailable');assert.equal(rows[1].status,'stale');
  assert.equal(rows[2].status,'unavailable');assert.equal(rows[3].dexVolume24h,200);
  assert.equal(rows[3].asOf,iso(end-1));
});
test('archive supports an exact replay, reuses complete daily inputs and retries missing assets', async () => {
  const storeData=new Map();
  const store={read:async k=>storeData.get(k),write:async(k,bytes)=>storeData.set(k,JSON.parse(gunzipSync(bytes)))};
  let down=true, dailyCalls=0;
  const get=async url=>{
    if (!url.includes('/cryptocurrency/historical')) return {};
    dailyCalls++;
    const id=Number(new URL(url).searchParams.get('id'));
    const symbol=Object.keys(TRACKED).find(s=>TRACKED[s][0]===id);
    if(down && symbol==='ETH') throw Error('upstream offline');
    return history(symbol);
  };
  const liveInputs={ethereum:{symbol:'ETH',asOf:iso(now),change7d:-3,obvSlope:-1,historySource:'binance-daily',closes:[1,2],volumes:[4,5]}};
  const votes=[{asset_class:'crypto',symbol:'ETH',technique_id:'accum',dir:-1}];
  const build=previous=>collectRangeContext({asOf:iso(now),store,get,liveInputs,votes,previous});
  const one=await build();
  assert.equal(one.assets.find(a=>a.symbol==='ETH').status,'unavailable');
  assert.equal(one.assets.find(a=>a.symbol==='ETH').live.vote,-1);
  down=false;
  const two=await build(one),three=await build(two);
  assert.equal(dailyCalls,9);assert.deepEqual(three,two);
  assert.equal(three.assets.every(a=>a.status==='available'),true);
  const stored=storeData.get(two.archive.runKey);
  assert.equal(digest(JSON.stringify(stored)),two.archive.runHash);
  assert.equal(digest(JSON.stringify(storeData.get(stored.dailyKey))),stored.dailyHash);
  assert.deepEqual(stored.liveInputs,liveInputs);
});

test('lake import is repeatable, checks the two hashes, and rejects a changed dependency', async t => {
  const {mkdtemp, readFile, writeFile, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {gzipSync} = await import('node:zlib');
  const {importArchive} = await import('./scripts/import-range-archive.mjs');
  const root = await mkdtemp(join(tmpdir(),'fcs-range-lake-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const artifact = join(root,'bundle.gz');
  const daily = {through:'2026-11-29', observations:{}};
  const dailyHash = digest(JSON.stringify(daily));
  const run = {version:1,asOf:iso(now),dailyHash,dailyKey:'range/v1/daily/'+daily.through+'/'+dailyHash};
  const runHash = digest(JSON.stringify(run));
  const bundle = {version:1,daily,run,dailyHash,runHash};
  await writeFile(artifact,gzipSync(JSON.stringify(bundle)));
  const [a,b] = await Promise.all([importArchive(artifact,root),importArchive(artifact,root)]);
  assert.equal(a,b);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(a))),run);
  bundle.daily.through='2026-11-28';
  await writeFile(artifact,gzipSync(JSON.stringify(bundle)));
  await assert.rejects(importArchive(artifact,root),/manifest/);
});

import { dailyBars, measure, collectCloses, historyPanel, skillDifference } from './scripts/closing-times.mjs';

function dailyFixture(offset=0) {
  return Array.from({length:450}, (_,i)=>{
    const start=end+(i-449)*DAY+offset*3600000;
    return [start,100,110,90,94,5,start+DAY-1];
  });
}
test('close study ignores partial candles, rejects stale, misaligned and bad bars',()=>{
  const a=dailyFixture();
  a.at(-1)[2]=100000;
  const d=dailyBars(a,end,0);
  assert.equal(d.length,449);
  assert.equal(d.at(-1).h,110);
  assert.throws(()=>dailyBars(a.slice(0,-2),end,0));
  assert.throws(()=>dailyBars(a,end,1));
  assert.throws(()=>dailyBars([...a,a[20]],end,0));
  a[50][4]=89;
  assert.throws(()=>dailyBars(a,end,0));
});
test('range, delayed net expectancy and base use only mature, contiguous samples',()=>{
  const rows=dailyBars(dailyFixture(),end,0);
  const delayed=dailyBars(dailyFixture(1),end,1);
  const r=measure(rows,delayed,7);
  assert.equal(r.count,60);
  assert.ok(Math.abs(r.high-(110/94-1)*100)<1e-6);
  assert.equal(r.stats.events,365);
  assert.equal(r.stats.hit,0);
  assert.ok(Math.abs(r.stats.ev+.2)<1e-8);
  assert.equal(measure(rows,null,1).stats,null);
  assert.equal(measure(rows.filter((_,i)=>i!==430),delayed,7).count,52);
  // A near-low close yesterday cannot consume tomorrow's 01 UTC exit.
  delayed.at(-1).o=200;
  assert.ok(Math.abs(measure(rows,delayed,1).stats.ev-(100/365-.2))<1e-8);
  assert.equal(skillDifference(rows,rows,3).gain,0);
});
test('per-day cache, budget, missing feeds and frozen evidence stay separate',async()=>{
  let calls=0;
  const get=async url=>{
    calls++;
    if(!url.includes('BTCUSDT')) throw new Error('test outage');
    const off=Number(new URL(url).searchParams.get('timeZone'));
    return dailyFixture((24-off)%24);
  };
  const study=await collectCloses({asOf:iso(now),get});
  assert.equal(study.assets.length,35);
  assert.equal(study.assets[0].position,20);
  assert.equal(study.assets[1].position,null);
  assert.equal(study.assets[1].periods[0].history.days,1);
  assert.ok(study.assets.every(a=>a.periods.length===3));
  assert.equal(historyPanel.BTC.length,3);
  assert.ok(calls>0);
  const replay=await collectCloses({asOf:iso(now),previous:study,get:async url=>{
    assert.ok(!url.includes('BTCUSDT')); return get(url);
  }});
  assert.deepEqual(replay.assets[0],study.assets[0]);
  const next=await collectCloses({asOf:iso(now+2*DAY),previous:study,get});
  assert.equal(next.assets[0].position,null);
});

test('a short listing cannot use its opening stub as a full day',async()=>{
  const get=async url=>{
    if(!url.includes('MARSCOINUSDT')) throw Error('fixture only');
    const off=Number(new URL(url).searchParams.get('timeZone'));
    const raw=dailyFixture((24-off)%24).slice(-108);
    raw[0][4]=99; // first day opened after midnight
    return raw;
  };
  const study=await collectCloses({asOf:iso(now),get});
  const stats=study.assets.find(a=>a.symbol==='MARSCOIN').periods[0].live.stats;
  assert.equal(stats.events,stats.baseN);
});

test('short-history HYPE and PIEVERSE use named current spot sources and remain range only',async()=>{
  const get=async url=>{
    if(url.includes('HYPEUSDT') && url.includes('data-api.binance.vision')) return dailyFixture().slice(-84);
    if(url.includes('api.kucoin.com')) return {data:dailyFixture().slice(-180).reverse().map(([t,o,h,l,c])=>[t/1000,o,c,h,l])};
    throw Error('fixture only');
  };
  const study=await collectCloses({asOf:iso(now),get});
  for(const [sym,label] of [['HYPE','Binance spot'],['PIEVERSE','KuCoin spot']]){
    const a=study.assets.find(a=>a.symbol===sym);
    assert.equal(a.market,label);
    assert.equal(a.position,20);
    assert.ok(a.complete && a.periods.every(p=>p.live.stats===null && p.live.count===60));
  }
});
