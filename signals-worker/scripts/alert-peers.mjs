// Optional research context. Never make the original notification depend on a peer feed.
import { createWatch } from './perpetual-watch.mjs';
import { sequence } from './reversal-watch.mjs';
const step = 300000, block = 48 * step;
const watched = ['BTC','ETH','NEAR','XLM'];
// The five-minute watches stay muted on their own. Kwame asked on 2027-01-01 for the weakest
// coin or two at a high alert, and the strongest at a low alert, setups included.
// Replay January 2024 to November 2026: the named coins moved no further than the rest over
// 1h and 4h (510 high and 342 low alerts with a name), so this describes and does not forecast.

export function peerReading(rows, end, watch) {
  if (!Array.isArray(rows) || rows.length !== 289) throw Error('history');
  const bars = rows.map((r,i) => {
    const t = end - (289-i)*step;
    if (!Array.isArray(r) || r[0] !== t || r[6] !== t+step-1) throw Error('alignment');
    const [o,h,l,c] = r.slice(1,5).map(v => typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) ? Number(v) : NaN);
    if (!(l>0 && l<=Math.min(o,c) && h>=Math.max(o,c) && Number.isFinite(h))) throw Error('prices');
    return {t,o,h,l,c};
  });
  const last = bars.at(-1).c;
  const four = Math.sign(last-bars.at(-49).c), day = Math.sign(last-bars[0].c);
  const change = from => +(100*(last/from-1)).toFixed(3);
  const reading = {trend:four === day ? day : 0, h4:change(bars.at(-49).c), h24:change(bars[0].c)};
  if (!watch) return reading;
  // Reconstruct the research setup, including settlement and one occurrence per side per block.
  // The first full reference boundary leaves at least four full warm-up blocks.
  let active=null, ref, seen;
  for (let i=47;i<bars.length;i++) {
    const b=bars[i], at=b.t+step;
    if (at%block===0) {ref=watch.reference(bars.slice(i-47,i+1),at); seen=new Set();}
    if (!ref) continue;
    if (active) {
      if (watch.settle(active,[b],at,b.t)) active=null;
    } else {
      const next=watch.signal(b,ref,at);
      if (next && !seen.has(next.sign)) {active=next; seen.add(next.sign);}
    }
  }
  reading.setup=active?.sign || 0;
  if (active) reading.since=active.at;
  return reading;
}

export async function peerSnapshot({coins,hits,touched,now,read,timeout=2500}) {
  const order=sequence(hits,touched);
  const sides=Object.keys(order);
  if (!sides.length) return null;
  const end=Math.floor((now-1)/step)*step;
  const peers=coins.filter(c=>!hits.some(h=>h.coin===c));
  const rows={}, ctrl=new AbortController();
  let timer;
  const jobs=peers.map(async c=>{
    try {
      const raw=await read(c,end,ctrl.signal);
      const detector=watched.includes(c)?createWatch({symbol:c}):null;
      if (!ctrl.signal.aborted) rows[c]=peerReading(raw,end,detector);
    } catch { /* record missing below */ }
  });
  try {
    await Promise.race([Promise.all(jobs),new Promise(resolve=>{timer=setTimeout(resolve,timeout);})]);
  } finally {clearTimeout(timer);ctrl.abort();}
  return {version:'peers-v1',end,sides,order,excluded:[...new Set(hits.map(h=>h.coin))],
    readings:Object.fromEntries(peers.filter(c=>rows[c]).map(c=>[c,rows[c]])),
    missing:peers.filter(c=>!rows[c])};
}

// Up to two other coins: an open setup first, then down (or up) over both 4h and 24h,
// furthest over 24h first. `clear` is false when no coin meets either test.
export function peerPicks(rows,side) {
  const sign=side==='sell'?-1:1;
  const order=(a,b)=>(b[1].setup===sign)-(a[1].setup===sign)||sign*(b[1].h24-a[1].h24);
  const fit=rows.filter(([,r])=>r.setup===sign||r.trend===sign).sort(order);
  return {clear:fit.length>0,picks:(fit.length?fit:[...rows].sort((a,b)=>sign*(b[1].h24-a[1].h24))).slice(0,2)};
}
const pct=v=>(v>0?'+':'')+v.toFixed(2)+'%';

export function peerLines(x) {
  if (!x) return [];
  const rows=Object.entries(x.readings);

  const lines=['Research only · '+new Date(x.end).toISOString().slice(5,16).replace('T',' ')+' UTC'];

  for (const side of x.sides) {
    const high=side==='sell', sign=high?-1:1, n=x.order[side], word=high?'high':'low';
    lines.push((n===1?'First '+word+' alert':n===2?'Second '+word+' alert':(high?'High':'Low')+' alert '+n)+' of the UTC day.');
    if (!rows.length) continue;
    const {clear,picks}=peerPicks(rows,side);
    lines.push(clear ? (high?'Weakest':'Strongest')+' of '+rows.length+' other coins now:'
      : 'None of '+rows.length+' other coins is '+(high?'down':'up')+' over both 4h and 24h. '+(high?'Lowest':'Highest')+' over 24h:');
    for (const [c,r] of picks) lines.push(c+' '+pct(r.h24)+' over 24h, '+pct(r.h4)+' over 4h'+
      (r.setup===sign?', '+(high?'bearish':'bullish')+' setup since '+new Date(r.since).toISOString().slice(11,16)+' UTC':'')+'.');
  }
  if (rows.length) lines.push('In past alerts the named coins moved no further than the rest.');
  if (rows.length>=5 && x.sides.some(s=>x.order[s]<=2)) lines.push('Watching for a broad move over the next 4h.');
  if (x.missing.length) lines.push('Unavailable '+x.missing.join(', '));
  return lines;
}

export async function readPeer(c,end,signal) {
  const url='https://fapi.binance.com/fapi/v1/klines?symbol='+c+'USDT&interval=5m&limit=289&endTime='+(end-1);
  const r=await fetch(url,{signal,redirect:'error'});
  if (!r.ok) throw Error('peer unavailable');
  return r.json();
}
