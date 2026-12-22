import { entryCard } from './watch-entry.js';
import { studyCard, practiceScript } from './watch-study.js';
import { calibration } from './watch-calibration.js';
import { profiles, replayText, validForecast, validReference, midpoint } from './watch-profiles.js';
// Public market data only. Keep the delivery queue and internal state private.
const H = 3600000;
const time = t => new Date(t).toISOString().slice(11,16);
const stamp = t => new Date(t).toISOString().slice(0,16).replace('T',' ');

const esc = x => String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

function render(s, symbol) {
  const fmt = x => x.toFixed(profiles[symbol].digits);
  const {forecast:f, active:a, ref:r, stats, history} = s;
  const hour=new Date(f.at).getUTCHours(), sample=calibration[symbol], coverage=sample.hours[hour];
  const caution=sample.flagged.includes(hour)
    ? '<b>'+(coverage<80?'More misses than expected.':'Wider coverage than expected.')+'</b> ' : '';
  const audit=s.audit;
  const score=audit?.n>=30 && audit.naive>0
    ? ' Average interval score '+(audit.loss/audit.n).toFixed(1)+' vs '+(audit.naive/audit.n).toFixed(1)+' for a seven-day volatility estimate. Lower is better. Both width and misses count.' : '';
  const pct = v => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  const position = Math.max(0,Math.min(100, 100*(s.price-r.low)/(r.high-r.low || 1)));
  const signed = s.price < r.low ? 'Below the prior low' : s.price > r.high ? 'Above the prior high' : 'Inside the prior range';
  const plan = a
    ? `<h2>${esc(a.kind)} at ${fmt(a.level)}</h2>
       <p>Triggered at ${time(a.at)} on a close of <b>${fmt(a.trigger)}</b>. Watch the midpoint at <b>${midpoint(a.target,profiles[symbol].digits)}</b>.
       A five-minute close ${a.sign > 0 ? 'at or below' : 'at or above'} <b>${fmt(a.invalid)}</b> invalidates it. Expires at ${time(a.until)} UTC.</p>`
    : `<h2>Wait for a close back inside</h2>
       <p><b>Low reclaim</b> · Trade below ${fmt(r.low)}, then close above it and above the same five-minute candle’s open.${s.seen.includes(1)?' Already observed this window.':''}</p>
       <p><b>High rejection</b> · Trade above ${fmt(r.high)}, then close below it and below the same candle’s open.${s.seen.includes(-1)?' Already observed this window.':''}</p>`;
  return `<div class="top"><div><small>5 min close · USDT</small><h1>${fmt(s.price)}</h1></div>
    <div><small>24h / 7d at ${time(f.at)}</small><strong>${pct(f.day)} / ${pct(f.week)}</strong>${esc(f.trend)}</div></div>
    <section><small>${a?'Active watch':'No active setup'} · ${signed}</small>${plan}
    <div class="bar" style="--pos:${position}%"></div>
    <div class="labels"><div>Low<b>${fmt(r.low)}</b></div><div>Midpoint<b>${midpoint(r.mid,profiles[symbol].digits)}</b></div><div>High<b>${fmt(r.high)}</b></div></div>
    <p class="muted">Previous four-hour candle · ${time(r.start-4*H)} to ${time(r.start)} UTC. New reference at ${time(r.start+4*H)}. An active setup keeps its original levels.</p>
    </section>
    ${entryCard(s,symbol)}
    <section><small>Forecast from ${fmt(f.ref)} · ${time(f.at)} UTC</small>
    <h2>${fmt(f.lo)} – ${fmt(f.hi)}</h2><p>Target of 80% coverage for the ${time(f.at+H)} UTC close. Expected hourly high–low move ≈ ${(Math.expm1(f.width)*100).toFixed(2)}%.</p>
    <p>${caution}At ${time(f.at)} UTC, ${coverage.toFixed(1)}% of the next hourly closes fell inside the band over 699 days from January 2025 through November 2026.</p>
    ${!f.onTime?'<p>Late reading. Excluded from live scoring.</p>':''}
    <table><thead><tr><th>Window</th><th>Typical levels</th><th>Outer levels</th></tr></thead><tbody>
    ${f.levels.map(l=>`<tr><th>${Number(l.n)}h</th><td>${fmt(l.lower)} – ${fmt(l.upper)}</td><td>${fmt(l.low)} – ${fmt(l.high)}</td></tr>`).join('')}</tbody></table>
    <p class="muted">Historical touch rates per side are about 1 in 2 for typical levels and 1 in 5 for outer levels. The four-hour watch levels stay fixed from the start of the window. ${s.anchor?'Current fixed levels are '+fmt(s.anchor.low)+' and '+fmt(s.anchor.high)+'.':'Fixed levels resume next window.'} These estimates give no direction.</p>
    <p><b>Live close coverage</b> · ${stats.n?Number(stats.inside)+' of '+Number(stats.n)+' hourly closes inside ('+(100*stats.inside/stats.n).toFixed(1)+'%)':'Waiting for the first full hour'}.</p>
    ${audit?'<p class="muted">Since score tracking began · '+Number(audit.n)+' scored, '+Number(audit.below)+' below, '+Number(audit.above)+' above, '+Number(audit.skipped)+' skipped.'+score+'</p>':''}</section>
    ${profiles[symbol].peers.length?studyCard(f,symbol):''}
    <section><small>Setup log · no orders</small><h2>Recent setups</h2>
    ${history.length ? history.slice(0,6).map(x=>`<p><b>${esc(x.kind)}</b> · ${fmt(x.trigger)} at ${stamp(x.at)} UTC<br>${esc(x.result.status)}${x.result.close?' at '+fmt(x.result.close):''} · ${time(x.result.at)} UTC</p>`).join(''):'<p>No completed setups yet.</p>'}
    <p class="muted">${replayText(symbol)}</p>
    <details><summary>How setups are found</summary><p>These setups are shown and recorded here and do not go to the phone. Too few reached the midpoint, and the average move went against them. The phone gets Today’s map once a day, a note when price reaches its 1-in-5 low or high for the day, and the Buy watch near the low. The counts above cover setups whose candle also reached the prior hourly close band’s outer edge, once per side each UTC day.</p><p>One watch at a time, once per side per four-hour window. The candle must cross only one edge and leave at least 0.30% to the midpoint, at least as much as the distance to the candle’s extreme. The first close at or beyond that extreme or the midpoint ends the watch. Otherwise it expires in one hour.</p>
    <p>These are experimental filters. The midpoint is a checkpoint. Profitability after costs is unproven. Close coverage measures the hourly forecast alone.</p></details></section>`;
}

