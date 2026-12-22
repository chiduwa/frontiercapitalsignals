import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as xlm from './scripts/xlm-watch.mjs';
import * as near from './scripts/near-watch.mjs';
import { context, summarize } from './scripts/xlm-context.mjs';
import { xlmPage, nearPage } from './near-page.js';
import { practiceScript } from './xlm-study.js';

const H=3600000, S=300000, t=Date.parse('2026-12-21T00:00Z');
function bars(step,end,n) {
  return Array.from({length:n},(_,i)=>({t:end-(n-i)*step,
    o:.1, c:step===H && (n-i)%2===0 ? .099 : .1, h:.102,l:.098,volume:200+i%24}));
}
async function scan(pair, now=t, prev=null, load=bars) {
  let writes;
  const output=await pair.run({loud:true,clock:()=>now+21000, read:async()=>prev, load,write:async data=>{writes=data;}});
  return {output,writes};
}

test('hourly XLM band has its own coefficients, precision and tick floor',()=>{
  const h=bars(H,t,168);
  const x=xlm.hourlyBand(h,t);
  assert.notEqual(x.width,near.hourlyBand(h,t).width);
  const flat=h.map(b=>({...b,h:.1,l:.1,c:.1}));
  assert.ok(xlm.hourlyBand(flat,t).width<near.hourlyBand(flat,t).width);
  assert.ok(x.lo<x.ref && x.hi>x.ref);
});

test('comparable UTC hours, prior windows and optional peer failure',async()=>{
  const hours=bars(H,t,721);
  hours.at(-1).volume*=2;
  hours.at(-1).h=.106;
  const seen=[];
  const x=await context(hours,t,async(step,end,n,symbol)=>{
    seen.push(symbol);
    if(symbol==='BTC') throw Error('unavailable');
    const peer=bars(step,end,n);
    peer.at(-1).c=.101;
    return peer;
  });
  assert.deepEqual(seen,['BTC','XRP']);
  assert.equal(x.volumeRatio,2);
  assert.ok(Math.abs(x.rangeRatio-2)<1e-10);
  assert.equal(x.yesterday.high,.106);
  assert.equal(x.btc,null);
  assert.ok(Math.abs(x.xrp.day+1)<1e-8);
  assert.equal(x.closes.length,168);
  await assert.rejects(context(hours.slice(1),t,bars),/incomplete/);
  const missing=await context(hours,t,async()=>bars(H,t-H,169));
  assert.equal(missing.btc,null);
  assert.equal(missing.xrp,null);
});

test('peer and size line reads plainly and drops only what is missing',()=>{
  const x={rangeRatio:1.359,volumeRatio:.549,btc:{day:-1.47},xrp:{day:.78}};
  assert.equal(summarize(x),"24 h range 1.4x its usual size, last hour's volume 0.5x usual. Over 24 h, 1.5 points behind BTC and 0.8 points ahead of XRP.");
  assert.equal(summarize({...x,btc:null,volumeRatio:null}),'24 h range 1.4x its usual size. Over 24 h, 0.8 points ahead of XRP.');
  assert.equal(summarize({rangeRatio:null,volumeRatio:null,btc:null,xrp:null}),'');
});

test('separate queues and stale/other-asset guards, including simultaneous candles',async()=>{
  const db=new DatabaseSync(':memory:');
  for(const n of ['0067_live_quotes','0068_push_outbox','0071_watch_entry_observations']) db.exec(readFileSync(new URL('./migrations/'+n+'.sql',import.meta.url),'utf8'));
  db.exec('ALTER TABLE push_outbox ADD COLUMN dedupe_key TEXT; CREATE UNIQUE INDEX uq ON push_outbox(dedupe_key)');
  const x=await scan(xlm), n=await scan(near);
  for(const packet of [x,n,x,n]) for(const q of packet.writes) db.prepare(q.sql).run(...q.params);
  assert.equal(db.prepare('SELECT count(*) n FROM push_outbox').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM live_quotes').get().n,2);
  const push=x.output.push;
  assert.equal(push.click,'https://frontiercapitalsignals.com/signals/xlm');
  assert.match(push.message,/Now 0\.10000 on Binance futures/);
  assert.match(push.message,/Over 24 h, level with BTC and level with XRP\./);
  assert.match(push.title,/XLM/);
  assert.doesNotMatch(push.message,/NEAR/);
  const view={prepare:sql=>({bind:name=>({first:()=>db.prepare(sql).get(name)})})};
  const page=await xlmPage(view,t+21000);
  assert.match(page,/XLM \/ USDT/);
  assert.match(page,/79.47%/);
  assert.match(page,/0\.10000/);
  assert.match(page,/Study XLM/);
  assert.match(page,/id="practice"/);
  assert.doesNotMatch(await nearPage(view,t+21000),/id="practice"/);
  assert.doesNotMatch(await xlmPage(view,t+390000),/id="practice"/);
  await assert.rejects(scan(xlm,t+S,n.output.state),/Wrong watch state/);
  assert.doesNotMatch(await xlmPage({prepare:()=>({bind:()=>({first:()=>({body:JSON.stringify(n.output.state)})})})},t+21000),/id="practice"/);
  db.close();
});

test('XLM setup alert includes replay evidence, then follows the same original extreme',async()=>{
  const {output:{state}}=await scan(xlm);
  state.forecast.lo=.097;
  const rows=bars(S,t+S,96);
  Object.assign(rows.at(-1),{o:.0978,l:.097,c:.0983,h:.0985});
  const result=xlm.advance(state,state.forecast,rows,t+S+21000);
  assert.match(result.push.message,/495 alerts like this: 74 reached the mark/);
  assert.match(result.push.message,/0\.09700/);
  const follow=bars(S,t+2*S,96);
  Object.assign(follow.at(-2),rows.at(-1));
  Object.assign(follow.at(-1),{l:.0969,c:.097});
  assert.match(xlm.advance(result.state,state.forecast,follow,t+2*S+21000).push.title,/Setup failed/);
});

test('browser practice locks one choice, scores the correct hour after a delay and excludes skipped calls',()=>{
  let saved='[]';
  function visit(at, now, closes) {
    const buttons=[1,-1,0].map(side=>({dataset:{side}})), ids={reason:{value:"1",options:[{text:"Practice"},{text:"Reclaim"}]},feedback:{},report:{},clear:{}};
    const js=practiceScript({at,ref:.1,context:{closes}},now+60000);
    runInNewContext(js.slice(8,-9),{
      localStorage:{getItem:()=>saved,setItem:(_,v)=>{saved=v;}},
      document:{getElementById:id=>ids[id],querySelectorAll:()=>buttons},
      Date:{now:()=>now},setTimeout:()=>{}
    });
    return {buttons,...ids};
  }
  const first=visit(t,t+S,[.1]);
  first.buttons[0].onclick();
  first.buttons[1].onclick();
  assert.equal(JSON.parse(saved).length,1);
  assert.equal(JSON.parse(saved)[0].side,1);
  const second=visit(t+2*H,t+2*H+S,[.11,.09]);
  assert.match(second.report.textContent,/1 of 1 correct/);
  assert.match(second.report.textContent,/Reclaim 1\/1/);
  second.buttons[2].onclick();
  const late=visit(t+3*H,t+3*H+3*S,[.11,.09,.08]);
  assert.ok(late.buttons.every(b=>b.disabled));
  assert.match(late.report.textContent,/1 of 1 correct/);
});
