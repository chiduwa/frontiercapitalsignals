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
  if (t % S || (i && t !== source[i-1][0]+S) || ![o,h,l,c].every(x=>Number.isFinite(x) && x>0)
      || l > Math.min(o,c) || h < Math.max(o,c)) throw Error('Bad data at row '+i);
  return {t,o,h,l,c};
});
if (bars[0].t > start-168*H || bars.at(-1).t+S < end) throw Error('Insufficient history');
let state, forecast;
const hours=[], events=[];
for (let i=11;i<bars.length;i++) {
  const b=bars[i], at=b.t+S;
  if (at>end) break;
  if (at%H===0) {
    const h=bars.slice(i-11,i+1);
    hours.push({t:at-H,o:h[0].o,c:b.c,l:Math.min(...h.map(x=>x.l)),h:Math.max(...h.map(x=>x.h))});
    if (at>=start) forecast={...hourlyBand(hours,at),levels:[{low:0,high:Infinity},{low:0,high:Infinity}],onTime:true,day:0,week:0};
  }
  if (at<start) continue;
  const next=advance(state,forecast,bars.slice(i-95,i+1),at+12000).state;
  if (state?.active && !next.active) events.push(next.history[0]);
  state=next;
}
console.log('Hourly close coverage',state.stats);
for (const [group,rows] of [['All watches',events],['Setup alerts',events.filter(e=>e.notify)]]) {
  const count = status => rows.filter(e=>e.result.status===status).length;
  console.log(group,{count:rows.length, midpoint:count('Midpoint reached'), invalid:count('Invalidated'),
    expired:count('Expired'), meanSignedChangePct:100*rows.reduce((s,e)=>s+e.sign*(e.result.close/e.trigger-1),0)/rows.length});
}
