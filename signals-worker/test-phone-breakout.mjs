import {test} from 'node:test';
import assert from 'node:assert/strict';
import {phoneSetupLines,setupLines,setupRows,readCoin,setupSection} from './scripts/setups.mjs';
import {formatMap,fmtP} from './scripts/levels-watch.mjs';
const d=86400000;
const ramp=(a,b,n)=>Array.from({length:n},(_,i)=>a+(b-a)*(i+1)/n);
const path=[100,...ramp(100,150,75),...ramp(150,100,30),...ramp(100,120,8),...ramp(120,101,8),107,112,121];
const bars=c=>c.map((x,i)=>({t:Date.UTC(2026,7,1)+i*d,c:x,qv:1e6}));
function run(extra) {
 const b=bars([...path,...extra]), read=readCoin('XRP',b),rows=setupRows([read]);
 const before=JSON.stringify(rows);
 const lines=phoneSetupLines(rows,[read],{XRP:b},fmtP);
 assert.equal(JSON.stringify(rows),before);
 return {text:lines.join(' '),rows};
}
test('new completion, lost, exact retest, reclaimed and held use daily closes only',()=>{
 assert.match(run([]).text,/double bottom .*\(new\).*above breakout level 120/);
 assert.match(run([119]).text,/1d ago.*below breakout level/);
 assert.match(run([120]).text,/ at breakout level/);
 assert.match(run([119,122]).text,/2d ago.*back above breakout level/);
 assert.match(run([122]).text,/1d ago.* above breakout level/);
 assert.doesNotMatch(run([119]).text,/measured move|Next|%|new/);
 assert.equal(run([119]).rows[0].isNew,false);
});
test('severe loss replacing a completed swing stays visible through day seven',()=>{
 assert.match(run([98]).text,/below breakout level .*Below both lows/);
 assert.match(run([98,97]).text,/Below both lows/);
 assert.match(run(Array(7).fill(98)).text,/7d ago.*Below both lows/);
 assert.doesNotMatch(run(Array(8).fill(98)).text,/Below both lows/);
 assert.doesNotMatch(run(Array(8).fill(119)).text,/breakout level/);
});
test('two simultaneous kinds use the right thresholds and fail closed if data missing',()=>{
 const b=bars([...path,119]),r=readCoin('XRP',b);
 r.base={broke:r.structure.complete,hi:117,lo:100,next:null};
 const rows=setupRows([r]),a=phoneSetupLines(rows,[r],{XRP:b},fmtP);
 assert.match(a[0],/below breakout level 120/);assert.match(a[1],/above base high 117/);
 assert.ok(phoneSetupLines(rows,[],{},fmtP).every(x=>x.includes('unavailable')));
 assert.match(setupLines(rows,fmtP)[0],/complete since/);
});
test('map integration excludes the forming candle, with no extra new stage in title',async()=>{
 const b=bars([...path,119,129]),now=b.at(-1).t+60000;
 const s=await setupSection({now,coins:['XRP'],fmt:fmtP,fetchJson:async()=>b.map(({t,c,qv})=>[t,0,0,0,c,0,t+d-1,qv])});
 const m=formatMap([],{day:new Date(now).toISOString().slice(0,10),setups:s});
 assert.match(m.message,/close 119.0 below breakout level 120.0/);
 assert.doesNotMatch(m.title,/XRP/);assert.ok(m.message.length<3900);
});
test('lost breakout takes precedence over a replacement shape without changing the detector',async()=>{
 const b=bars([...path,100]),now=b.at(-1).t+d+60000;
 const s=await setupSection({now,coins:['XRP'],fmt:fmtP,fetchJson:async()=>b.map(({t,c,qv})=>[t,0,0,0,c,0,t+d-1,qv])});
 const m=formatMap([],{day:new Date(now).toISOString().slice(0,10),setups:s});
 assert.match(m.message,/below breakout level/);
 assert.doesNotMatch(m.title,/XRP shape/);
 assert.doesNotMatch(m.message,/shape \(new\)/);
});
