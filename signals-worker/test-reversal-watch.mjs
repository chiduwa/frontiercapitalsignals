import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {COINS,runLevels,peerMode} from './scripts/levels-watch.mjs';
import {register,newBook,monitor,advance,sequence,closeBefore} from './scripts/reversal-watch.mjs';

const minute=60000,step=5*minute,base=Date.parse('2027-01-01T23:55Z');
function event({side='sell',batch=1,trigger='BTC',at=base}={}) {
  const book=newBook();
  register(book,{hits:[{coin:trigger,side}],order:{[side]:batch},started:at-120000,accepted:at-118000,coins:COINS});
  return book.tracks[0];
}
function candles(end,price=()=>100,n=160) {
  return Array.from({length:n},(_,i)=>{
    const t=end-(n-i)*step,c=price((t+step-base)/step);
    return [t,100,Math.max(c,100),Math.min(c,100),c,1,t+step-1,120,10,0,30];
  });
}
function make(end,fn=(k)=>k>0?99:100) {
  return Object.fromEntries(COINS.map((c,j)=>[c,candles(end,k=>fn(k,j))]));
}
async function tick(book,cutoff,data=make(cutoff),overrides={}) {
  const sent=[],log=[];
  const now=cutoff+3*minute;
  await monitor({book,now,clock:()=>now,cache:data,read:async(c)=>data[c],post:async x=>sent.push(x),save:()=>{},record:x=>log.push(x),...overrides});
  return {sent,log};
}

test('default release, record-only option, emergency off and grouping by accepted scan',()=>{
  assert.equal(peerMode(),'context'); assert.equal(peerMode('record'),'record');
  for(const m of ['off','bad',''])assert.equal(peerMode(m),false);
  const hits=[{coin:'BTC',side:'buy'},{coin:'NEAR',side:'sell'}];
  assert.deepEqual(sequence(hits,{XRP:{sell:'A'},ETH:{sell:'A'}}),{sell:2,buy:1});
  const book=newBook();
  register(book,{hits,order:{buy:1,sell:2},started:base-100,accepted:base,coins:COINS});
  assert.equal(book.tracks.length,2);
  for(const t of book.tracks){assert.equal(t.base,base+step);assert.equal(t.peers.length,7);}
  assert.equal(event({batch:3}),undefined);
  const skip=newBook();
  const records=register(skip,{hits:COINS.slice(0,5).map(coin=>({coin,side:'sell'})),order:{sell:1},started:base-1000,accepted:base,coins:COINS});
  assert.equal(skip.tracks.length,0);assert.equal(records[0].reason,'too few peers');
  assert.equal(closeBefore(base),base-step);
});

