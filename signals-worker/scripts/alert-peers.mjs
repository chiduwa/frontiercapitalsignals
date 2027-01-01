// Optional research context. Never make the original notification depend on a peer feed.
import { createWatch } from './perpetual-watch.mjs';
import { sequence } from './reversal-watch.mjs';
const step = 300000, block = 48 * step;
const watched = ['BTC','ETH','NEAR','XLM'];
// Five-minute setup states remain in the research record only (muted phone class).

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
  const reading = {trend:four === day ? day : 0};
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
  const sides=Object.keys(order).filter(s=>order[s]<=2);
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

export function peerLines(x) {
  if (!x) return [];
  const rows=Object.entries(x.readings);

  const lines=['Research only · '+new Date(x.end).toISOString().slice(5,16).replace('T',' ')+' UTC'];

  for (const side of x.sides) {
    const high=side==='sell', sign=high?-1:1;
    const picks=rows.filter(([,r])=>r.trend===sign).map(([c])=>c);
    const label=(x.order[side]===1?'First ':'Second ')+(high?'high':'low')+' alert of the UTC day';
    lines.push(label+'.');
    if (picks.length) lines.push((high?'Down':'Up')+' over both 4h and 24h ('+rows.length+' checked): '+picks.join(', ')+'.');
  }
  if (rows.length>=5) lines.push('Watching for a broad move over the next 4h.');
  if (x.missing.length) lines.push('Unavailable '+x.missing.join(', '));
  return lines;
}

export async function readPeer(c,end,signal) {
  const url='https://fapi.binance.com/fapi/v1/klines?symbol='+c+'USDT&interval=5m&limit=289&endTime='+(end-1);
  const r=await fetch(url,{signal,redirect:'error'});
  if (!r.ok) throw Error('peer unavailable');
  return r.json();
}
