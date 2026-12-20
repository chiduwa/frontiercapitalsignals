// Expected move: how far a coin is likely to trade from here in the next 4 and 24 hours, and the chance it reaches a given price.
//
// Kwame, 2026-12-20: "lets work on calculating daily/periodic ... for the most predictable and always tracked coins and top
// coins ... if using certain closing times for each asset is more effective/accurate per asset ... if there was one metric or
// signal that you would use as a top trader in profit (mostly getting things right) what will it be? work in incorporating
// that metric."
//
// Evidence (forecasting lab E064, 14 coins, plan reviewed by Codex before any result; test period 2024-01 to 2026-12):
//  - Closing time: 0 of 26 range tests and 0 of 27 signal tests. No coin has its own better closing hour, and the best hour of
//    one period is not the best of the next. So there is no per-coin clock here.
//  - What does help is dropping the daily close: forecast every hour, the last 24 hours, 7 days and 30 days of HOURLY returns had
//    3.0% lower error than a scale from 00:00 UTC closes (13 of 13 coins, every year). At 00:00 UTC only, on the phone card's nine
//    coins, the gain is 2.1%, so the card keeps its own method and scores this one beside it (levels-watch.mjs).
//  - Shorter periods are easier to forecast than longer ones (4h better than 24h, 24h better than 7 days).
//  - The levels are right about as often as they say: the 1-in-5 prices were reached 18-23% of the time on every coin. That holds
//    from a current price with a scale up to three hours old (x_lag), which is how the page's price box uses it.
//  - It gives size, not direction. 0 of 20 simple direction rules passed the same after-cost test.
//
// Scale (one day, log): sqrt(24 x mean(m24, m168, m720)), m_n = mean of the last n squared hourly log returns.
// 4-hour levels are also scaled by the hour-of-day factor (the last 365 days of squared returns at the hours ahead over the
// average hour): without it the 1-in-5 rate ran from 14% to 32% by hour of day, with it 17% to 25%.
//
// Pure functions first, then the payload builder. Public keyless requests: one or two per coin per build, nine more once a day
// for the hour factors. Never throws for one coin: a coin without data is listed in `missing`.
import { readFileSync } from 'node:fs';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const finite = Number.isFinite;
// Read on first use, inside the caller's own try block: a missing or damaged file must not stop the hourly build or the phone card.
let loaded = null;
export function evidence() { return (loaded ||= checkEvidence(JSON.parse(readFileSync(new URL('./expected-move-evidence.json', import.meta.url), 'utf8')))); }
export function checkEvidence(e) {
  for (const h of ['4', '24']) for (const k of ['low_cdf', 'high_cdf']) {
    const c = e?.horizons?.[h]?.[k];
    if (!Array.isArray(c) || c.length !== 99 || c.some((x, i) => !finite(x) || !(x > 0) || (i && x < c[i - 1]))) throw new Error(`expected-move evidence: bad ${h}h ${k}`);
  }
  return e;
}
export const EXPECTED_MOVE = Object.freeze({ version: 'expected-move-v1', bars: 721, factorHours: 8760, factorMin: 2160, factorDays: 1, factorKeepDays: 14, retryHours: 6, budgetMs: 45_000 });
// The 8 always tracked, NEAR (lab E041's most predictable) and the rest of the top 10: E064's list.
export const EXPECTED_MOVE_COINS = Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'HYPE', 'NEAR', 'BNB', 'TRX', 'ZEC', 'DOGE', 'LINK']);

// closes: consecutive hourly closes, oldest first. The scale known at the last one, or NaN without 721 of them.
export function hourlyScale(closes) {
  const n = closes.length; if (n < EXPECTED_MOVE.bars) return NaN;
  let s = 0; const m = {};
  for (let k = 1; k <= 720; k++) {
    const r = Math.log(closes[n - k] / closes[n - k - 1]); if (!finite(r)) return NaN;
    s += r * r; if (k === 24 || k === 168 || k === 720) m[k] = s / k;
  }
  const v = 24 * (m[24] + m[168] + m[720]) / 3;
  return v > 0 ? Math.sqrt(v) : NaN;
}

