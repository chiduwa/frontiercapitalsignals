// Display only. The historical candidates are frozen before the comparison
// period. Never search for new winners on the rolling monitoring sample.
import { readFileSync } from 'node:fs';
import { DAY, median } from './range-context.mjs';
export const historyPanel = JSON.parse(readFileSync(new URL('./clock-study.json',import.meta.url)));
const HOUR = DAY/24;
const mean = a => a.reduce((x,y)=>x+y,0)/a.length;
const round = x => Number.isFinite(x) ? +x.toFixed(5) : null;

export function dailyBars(input, midnight, hour) {
  // For every comparison use the same last calendar date, even if a later
  // offset day has closed since this morning's refresh.
  const end = midnight + (hour ? hour-24 : 0)*HOUR;
  const rows = new Map();
  for (const [t,op,hi,lo,cl,,last] of input) {
    if (t >= end) continue;
    const [o,h,l,c] = [op,hi,lo,cl].map(Number);
    if (!Number.isSafeInteger(t) || (end-t)%DAY || last!==t+DAY-1 || rows.has(t) ||
        ![o,h,l,c].every(x=>Number.isFinite(x)&&x>0) || l>Math.min(o,c) || h<Math.max(o,c))
      throw Error('invalid daily candle');
    rows.set(t,{t,o,h,l,c});
  }
  if (!rows.has(end-DAY)) throw Error('stale candle');
  return [...rows.values()].sort((a,b)=>a.t-b.t);
}

function paths(rows, days) {
  const values = new Map();
  for (let i=0; i+days<rows.length; i++) {
    const {t,c}=rows[i];
    if (rows[i+days].t!==t+days*DAY) continue;
    const window=rows.slice(i+1,i+1+days);
    values.set(Math.floor(t/DAY)+1,[
      100*(Math.min(...window.map(r=>r.l))/c-1),
      100*(Math.max(...window.map(r=>r.h))/c-1)
    ]);
  }
  return values;
}
function estimate(values, day, days) {
  const past=[];
  for(let k=0;k<60;k++) {
    const path=values.get(day-days-k);
    if(path) past.push(path);
  }
  return {count:past.length,low:past.length>=45?median(past.map(p=>p[0])):null,
    high:past.length>=45?median(past.map(p=>p[1])):null};
}
function profits(rows, delayed, days) {
  if (!delayed?.length) return null;
  const opens=new Map(delayed.map(r=>[r.t,r.o]));
  const last=delayed.at(-1).t-HOUR-days*DAY;
  const all=[], near=[], blocks=new Map();
  let next=-Infinity, separate=0;
  for (const {t,h,l,c} of rows) {
    const issue=t+DAY;
    if (issue>last || issue<=last-365*DAY || h===l) continue;
    const start=issue+HOUR;
    if (!Array.from({length:days+1},(_,i)=>opens.has(start+i*DAY)).every(Boolean)) continue;
    const net=100*(opens.get(start+days*DAY)/opens.get(start)-1)-.2;
    all.push(net);
    if ((c-l)<=(h-l)*.2) {
      near.push(net);
      if(issue>=next){ separate++; next=issue+days*DAY; }
      const k=Math.floor((last-issue)/(28*DAY));
      if(!blocks.has(k)) blocks.set(k,[]);
      blocks.get(k).push(net);
    }
  }
  // Approximate cluster-robust margin, centered on the event mean.
  const ev=mean(near), b=blocks.size;
  const ss=[...blocks.values()].reduce((v,a)=>v+(a.reduce((x,y)=>x+y-ev,0))**2,0);
  const margin=near.length>=30 && b>=10 ? 2.27*Math.sqrt(b/(b-1)*ss)/near.length : null;
  return {events:near.length,separate,margin,baseN:all.length,base:mean(all),ev,hit:100*near.filter(v=>v>0).length/near.length,
    through:new Date(last).toISOString().slice(0,10)};
}
export function measure(rows, delayed, days) {
  const day=rows.at(-1).t/DAY+1;
  const samples=paths(rows,days);
  let both=0, n=0;
  for(let t=day-days-89;t<=day-days;t++) {
    const actual=samples.get(t);
    if(!actual) continue;
    const f=estimate(samples,t,days);
    if(f.low==null) continue;
    n++;
    if(actual[0]<=f.low && actual[1]>=f.high) both++;
  }
  return {...estimate(samples,day,days),both,n,stats:profits(rows,delayed,days)};
}
export function skillDifference(rows, alternative, days) {
  const samples=[paths(rows,days),paths(alternative,days)];
  const last=rows.at(-1).t/DAY-days;
  const sums=[[0,0],[0,0]];
  let n=0;
  for(let day=last-89;day<=last;day++) {
    const actual=samples.map(m=>m.get(day));
    if(!actual.every(Boolean)) continue;
    const forecasts=samples.map(m=>estimate(m,day,days));
    if(forecasts.some(f=>f.low==null)) continue;
    for(let i=0;i<2;i++){
      const [l,h]=actual[i];
      sums[i][0]+=Math.abs(l-forecasts[i].low)+Math.abs(h-forecasts[i].high);
      sums[i][1]+=Math.abs(l)+Math.abs(h);
    }
    n++;
  }
  const gain=n>=60 && sums.every(a=>a[1]>0) ? 100*(sums[0][0]/sums[0][1]-sums[1][0]/sums[1][1]) : null;
  return {gain,n};
}

