// Offline descriptive check. Run on complete UTC five-minute perpetual bars
// [open millisecond, open, high, low, close] in chronological order.
// The outer-level notification channel is suppressed to isolate setup pushes.
import { readFileSync } from 'node:fs';
const symbol=process.argv[3] || 'NEAR';
import { profiles } from '../watch-profiles.js';
if (!Object.hasOwn(profiles,symbol)) throw Error('Unknown coin');
const {advance,hourlyBand} = await import('./'+symbol.toLowerCase()+'-watch.mjs');
console.log('Replaying',symbol);
const H = 3600000, S = 300000;
const start = Date.parse('2025-01-01'), end = Date.parse('2026-12-01');
const source = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const bars = source.map(([t,o,h,l,c],i) => {
  if (!Number.isSafeInteger(t) || t % S || (i && t !== source[i-1][0]+S) || ![o,h,l,c].every(x=>Number.isFinite(x) && x>0)
      || l > Math.min(o,c) || h < Math.max(o,c)) throw Error('Bad data at row '+i);
  return {t,o,h,l,c};
});
if (bars[0].t % H || bars[0].t > start-168*H || bars.at(-1).t+S < end) throw Error('Insufficient history');
// Optional availability sensitivity. An empty 5m bar prevents publication
// for as long as it sits in the scanner's required eight-hour window.
const empty=process.argv[4] ? new Set(JSON.parse(readFileSync(process.argv[4],'utf8'))) : null;
let state, forecast, blockedUntil=0;
const hours=[], events=[];
for (let i=11;i<bars.length;i++) {
  const b=bars[i], at=b.t+S;
  if (at>end) break;
  if (at%H===0) {
    const h=bars.slice(i-11,i+1);
    hours.push({t:at-H,o:h[0].o,c:b.c,l:Math.min(...h.map(x=>x.l)),h:Math.max(...h.map(x=>x.h))});
    if (at>=start) forecast={...hourlyBand(hours,at),levels:[{low:0,high:Infinity},{low:0,high:Infinity}],onTime:true,day:0,week:0};
  }
  if (empty?.has(b.t)) blockedUntil=at+96*S;
  if (at<start || at<blockedUntil) continue;
  if (state && state.forecast.at!==forecast.at && at!==forecast.at) forecast.onTime=false;
  const next=advance(state,forecast,bars.slice(i-95,i+1),at+12000).state;
  if (state?.active && !next.active) events.push(next.history[0]);
  state=next;
}
console.log('Hourly close coverage',state.stats);
const p=profiles[symbol], selected=events.filter(e=>e.notify);
const mark=e=>e.result.status==='Midpoint reached';
const matches=state.stats.n===16776 && state.stats.inside===p.inside &&
  events.length===p.setups && events.filter(mark).length===p.reached &&
  selected.length===p.alerts && selected.filter(mark).length===p.hit &&
  selected.filter(e=>e.result.status==='Invalidated').length===p.invalid &&
  selected.filter(e=>e.result.status==='Expired').length===p.expired &&
  (100*selected.reduce((sum,e)=>sum+e.sign*(e.result.close/e.trigger-1),0)/selected.length).toFixed(3)===p.move.toFixed(3);
if(!empty && !matches){ console.error('Published figures disagree with replay'); process.exitCode=1; }
for (const [group,rows] of [['All watches',events],['Low reclaims',events.filter(e=>e.sign===1)],['High rejections',events.filter(e=>e.sign===-1)],['Setup alerts',events.filter(e=>e.notify)]]) {
  const count = status => rows.filter(e=>e.result.status===status).length;
  console.log(group,{count:rows.length, midpoint:count('Midpoint reached'), invalid:count('Invalidated'),
    expired:count('Expired'), meanSignedChangePct:100*rows.reduce((s,e)=>s+e.sign*(e.result.close/e.trigger-1),0)/rows.length});
}