// bars: [{ t (open ms), c }] oldest first. 24 variance factors by the UTC hour a bar CLOSES in, or null when too short.
export function hourFactors(bars) {
  const b = bars.slice(-EXPECTED_MOVE.factorHours - 1), sum = new Array(24).fill(0), n = new Array(24).fill(0); let all = 0, k = 0;
  for (let i = 1; i < b.length; i++) {
    if (b[i].t - b[i - 1].t !== HOUR || !(b[i].c > 0) || !(b[i - 1].c > 0)) continue;
    const r2 = Math.log(b[i].c / b[i - 1].c) ** 2, h = new Date(b[i].t + HOUR).getUTCHours();
    sum[h] += r2; n[h]++; all += r2; k++;
  }
  if (k < EXPECTED_MOVE.factorMin - 24 || !(all > 0) || n.some((x) => x < 60)) return null;
  return sum.map((x, h) => +((x / n[h]) / (all / k)).toFixed(4));
}
// Scale for the next `hours` after a close at `t` (ms): the day scale times the root of the mean factor of the hours ahead.
export function scaleAhead(scale, factors, t, hours) {
  if (!factors) return NaN;
  const h0 = new Date(t).getUTCHours(); let s = 0;
  for (let k = 1; k <= hours; k++) s += factors[(h0 + k) % 24];
  return scale * Math.sqrt(s / hours);
}

// Chance that price trades at least `dist` scales away on one side (99 quantiles of the tested moves; 1% at most beyond them).
export function reachChance(dist, cdf) {
  if (!finite(dist)) return NaN;
  if (!(dist > 0)) return 1;
  if (dist <= cdf[0]) return 1 - 0.01 * dist / cdf[0];
  if (dist >= cdf[98]) return 0.01 * cdf[98] / dist;
  let i = 0; while (dist > cdf[i + 1]) i++;
  return 1 - ((i + 1) / 100 + (dist - cdf[i]) / ((cdf[i + 1] - cdf[i]) || 1) / 100);
}
// The price reached with chance p on a side ('low' | 'high') from `ref`.
export function levelAt(ref, scale, p, side, hours) {
  const z = evidence().horizons[String(hours)][side === 'low' ? 'low_cdf' : 'high_cdf'][Math.round(100 * (1 - p)) - 1];
  return ref * Math.exp((side === 'low' ? -1 : 1) * z * scale);
}

// A poll just after the boundary may still be waiting for the exchange to
// publish the close. Don't stamp the previous hour as a current observation.
function checkedHours(bars, nowMs) {
  const end=Math.floor(nowMs/HOUR)*HOUR, byTime=new Map();
  for (const x of bars || []) {
    if(!Number.isSafeInteger(x?.t) || x.t%HOUR) throw Error('unaligned hourly candle');
    if(x.t>=end) continue;
    if(![x.o,x.h,x.l,x.c].every(v=>finite(v)&&v>0) ||
       x.h<Math.max(x.o,x.c) || x.l>Math.min(x.o,x.c)) throw Error('invalid hourly prices');
    const old=byTime.get(x.t);
    if(old && ['o','h','l','c'].some(key=>old[key]!==x[key])) throw Error('conflicting hourly candles');
    byTime.set(x.t,x);
  }
  const b=[...byTime.values()].sort((a,b)=>a.t-b.t);
  if(!b.length || b.at(-1).t+HOUR!==end) throw Error('latest closed hour missing');
  return b;
}
const validFactors = f => Array.isArray(f) && f.length===24 && f.every(x=>finite(x)&&x>0);

// bars: hourly { t, o, h, l, c }, any order. Never use an in-progress bar.
export function coinMove(bars, nowMs, factors) {
  const b=checkedHours(bars,nowMs), last=b.at(-1);
  const w = b.slice(-EXPECTED_MOVE.bars);
  if (w.length < EXPECTED_MOVE.bars || w.some((x, i) => i && x.t !== w[i - 1].t + HOUR)) throw new Error('incomplete 30-day history');
  const scale = hourlyScale(w.map((x) => x.c)); if (!(scale > 0)) throw new Error('scale unavailable');
  const asOf = last.t + HOUR, dayStart = Math.floor(nowMs / DAY) * DAY, today = b.filter((x) => x.t >= dayStart), s4 = scaleAhead(scale, validFactors(factors) ? factors : null, asOf, 4);
  return { asOf: new Date(asOf).toISOString(), ref: last.c, scale24: +scale.toFixed(6), scale4: finite(s4) ? +s4.toFixed(6) : null,
    day: today.length && today[0].t === dayStart ? { open: today[0].o, high: Math.max(...today.map((x) => x.h)), low: Math.min(...today.map((x) => x.l)) } : null };
}