test('all required breadth, exact 0.5% boundary and volume pressure are independent',()=>{
  for(const side of ['buy','sell']){
    const t=event({side}),s=side==='buy'?1:-1;
    const data=make(base+3*step,(k,j)=>k===1&&j<=5?100+s*1:k===2?100+s*.49:k===3?100+s*.5:100);
    const results=advance(t,data,base+3*step);
    assert.equal(t.hit.elapsed,15);assert.equal(t.hit.count,8);
    assert.equal(results.find(x=>x.type==='confirmed').flow.share,side==='sell'?75:25);
    assert.equal(results.find(x=>x.type==='checkpoint').flow.ratio,1);
    assert.equal(advance(t,data,base+3*step).length,0);
  }
});
test('missing volume never invents pressure, missing prices never shrink the basket',async()=>{
  const book=newBook();book.tracks.push(event());
  const end=base+step, data=make(end);delete data.ETH;
  const a=await tick(book,end,data);assert.equal(a.sent.length,0);assert.equal(a.log[0].type,'gap');
  const b=make(end+2*step);b.ETH.at(-1)[10]='bad';
  const retry=await tick(book,end+2*step,b);
  assert.equal(retry.sent.length,1);assert.equal(book.tracks[0].flow,null);assert.equal(retry.log[0].type,'restored');
  const changed=make(end+4*step,k=>k===0?101:99);
  assert.throws(()=>advance(book.tracks[0],changed,end+4*step),/baseline/);
});
test('a temporary move between checks is logged without a stale notification',async()=>{
  const book=newBook();book.tracks.push(event());
  const end=base+2*step;
  const r=await tick(book,end,make(end,k=>k===1?99:100));
  assert.equal(r.sent.length,0);assert.deepEqual(r.log.map(x=>x.type),['confirmed','recovered','silent']);
  assert.equal(r.log[1].after,5);
  assert.equal((await tick(book,end+2*step)).sent.length,0);
});
test('a move that fades below the threshold waits, and a slow run never sends an old close',async()=>{
  const book=newBook();book.tracks.push(event());const end=base+2*step;
  const r=await tick(book,end,make(end,i=>i===1?99:i===2?99.7:100));
  assert.equal(r.sent.length,0);assert.deepEqual(r.log.map(x=>x.type),['confirmed','waiting']);
  assert.ok(!book.tracks[0].handled);
  const slow=newBook();slow.tracks.push(event());
  assert.equal((await tick(slow,base+step,undefined,{clock:()=>base+2*step})).sent.length,0);
  assert.equal((await tick(slow,base+3*step)).sent.length,1);
});
test('a wobble at the first look does not lose a move that carries on',async()=>{
  const book=newBook();book.tracks.push(event());
  const fn=i=>i<=0?100:i===1?99.4:i<5?99.6:97,types=[],sent=[];
  for(const k of [2,4,6,8]){
    const r=await tick(book,base+k*step,make(base+k*step,fn));
    types.push(...r.log.map(x=>x.type).filter(x=>x!=='checkpoint'));sent.push(...r.sent);
  }
  assert.equal(sent.length,1);assert.match(sent[0].message,/median -3\.00%/);
  assert.match(sent[0].message,/first seen 5 min after baseline/);
  assert.deepEqual(types,['confirmed','waiting','notification']);
});
test('a waiting move ends quietly once back at baseline or past four hours',async()=>{
  for(const [fn,last] of [[i=>i===1?99:i===2?99.7:i===3?100:i>3?97:100,4],[i=>i===1?99:i>1&&i<=48?99.7:i>48?97:100,50]]){
    const book=newBook();book.tracks.push(event());
    const first=await tick(book,base+2*step,make(base+2*step,fn));
    const then=await tick(book,base+last*step,make(base+last*step,fn));
    const later=await tick(book,base+(last+2)*step,make(base+(last+2)*step,fn));
    assert.equal(first.sent.length+then.sent.length+later.sent.length,0);
    assert.equal(then.log.filter(x=>x.type==='silent').length,1);
    assert.equal(later.log.filter(x=>x.type==='silent').length,0);
  }
});
test('a waiting move still respects the same-direction cooldown',async()=>{
  const book=newBook();book.tracks.push(event());book.sent.sell=base;
  const fn=i=>i<=0?100:i===1?99.4:i<4?99.6:97;
  assert.deepEqual((await tick(book,base+2*step,make(base+2*step,fn))).log.map(x=>x.type),['confirmed','waiting']);
  const r=await tick(book,base+4*step,make(base+4*step,fn));
  assert.equal(r.sent.length,0);assert.ok(r.log.some(x=>x.reason==='overlap'));
  assert.ok(book.tracks[0].handled);
});
test('same-side watches share one factual message, even after restart and midnight',async()=>{
  const book=newBook();book.tracks.push(event(),event({trigger:'ETH',batch:2,at:base+step}));
  const e=base+2*step;
  const x=await tick(book,e,make(e,i=>i>1?99:100));
  assert.equal(x.sent.length,1);assert.match(x.sent[0].message,/Second high/);
  assert.doesNotMatch(JSON.stringify(x.sent),/\b(short|long|buy|sell|target|profit)\b/i);
  assert.equal(x.sent[0].priority,'low');
  const r=await tick(structuredClone(book),e+2*step,make(e+2*step,i=>i>1?99:100));
  assert.equal(r.sent.length,0);
});
test('colliding opposite confirmations compare separate bases in one message',async()=>{
  const book=newBook();book.tracks.push(event(),event({side:'buy',trigger:'ETH',at:base+step}));
  const e=base+2*step;
  const x=await tick(book,e,make(e,i=>i===1?97:i===2?99:100));
  assert.equal(x.sent.length,1);assert.match(x.sent[0].title,/two baselines/);
});
test('follow through 4h and observe recovery up to 8h later, including exact bounds',()=>{
  const t=event(),e=base+144*step;
  const x=advance(t,make(e,i=>i>=48&&i<144?99:100),e);
  assert.equal(t.hit.elapsed,240);assert.equal(t.reset.elapsed,720);
  assert.deepEqual(x.filter(y=>y.type==='checkpoint').map(y=>y.elapsed),[15,30,60,120,240]);
  assert.equal(x.at(-1).unrecovered,false);
  const later=event();advance(later,make(e,i=>i>48?99:100),e);
  assert.equal(later.hit,undefined);assert.equal(later.done,true);
  const stuck=event();assert.equal(advance(stuck,make(e),e).at(-1).unrecovered,true);
});
test('only a definite rejection can retry while still current, no duplicate on timeouts',async()=>{
  // k=2 first sees the move one candle late, so the retry is 20 minutes after it began.
  for(const k of [1,2]) for(const rejected of [true,false]){
    const book=newBook();book.tracks.push(event());
    await tick(book,base+k*step,undefined,{post:async()=>{throw Object.assign(Error('test'),{rejected})}});
    assert.equal((await tick(book,base+(k+2)*step)).sent.length,Number(rejected));
    assert.equal((await tick(book,base+(k+4)*step)).sent.length,0);
  }
});
test('no external post in record mode, gaps expire and do not survive forever',async()=>{
  const book=newBook();book.tracks.push(event());
  assert.equal((await tick(book,base+step,undefined,{quiet:true})).sent.length,0);
  const e=base+160*step;
  assert.equal((await tick(book,e,{})).log[0].type,'incomplete');
  assert.equal(book.tracks.length,0);
});