export function nearPage(db, now = Date.now()) { return watchPage(db, 'NEAR', now); }
export function xlmPage(db, now = Date.now()) { return watchPage(db, 'XLM', now); }
export async function watchPage(db, symbol, now=Date.now()) {
  if (!Object.hasOwn(profiles,symbol)) throw Error('Unknown watch');
  const other=Object.keys(profiles).filter(name=>name!==symbol).map(name=>
    `<a href="/signals/${name.toLowerCase()}">${name} watch</a>`).join(' ');
  let drill='';
  let body, expires, at;
  try {
    const row = await db.prepare('SELECT body FROM live_quotes WHERE name=?').bind(symbol.toLowerCase()+'-watch').first();
    const s = JSON.parse(row?.body || 'null');
    if (s && (s.symbol ?? 'NEAR') === symbol && Number.isSafeInteger(s.at) && s.at % 300000 === 0 && s.at <= now && now-s.at < 390000
        && Number.isFinite(s.price) && s.price>0 && validForecast(s.forecast,s.at) && validReference(s.ref,s.at)
        && s.forecast.at === Math.floor(now/H)*H
        && (!s.active || s.active.until > now)) {
      body = render(s,symbol);
      at = stamp(s.at);
      expires = Math.min(s.at+390000, s.forecast.at+H, s.active?.until || Infinity);
      if (profiles[symbol].peers.length) drill=practiceScript(s.forecast,expires,symbol);
    }
  } catch { console.warn(symbol+' watch unavailable'); }
  const pause = '<section><h2>Waiting for fresh candles</h2><p>Levels are hidden until the next complete reading. This page checks again automatically.</p></section>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="refresh" content="60"><title>${symbol} watch · Frontier Capital Signals</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:#0b141a;color:#ecf3f5;font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
  main{max-width:740px;margin:auto;padding:28px 16px 70px}a,summary,b{color:#80e6ce}a{text-decoration:none}a:hover{text-decoration:underline}
  nav,.top,.labels{display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap}nav{padding-bottom:18px;border-bottom:1px solid #31434d}
  section{padding:clamp(14px,4vw,25px);background:#12222c;border:1px solid #263d49;border-radius:16px;margin-top:16px}
  .top{margin:20px 0}.top div:last-child,.labels div:last-child{text-align:right}.labels div:nth-child(2){text-align:center}
  .labels b,strong{display:block;font-size:1.16em}small,.labels{color:#9ebaca;font-size:.81rem}small{letter-spacing:.07em;text-transform:uppercase}
  h1,h2,p{margin:6px 0 12px}h1{font-size:2.6rem;line-height:1.1}h2{font-size:1.42rem}p:last-child{margin-bottom:0}
  .muted,footer{font-size:.89rem;color:#adc2cb}footer{margin-top:20px}summary{cursor:pointer}
  .bar{position:relative;background:linear-gradient(90deg,#76d9cb,#65839d,#eab272);height:5px;border-radius:5px;margin:26px 6px 14px}
  .bar:after{content:'';position:absolute;left:var(--pos);top:50%;transform:translate(-50%,-50%);border:3px solid white;background:#142833;width:10px;height:10px;border-radius:50%}
  table{width:100%;border-collapse:collapse;font-size:clamp(11px,3vw,16px)}td,th{text-align:right;border-bottom:1px solid #31434d;padding:10px 0}th:first-child{text-align:left}th{color:#abc3ce}
  .study{border-top:3px solid #6ad8cb}.study h2{margin-top:16px}.zones,.choices{display:flex;gap:12px;flex-wrap:wrap;justify-content:space-between}.zones b{display:block}
  #reason{background:#153642;color:#acf4df;border:1px solid #497780;border-radius:8px;padding:8px 10px;margin-bottom:12px;font:inherit;max-width:100%}
  button{font:inherit;cursor:pointer;background:#153642;color:#acf4df;border:1px solid #497780;border-radius:8px;padding:9px 14px}.choices button{flex:1}
  button:disabled{opacity:.52;cursor:default}#feedback{margin-top:16px}#clear{font-size:.82rem}#report{color:#eab272}
  @media(max-width:440px){td,th{font-size:11px}table{table-layout:fixed}th:first-child{width:24%}section{padding:12px}main{padding:22px 10px}}
  </style></head><body><main><nav><a href="/signals/">← FCS overview</a>${other}<b>${symbol} / USDT · Perpetual</b></nav>
  <p class="muted">Binance USD-M · Five-minute checks · UTC</p>
  <div id="reading">${body?'<small>Last close · '+at+' UTC</small>'+body:pause}</div>
  <footer>Watch only. The setups have no verified trading edge. Perpetual and spot prices can differ.</footer></main>
  ${drill}
  <script>const expires=${expires||0};function expire(){if(expires&&Date.now()>=expires)document.getElementById('reading').innerHTML='${pause}'}
  if(expires){setTimeout(expire,Math.max(0,expires-Date.now()));document.addEventListener('visibilitychange',expire);window.addEventListener('pageshow',expire)}</script></body></html>`;
}
