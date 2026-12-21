// Use the same completed UTC hours as the forecast. A missing comparison
// should remove only that comparison, never postpone a valid XLM update.
const H=3600000;
function median(xs) {
  const a=xs.slice().sort((x,y)=>x-y);
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
}
function extremes(bars) {
  const low=Math.min(...bars.map(b=>b.l)), high=Math.max(...bars.map(b=>b.h));
  return {low,high,range:100*(high/low-1)};
}
function returns(bars) {
  const change = n => 100*(bars.at(-1).c/bars.at(-1-n).c-1);
  return {day:change(24),week:change(168)};
}

export async function context(hours, at, load) {
  const h=hours.slice(-721);
  if (h.length!==721 || h.some((b,i)=>b.t!==at-(721-i)*H)) throw Error('XLM context history incomplete');
  const current=h.at(-1), now=returns(h);
  const priorHours=Array.from({length:30},(_,i)=>h.at(-1-24*(i+1)));
  const priorDays=Array.from({length:29},(_,i)=>extremes(h.slice(-48-24*i,-24-24*i)).range);
  const hourVol=median(priorHours.map(b=>b.volume));
  const day=extremes(h.slice(-24)), typical=median(priorDays);
  const week=extremes(h.slice(-168));
  const start=Math.floor(at/(24*H))*24*H;
  const yesterday=extremes(h.filter(b=>b.t>=start-24*H && b.t<start));
  const peers=await Promise.all(['BTC','XRP'].map(async symbol=>{
    try {
      const rows=await load(H,at,169,symbol);
      if (rows.length!==169 || rows.some((b,i)=>b.t!==at-(169-i)*H || !Number.isFinite(b.c) || b.c<=0)) return null;
      const peer=returns(rows);
      return {day:now.day-peer.day,week:now.week-peer.week};
    } catch { return null; }
  }));
  return {
    day,week,yesterday,typical,
    rangeRatio:typical>0 ? day.range/typical : null,
    hourMedian:median(priorHours.map(b=>extremes([b]).range)),
    volumeRatio:hourVol>0 && Number.isFinite(current.volume) ? current.volume/hourVol : null,
    btc:peers[0],xrp:peers[1],
    // A browser can grade a personal practice call for any of the past seven days.
    closes:h.slice(-168).map(b=>b.c)
  };
}

export function summarize(x) {
  const show = v => v==null ? 'n/a' : v.toFixed(2)+'x';
  const diff = p => p ? (p.day>0?'+':'')+p.day.toFixed(2)+' pp' : 'n/a';
  return '24h range '+show(x.rangeRatio)+' normal · Last hour volume '+show(x.volumeRatio)+' usual. 24h vs BTC '+diff(x.btc)+' · vs XRP '+diff(x.xrp)+'.';
}
