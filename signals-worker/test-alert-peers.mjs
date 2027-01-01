import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { peerSnapshot,peerLines,peerReading,peerPicks } from './scripts/alert-peers.mjs';
import { COINS,runLevels } from './scripts/levels-watch.mjs';
const step=300000, now=Date.parse('2027-01-02T00:08:00Z'), end=now-180000;
const rows=(stop=end)=>Array.from({length:289},(_,i)=>{
  const t=stop-(289-i)*step;
  return [t,100,104,96,100,1,t+step-1,200,3];
});
const opts={now,coins:COINS,hits:[{coin:'ARB',side:'sell'},{coin:'NEAR',side:'buy'}],touched:{}};
test('strict 4h and 24h, flat and mixed are not selected',()=>{
  const r=rows();
  for (const [last,expected] of [[99,-1],[100,0],[101,1]]) {
    r.at(-1)[4]=last;assert.equal(peerReading(r,end).trend,expected);
  }
  r[0][4]=102;assert.equal(peerReading(r,end).trend,0);
});
test('reject missing, stale, unfinished, malformed, duplicate and misaligned',()=>{
  for(const f of [r=>r.pop(),r=>r.at(-1)[6]++,r=>r[1]=r[2],r=>r[8][4]=true,r=>r[99][4]='NaN',r=>r[0][3]=101]){
    const r=rows();f(r);assert.throws(()=>peerReading(r,end));
  }
});
test('one batch excludes triggers and names an open setup ahead of a larger move',async()=>{
  const x=await peerSnapshot({...opts,read:async(c,t)=>{
    assert.equal(t,end);
    const r=rows(t);
    if(c==='BTC') r.at(-1).splice(1,4,104,105,102,103);
    if(c==='ETH') r.at(-1).splice(1,4,96,98,95,97);
    if(c==='XRP') throw Error('unavailable');
    return r;
  }});
  assert.equal(x.readings.BTC.setup,-1);assert.equal(x.readings.ETH.setup,1);
  assert.deepEqual(x.missing,['XRP']);assert.equal(x.readings.ARB,undefined);assert.equal(x.readings.NEAR,undefined);
  const str=peerLines(x).join('\n');
  assert.match(str,/Weakest of 6 other coins now:\nBTC \+3\.00% over 24h, \+3\.00% over 4h, bearish setup since 00:05 UTC\.\nETH -3\.00% over 24h, -3\.00% over 4h\.\n/);
  assert.match(str,/Strongest of 6 other coins now:\nETH -3\.00% .*bullish setup since 00:05 UTC\.\nBTC \+3\.00% over 24h, \+3\.00% over 4h\.\n/);
  assert.match(str,/named coins moved no further than the rest/);
  assert.doesNotMatch(str,/rejection|reclaim/i);
  assert.doesNotMatch(str,/\b(buy|sell|short|long)\b/i);
});
test('every alert gets names, strict cutoff, hard timeout, no fake none',async()=>{
  const read=async()=>new Promise(()=>{});
  const x=await peerSnapshot({...opts,now:end,touched:{BTC:{sell:1},ETH:{sell:2}},read,timeout:10});
  assert.equal(x.end,end-step);assert.deepEqual(x.sides,['sell','buy']);assert.equal(x.missing.length,7);
  const str=peerLines(x).join('\n');
  assert.match(str,/Unavailable/);assert.match(str,/High alert 3 of the UTC day/);
  assert.doesNotMatch(str,/Weakest|Strongest|None of|past alerts|Watching/);
});
test('at most two names, furthest over 24h first, and it says so when none qualify',()=>{
  const r=(h4,h24,setup,since)=>({h4,h24,trend:Math.sign(h4)===Math.sign(h24)?Math.sign(h4):0,...(setup?{setup,since}:{})});
  const rows=Object.entries({BTC:r(-1,-2),ETH:r(-1,-4),SOL:r(-1,-3),XRP:r(1,-9),XLM:r(1,2)});
  assert.deepEqual(peerPicks(rows,'sell').picks.map(x=>x[0]),['ETH','SOL']);
  assert.deepEqual(peerPicks(rows,'buy'),{clear:true,picks:[rows[4]]});
  const x={end,sides:['sell'],order:{sell:3},missing:[],readings:{BTC:r(1,2),ETH:r(-1,.4),SOL:r(1,3),XRP:r(1,5),XLM:r(1,6)}};
  const str=peerLines(x).join('\n');
  assert.match(str,/None of 5 other coins is down over both 4h and 24h\. Lowest over 24h:\nETH \+0\.40% over 24h, -1\.00% over 4h\.\nBTC /);
  assert.doesNotMatch(str,/Weakest|Watching|setup/);
});
test('existing push stays single, retry after failure, records first and second batches, dry run stays dry',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'fcs-peer-'));
 t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
 const day='2027-01-02',cards=Object.fromEntries(COINS.map(c=>[c,{ref:100,ladder:{sell80:105,buy20:95}}]));
 writeFileSync(join(dataDir,'state.json'), JSON.stringify({cards,cardsDay:day,cardDay:day,touched:{}}));
 let target='BTC',calls=0;
 const fetchJson=async url=>{const r=rows(end+step).slice(-2);if(url.includes(target+'USDT'))r[1][2]=106;return r};
 const args={dataDir,now,clock:()=>now+500,fetchJson,peers:async()=>{calls++;const z=rows();z.at(-1)[4]=99;return z}};
 const msgs=[],post=async m=>msgs.push(m);
 await runLevels({...args,post:null});assert.equal(calls,0);
 await runLevels({...args,post:async()=>{throw Error('offline')}});
 await runLevels({...args,post});await runLevels({...args,post});
 assert.equal(msgs.length,1);assert.match(msgs[0].message,/Research only/);
 target='XLM';await runLevels({...args,post});
 assert.equal(msgs.length,2);assert.match(msgs[1].message,/Second high/);
 const logs=readFileSync(join(dataDir,'touches-2027-01.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(logs.map(l=>l.pushed),[false,true,true]);
 assert.equal(logs[1].attached,true);assert.equal(logs[2].peers.order.sell,2);
});