function source(symbol) {
  return symbol==='LEO'?'Bitfinex USD':(symbol==='PIEVERSE'?'KuCoin spot':'Binance spot');
}
async function load(symbol, hour, midnight, get, signal) {
  const market=source(symbol);
  const offset=hour>12 ? 24-hour : -hour;
  const base='https://data-api.binance.vision/api/v3/klines';
  const query=new URLSearchParams({symbol:symbol+'USDT',interval:'1d',limit:'450',endTime:String(midnight-1)});
  if(hour) query.set('timeZone',offset);
  // Current daily readings use spot. HYPE has enough Binance spot history
  // for the rolling medians but no 2023-24 clock sample. PIEVERSE uses KuCoin.
  const raw=market==='KuCoin spot'
    ? (await get('https://api.kucoin.com/api/v1/market/candles?type=1day&symbol=PIEVERSE-USDT&startAt='+(midnight-450*DAY)/1000+'&endAt='+(midnight/1000-1),signal))
        .data.map(([ts,o,c,h,l])=>[+ts*1000,o,h,l,c,0,+ts*1000+DAY-1])
    : market==='Bitfinex USD'
    ? (await get('https://api-pub.bitfinex.com/v2/candles/trade:1D:tLEOUSD/hist?limit=450&end='+(midnight-1),signal))
        .map(([t,o,c,h,l])=>[t,o,h,l,c,0,t+DAY-1])
    : await get(base+'?'+query,signal);
  const rows=dailyBars(raw,midnight,hour);
  // A new listing can stamp a few hours of trading as a midnight-to-midnight
  // candle. Without an earlier bar we cannot verify the first day's coverage.
  if(raw.length<450) rows.shift();
  if(!rows.length) throw Error('no confirmed full day');
  return rows;
}
async function request(url,signal) {
  const res=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])});
  if(!res.ok) throw Error('HTTP '+res.status);
  return res.json();
}
export async function collectCloses({asOf,previous,get=request}) {
  const midnight=Math.floor(Date.parse(asOf)/DAY)*DAY;
  const day=new Date(midnight).toISOString().slice(0,10);
  const budget=AbortSignal.timeout(60000);
  const list=Object.entries(historyPanel);
  const assets=[];
  let index=0;
  async function collect(){
    while(index<list.length) {
      const i=index++;
      const [symbol,records]=list[i];
      const saved=previous?.revision===3 && previous.version===1 && previous.day===day && previous.assets?.find(a=>a.symbol===symbol);
      if(saved?.complete){ assets[i]=saved;continue; }
      const market=source(symbol);
      const spot=market==='Binance spot' && symbol!=='HYPE';
      const hours=new Set([0]);
      if(spot) {
        hours.add(1);
        for(const r of records) if(r.hour!=null) hours.add(r.hour);
      }
      const bars=new Map();
      for(const hr of hours) {
        if(budget.aborted) break;
        try { bars.set(hr,await load(symbol,hr,midnight,get,budget)); }
        catch { if(hr===0) break; }
      }
      const daily=bars.get(0);
      const last=daily?.at(-1);
      const position=last && last.h>last.l ? 100*(last.c-last.l)/(last.h-last.l) : null;
      const periods=records.map(history=>{
        const {days,hour}=history;
        const live=daily?measure(daily,bars.get(1),days):null;
        const monitor=daily && hour && bars.has(hour)?skillDifference(daily,bars.get(hour),days):null;
        return {history,live,monitor};
      });
      const fresh={symbol,market,close:last?.c??null,position,periods,complete:bars.size===hours.size};
      assets[i]=saved?.close && !daily?saved:fresh;
    }
  }
  await Promise.all(Array.from({length:6},collect));
  return JSON.parse(JSON.stringify({version:1,revision:3,day,assets},(k,v)=>typeof v==='number'&&k!=='close'?round(v):v));
}