test('job across restarts excludes active candle, saves baseline, sends one follow-up and records recovery',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'fcs-reversal-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const day='2027-01-01',start=Date.parse(day+'T00:00:00Z'),anchor=start+70*minute;
  const cards=Object.fromEntries(COINS.map(c=>[c,{ref:100,ladder:{sell80:105,buy20:95}}]));
  writeFileSync(join(dataDir,'state.json'), JSON.stringify({cards,cardsDay:day,cardDay:day,touched:{}}));
  let now=anchor-2*minute,reads=0;
  const msgs=[],post=async m=>msgs.push(m);
  const fetchJson=async url=>{
    const end=closeBefore(now)+step;
    const rows=candles(end,k=>{
      const at=base+k*step;
      if(at>now) return 96;
      if(at>anchor+step && at<=anchor+3*step) return 99;
      return 100;
    },(end-start)/step);
    if(url.includes('BTCUSDT'))rows[13][2]=106;
    return rows;
  };
  const run=()=>runLevels({now,post,dataDir,fetchJson,peers:async(c,end)=>{reads++;return candles(end,()=>100,289);},clock:()=>now+10});
  await run();
  assert.equal(reads,8);assert.equal(msgs.length,1);assert.match(msgs[0].message,/First high/);
  now+=10*minute;await run();assert.equal(msgs.length,1);
  now+=10*minute;await run();assert.equal(msgs.length,2);assert.match(msgs[1].title,/8\/8 down after BTC high/);
  assert.equal(reads,8);
  now+=10*minute;await run();assert.equal(msgs.length,2);
  const journal=readFileSync(join(dataDir,'reversals-2027-01.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.map(r=>r.type),['start','confirmed','checkpoint','notification','recovered']);
  assert.equal(journal[0].base,anchor);assert.equal(journal[1].elapsed,10);
  assert.equal(journal[4].after,10);
});
test('cached bars from only the new UTC day fetch the missing earlier closes',async()=>{
  const book=newBook();book.tracks.push(event());
  const end=base+2*step;
  const data=make(end);
  const short=Object.fromEntries(COINS.map(c=>[c,data[c].slice(-1)]));let calls=0;
  const r=await tick(book,end,short,{read:async c=>{calls++;return data[c];}});
  assert.equal(calls,8);assert.equal(r.sent.length,1);
});
test('overlapping fresh moves within four hours also stay quiet on the next UTC date',async()=>{
  const book=newBook();book.tracks.push(event());
  assert.equal((await tick(book,base+step)).sent.length,1);
  book.tracks.push(event({trigger:'ETH',at:base+3*step}));
  const e=base+4*step;
  const r=await tick(book,e,make(e,k=>k<=0?100:k===4?98:99));
  assert.equal(r.sent.length,0);assert.ok(r.log.some(x=>x.reason==='overlap'));
});