async function year(symbol, nowMs, { binance, hyperliquid }) {
  const out = []; let from = Math.floor(nowMs / HOUR) * HOUR - (EXPECTED_MOVE.factorHours + 1) * HOUR;
  for (let page = 0; page < 4 && from < nowMs; page++) {                 // binanceHourly reads up to 3,000 bars a call
    const b = await binance(symbol, from); if (!b.length) break;
    out.push(...b); if (b.length < 3000) break; from = b.at(-1).t + HOUR;
  }
  if (out.length >= EXPECTED_MOVE.factorMin) return { bars: out, recent: out };
  return { bars: await hyperliquid(symbol, nowMs - 200 * DAY, nowMs), recent: out };   // a coin listed recently on Binance spot (HYPE)
}
const within = (promise, ms) => { let t; return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error('out of time')), Math.max(1, ms)); })]).finally(() => clearTimeout(t)); };

// The payload block. `previous` = last build's block: its hour factors are reused for a day. If a refresh fails they are kept for up
// to 14 days and tried again after six hours. The whole block has 45 seconds; a coin that does not make it is listed in `missing`.
export async function buildExpectedMove(nowMs = Date.now(), { previous = null, binance, hyperliquid, coins = EXPECTED_MOVE_COINS, log = console.warn, budgetMs = EXPECTED_MOVE.budgetMs } = {}) {
  const H = evidence().horizons, ev = evidence(), end = Date.now() + budgetMs, left = () => end - Date.now();
  // Loaded here, not at the top: day-zones.mjs pulls in the whole site worker, which the host's phone card never needs.
  if (!binance || !hyperliquid) { const z = await import('./day-zones.mjs'); binance ||= z.binanceHourly; hyperliquid ||= z.hyperliquidHourly; }
  const old = previous?.version === EXPECTED_MOVE.version ? previous.hourFactors || {} : {}, factors = {}, bySymbol = {}, missing = [];
  const age = (at) => Date.parse(at)<=nowMs ? nowMs-Date.parse(at) : Infinity;
  for (let i = 0; i < coins.length; i += 5) await Promise.all(coins.slice(i, i + 5).map(async (symbol) => {
    let f = old[symbol], recent = null;
    if (!validFactors(f?.v) || !finite(age(f.at))) f = null;
    if (!(age(f?.at) < EXPECTED_MOVE.factorDays * DAY) && !(age(f?.tried) < EXPECTED_MOVE.retryHours * HOUR)) {
      try {
        const y = await within(year(symbol, nowMs, { binance, hyperliquid }), left() * 0.7); recent = y.recent;
        const v = hourFactors(checkedHours(y.bars, nowMs)); if (!validFactors(v)) throw new Error('too little history');
        f = { at: new Date(nowMs).toISOString(), v };
      } catch (e) { log(`expected move ${symbol}: hour factors not refreshed: ${e.message || e}`); if (f) f = { ...f, tried: new Date(nowMs).toISOString() }; }
    }
    if (f && age(f.at) < EXPECTED_MOVE.factorKeepDays * DAY) factors[symbol] = f; else f = null;
    try {
      if (!(recent?.length >= EXPECTED_MOVE.bars)) recent = await within(binance(symbol, Math.floor(nowMs / HOUR) * HOUR - (EXPECTED_MOVE.bars + 3) * HOUR), left());
      bySymbol[symbol] = coinMove(recent.slice(-EXPECTED_MOVE.bars - 4), nowMs, f?.v);
    } catch (e) { missing.push(symbol); log(`expected move ${symbol}: ${e.message || e}`); }
  }));
  return { version: EXPECTED_MOVE.version, computedAt: new Date(nowMs).toISOString(), source: 'Binance spot, hourly', coins: coins.filter((c) => bySymbol[c]), bySymbol, missing,
    hourFactors: factors, curves: Object.fromEntries(['4', '24'].map((h) => [h, { low: H[h].low_cdf, high: H[h].high_cdf }])),
    evidence: { experiment: ev.experiment, test: ev.test, market: 'Binance perpetuals', rates: { 4: H['4'].test_rates, 24: H['24'].test_rates }, min: { 4: H['4'].test_min, 24: H['24'].test_min }, max: { 4: H['4'].test_max, 24: H['24'].test_max } } };
}
