import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { peerSnapshot,peerLines,peerReading } from './scripts/alert-peers.mjs';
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
test('one batch excludes triggers, keeps muted detector states in the record only',async()=>{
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
  assert.match(str,/Down over both 4h and 24h .*ETH/);assert.match(str,/Up over both 4h and 24h .*BTC/);
  assert.doesNotMatch(str,/rejection|reclaim/i);
  assert.doesNotMatch(str,/\b(buy|sell|short|long)\b/i);
});
test('first two batches per direction, strict cutoff, hard timeout, no fake none',async()=>{
  let calls=0;
  const read=async()=>{calls++;return new Promise(()=>{})};
  assert.equal(await peerSnapshot({...opts,touched:{BTC:{buy:1,sell:1},XRP:{buy:2,sell:2}},read}),null);assert.equal(calls,0);
  const x=await peerSnapshot({...opts,now:end,touched:{BTC:{sell:1},ETH:{sell:2}},read,timeout:10});
  assert.equal(x.end,end-step);assert.deepEqual(x.sides,['buy']);assert.equal(x.missing.length,7);
  assert.match(peerLines(x).join(' '),/Unavailable/);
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
