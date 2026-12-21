// Range watch: hourly, public Binance USD-M klines, local files, ntfy digest every 4 hours.
//
// Kwame, 2026-12-06: "predict movement levels/percentage/expected price within a given timeframe (short
// time frames) per asset ... and the market cap in general then adjust predictions/choose the simulation
// that seems to be working then notify me on the more reliable ones. dont take too long for it to be
// reliable."
//
// What is forecast, and why only this: the SIZE of the next move. Every direction test in the forecasting
// lab has failed (E041 0/118, E046 0/29, E019, E021, E035 ...), while move size is forecastable (time-series
// lane, E039 band 80.8%, E041). So each forecast is a range centred on the current price: where the close
// after 1h, 4h and 24h should land about 4 times in 5, and the typical move. No expected direction.
//
// The methods ("simulations"), each a way to read how hard the coin is swinging right now:
//   ewma1d     exponentially weighted hourly variance, half-life about 23 h (lab E046 hourly band)
//   ewma2d     the same, half-life about 46 h (the oi-sampler alert trigger since f62d8aa)
//   day        plain variance of the last 24 hourly returns
//   week       plain variance of the last 168
//   har        average of the 1-day, 7-day and 30-day variances (HAR won size forecasting in the lab)
//   parkinson  ewma2d of each bar's high-low range instead of its close-to-close return
//   ewma2d_tod ewma2d on returns divided by an hour-of-day factor, so US-open hours get wider ranges
// "Adjust predictions": each method's 80% multiplier is re-fitted every hour from its own last 168
// matured forecasts for that coin and horizon (the 80th percentile of |actual move| / forecast scale), so a
// method that has been too narrow widens itself. "Choose the one that is working": each hour, for each coin
// and horizon, the method with the best interval score (narrow, and penalised 10x for every miss) over its
// last 24 matured forecasts is the one used.
//
// Reliable, and so pushed: the chosen method's last 24 matured ranges held at least 19 times AND at least
// 5 of the last 6 held. Kwame asked for something quick ("a couple of good predictions ... in a day"); two
// hits are what an 80% range scores by luck 64% of the time, so the bar is a day of forecasts instead.
// That needs about a day of history, which every coin already has: all methods are fixed formulas run on
// closed bars only, so every past hour's forecast is exactly what this job would have said at the time.
//
// Every run also scores the ranges it has already pushed, and the digest reports that record.
// No D1 writes, no orders. One bounded D1 read per run (circulating supply, for the market index).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RANGE_PHONE_HOURS } from '../push-policy.js';

const HOUR = 3_600_000;
const FAPI = 'https://fapi.binance.com';
export const ASSETS = Object.freeze(['BTC', 'ETH', 'XRP', 'BNB', 'SOL', 'DOGE', 'XLM', 'HYPE', 'HBAR', 'ARB', 'NEAR']);
export const MARKET = 'MARKET';
export const MODELS = Object.freeze(['ewma1d', 'ewma2d', 'day', 'week', 'har', 'parkinson', 'ewma2d_tod']);
export const PROTOCOL = Object.freeze({
  id: 'range-watch-v1',
  horizons: [1, 4, 24],
  coverage: 0.8,
  select_window: 24,          // matured forecasts used to pick the method
  calib_window: 168,          // matured forecasts used to fit each method's multiplier
  calib_min: 48,              // fewer than this: the normal 1.2816
  reliable: { last: 24, min_hits: 19, recent: 6, min_recent: 5 },
  warmup: 168,                // hours of history before the first forecast
  history_hours: 1000,        // one klines call (weight 5)
  market_members: 20,
  digest_hours: [0, 4, 8, 12, 16, 20],
  // Replay of these rules on the 11 coins, about 5 weeks to 2026-12-06 (forecasting lab log, 12-06):
  // ranges marked reliable held 80.4% (1h), 79.6% (4h), 76.2% (24h); the rest 76.3/76.4/74.5%. Picking
  // the method by its last 24 scores was no better than one fixed method (all seven within about 1%).
  backtest: 'Selected ranges held in 81% / 78% / 78% of July-Oct coin forecasts (1h / 4h / 24h). Five weeks to Dec 6: 80% / 80% / 76%.'
});
// Stablecoins and gold tokens are not part of "the market" for a swing forecast.
const NON_MARKET = new Set(['USDT', 'USDC', 'DAI', 'USDE', 'FDUSD', 'TUSD', 'USDD', 'PYUSD', 'USD1', 'USDS', 'BUSD', 'FRAX',
  'RLUSD', 'USDTB', 'BFUSD', 'USD0', 'GHO', 'USDF', 'USDP', 'XAUT', 'PAXG', 'EURC', 'WBTC', 'WETH', 'STETH', 'WSTETH', 'WEETH', 'CBBTC']);
const Z80 = 1.2815515655446004;
const finite = Number.isFinite;

// ---- the engine (pure) ------------------------------------------------------------------------------

// Bars oldest first: { t (close time, ms, on the hour), h, l, c }. Keeps the last run of consecutive hours.
export function contiguous(bars) {
  const b = (bars || []).filter((x) => finite(x.t) && x.c > 0);
  let start = 0;
  for (let i = 1; i < b.length; i++) if (b[i].t - b[i - 1].t !== HOUR) start = i;
  return b.slice(start);
}

function ewma(x, lambda, from) {
  const v = new Float64Array(x.length).fill(NaN);
  if (x.length <= from + 24) return v;
  let s = 0; for (let i = from; i < from + 24; i++) s += x[i];
  let cur = s / 24; v[from + 23] = cur;
  for (let i = from + 24; i < x.length; i++) { cur = lambda * cur + (1 - lambda) * x[i]; v[i] = cur; }
  return v;
}
function rolling(x, w, from) {
  const v = new Float64Array(x.length).fill(NaN);
  let s = 0;
  for (let i = from; i < x.length; i++) {
    s += x[i]; if (i - w >= from) s -= x[i - w];
    if (i - from + 1 >= w) v[i] = s / w;
  }
  return v;
}

// Hour-of-day factors (by the UTC hour a bar closes): rms of returns closing in that hour over the overall
// rms. F[i] uses only the returns of the 720 bars up to and including bar i, so a replayed forecast never
// sees a later hour. Fewer than 7 days of returns: all ones.
const hourOf = (t) => new Date(t).getUTCHours();
export function todTable(bars, r, window = 720) {
  const n = bars.length, F = new Array(n);
  const sum = new Array(24).fill(0), cnt = new Array(24).fill(0); let all = 0, k = 0;
  const ones = new Array(24).fill(1);
  for (let i = 0; i < n; i++) {
    if (i >= 1 && finite(r[i])) { const h = hourOf(bars[i].t); sum[h] += r[i] ** 2; cnt[h]++; all += r[i] ** 2; k++; }
    const out = i - window;
    if (out >= 1 && finite(r[out])) { const h = hourOf(bars[out].t); sum[h] -= r[out] ** 2; cnt[h]--; all -= r[out] ** 2; k--; }
    if (k < 24 * 7 || !(all > 0)) { F[i] = ones; continue; }
    const base = all / k;
    F[i] = sum.map((s, h) => (cnt[h] >= 5 && s > 0 ? Math.sqrt((s / cnt[h]) / base) : 1));
  }
  return F;
}

// Per-hour variance forecasts for every method: v[m][i] is the variance of each of the next hours as seen
// at the close of bar i; ewma2d_tod also needs the factors for the hours ahead.
export function methodVariances(bars) {
  const n = bars.length;
  const r = new Float64Array(n).fill(NaN), r2 = new Float64Array(n).fill(NaN), pk = new Float64Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    r[i] = Math.log(bars[i].c / bars[i - 1].c); r2[i] = r[i] * r[i];
    const { h, l } = bars[i];
    pk[i] = h > 0 && l > 0 && h > l ? (Math.log(h / l) ** 2) / (4 * Math.LN2) : NaN;
  }
  const day = rolling(r2, 24, 1), week = rolling(r2, 168, 1), month = rolling(r2, 720, 1);
  const har = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) if (finite(day[i]) && finite(week[i])) har[i] = finite(month[i]) ? (day[i] + week[i] + month[i]) / 3 : (day[i] + week[i]) / 2;
  const parkinson = ewma(pk.map((x) => finite(x) ? x : 0), 0.985, 1);
  let usable = 0;
  for (let i = 1; i < n; i++) {
    if (finite(pk[i])) usable++;
    if (usable <= 0.9 * i) parkinson[i] = NaN;
  }
  const F = todTable(bars, r);
  const adj = new Float64Array(n).fill(NaN);
  for (let i = 1; i < n; i++) adj[i] = r2[i] / (F[i][hourOf(bars[i].t)] ** 2);
  return {
    r, F,
    v: {
      ewma1d: ewma(r2, 0.97, 1), ewma2d: ewma(r2, 0.985, 1), day, week, har,
      parkinson,
      ewma2d_tod: ewma(adj, 0.985, 1)
    }
  };
}

// Scale (sd of the H-hour log return) forecast at bar i.
function scaleAt(mv, bars, m, i, H) {
  const v = mv.v[m][i];
  if (!(v > 0)) return NaN;
  if (m !== 'ewma2d_tod') return Math.sqrt(v * H);
  let f2 = 0;
  for (let j = 1; j <= H; j++) f2 += mv.F[i][hourOf(bars[i].t + j * HOUR)] ** 2;
  return Math.sqrt(v * f2);
}

const quantile = (arr, q) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b), pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};

// Walks every bar from the warm-up on: forecast, calibrated multiplier, and (once matured) hit and score,
// for one method and horizon. Only information up to bar i enters the forecast made at bar i.
export function track(bars, mv, m, H, P = PROTOCOL) {
  const n = bars.length, rows = [];
  const zs = [];   // |z| of matured forecasts, in maturity order
  for (let i = P.warmup; i < n; i++) {
    // forecasts made at s = i - H mature now
    const s = i - H;
    if (s >= P.warmup) {
      const row = rows[s - P.warmup];
      if (row && finite(row.sd)) {
        const y = Math.log(bars[i].c / bars[s].c);
        row.y = y; row.hit = Math.abs(y) <= row.w; row.score = 2 * row.w + (2 / (1 - P.coverage)) * Math.max(0, Math.abs(y) - row.w);
        zs.push(Math.abs(y) / row.sd);
      }
    }
    const sd = scaleAt(mv, bars, m, i, H);
    const recent = zs.slice(-P.calib_window);
    const k = recent.length >= P.calib_min ? quantile(recent, P.coverage) : Z80;
    const k50 = recent.length >= P.calib_min ? quantile(recent, 0.5) : 0.6744897501960817;
    rows.push({ i, t: bars[i].t, c: bars[i].c, sd, k, k50, w: k * sd });
  }
  return rows;
}

// Picks the method for one coin and horizon at the latest bar, and says whether it is reliable.
export function choose(bars, mv, H, P = PROTOCOL, models = MODELS) {
  const per = {};
  for (const m of models) {
    const rows = track(bars, mv, m, H, P);
    const done = rows.filter((x) => x.hit !== undefined);
    const last = done.slice(-P.select_window);
    const now = rows[rows.length - 1];
    if (last.length < P.select_window || !now || !finite(now.w)) continue;
    per[m] = {
      score: last.reduce((a, x) => a + x.score, 0) / last.length,
      hits: last.filter((x) => x.hit).length,
      recentHits: last.slice(-P.reliable.recent).filter((x) => x.hit).length,
      now
    };
  }
  const ranked = Object.entries(per).sort((a, b) => a[1].score - b[1].score);
  if (!ranked.length) return null;
  const [model, best] = ranked[0];
  const R = P.reliable;
  const lastN = per[model];
  const reliable = lastN.hits >= R.min_hits && lastN.recentHits >= R.min_recent;
  const { c, w, k50, sd, t } = best.now;
  return {
    H, model, t, price: c, lo: c * Math.exp(-w), hi: c * Math.exp(w),
    pct80: (Math.exp(w) - 1) * 100, typical: (Math.exp(k50 * sd) - 1) * 100,
    hits: best.hits, of: P.select_window, recentHits: best.recentHits, reliable,
    ranking: ranked.map(([m, x]) => ({ m, score: x.score, hits: x.hits }))
  };
}

export function forecastSeries(bars, P = PROTOCOL) {
  const b = contiguous(bars);
  if (b.length < P.warmup + P.select_window + Math.max(...P.horizons) + 1) return { error: `only ${b.length} hours of history` };
  const mv = methodVariances(b);
  const out = {};
  for (const H of P.horizons) out[H] = choose(b, mv, H, P);
  return { t: b[b.length - 1].t, price: b[b.length - 1].c, horizons: out, bars: b };
}

// Market index: sum of circulating supply x close over the members (a market-cap index; percentage moves
// match the members' total cap). Only hours every member has.
export function marketIndex(seriesBySym, supply) {
  const members = Object.keys(seriesBySym).filter((s) => supply[s] > 0 && seriesBySym[s]?.length);
  if (!members.length) return [];
  const maps = members.map((s) => new Map(seriesBySym[s].map((b) => [b.t, b.c])));
  const times = seriesBySym[members[0]].map((b) => b.t).filter((t) => maps.every((m) => m.has(t)));
  return times.map((t) => {
    const v = members.reduce((a, s, j) => a + supply[s] * maps[j].get(t), 0);
    return { t, h: v, l: v, c: v };   // no intrabar range for an index: parkinson sits out
  });
}

// Ranges already pushed: { asset, H, t, lo, hi }. Scores those whose horizon has passed.
export function settleSent(sent, closeAt, nowMs) {
  const keep = [], settled = [], unscored = [];
  for (const s of sent || []) {
    const target = s.t + s.H * HOUR;
    if (target > nowMs) { keep.push(s); continue; }
    if (s.asset === MARKET && !s.basket) {
      unscored.push({ ...s, reason: 'forecast predates saved index weights' });
      continue;
    }
    const c = closeAt(s.asset, target, s.basket);
    if (!finite(c) || c <= 0) {
      if (nowMs - target < 48 * HOUR) keep.push(s);
      else unscored.push({ ...s, reason: 'settlement close unavailable' });
      continue;
    }
    settled.push({ ...s, close: c, held: c >= s.lo && c <= s.hi });
  }
  return { keep, settled, unscored };
}

// ---- wording ----------------------------------------------------------------------------------------

// Precision is set by `ref` (the current price), so both ends of a range read alike.
export const fmtPrice = (v, ref = v) => {
  if (!finite(v)) return 'n/a';
  if (ref >= 1e9) return `${(v / 1e12).toFixed(3)}T`;
  if (ref >= 10000) return Math.round(v).toLocaleString('en-US');
  if (ref >= 100) return v.toFixed(1);
  if (ref >= 1) return v.toFixed(3);
  if (ref >= 0.1) return v.toFixed(4);
  const dp = Math.max(4, 3 - Math.floor(Math.log10(ref)));
  return v.toFixed(dp);
};
const pm = (v) => `+/-${v < 10 ? v.toFixed(1) : v.toFixed(0)}%`;
const label = (a) => (a === MARKET ? 'Market' : a);

export function formatDigest(results, tally, nowMs, P = PROTOCOL) {
  const hh = new Date(nowMs).toISOString().slice(11, 16);
  const lines = [], notYet = [];
  let reliableCells = 0, cells = 0;
  for (const res of results) {
    if (res.error) { notYet.push(`${label(res.asset)} (${res.error})`); continue; }
    const parts = [];
    for (const H of P.horizons) {
      const f = res.horizons[H]; if (!f) continue;
      cells++;
      if (f.reliable) { reliableCells++; parts.push(`${H}h ${fmtPrice(f.lo, res.price)}-${fmtPrice(f.hi, res.price)} (${pm(f.pct80)})`); }
      else notYet.push(`${label(res.asset)} ${H}h ${f.hits}/${f.of}`);
    }
    if (parts.length) lines.push(`${label(res.asset)} ${fmtPrice(res.price)}: ${parts.join(' | ')}`);
  }
  const body = [
    'Target coverage about 80% for closing prices. Ranges only, not direction.',
    'Target closes (UTC): ' + P.horizons.map((H) => `${H}h ${new Date(nowMs + H * HOUR).toISOString().slice(5, 16).replace('T', ' ')}`).join(', ') + '.',
    ...lines
  ];
  if (notYet.length) body.push(`Below the recent hit threshold or unavailable (hits in last 24): ${notYet.join(', ')}.`);
  const rec = P.horizons.filter((H) => tally?.[H]?.total).map((H) => `${H}h ${tally[H].held}/${tally[H].total}`);
  body.push(rec.length ? `Pushed ranges that held so far: ${rec.join(', ')}.` : 'Pushed ranges that held so far: none settled yet.');
  const missing = P.horizons.reduce((sum, H) => sum + (tally?.[H]?.unscored || 0), 0);
  if (missing) body.push(`Issued ranges without a verifiable closing price or basket: ${missing}.`);
  body.push(P.backtest);
  const market = results.find((r) => r.asset === MARKET && !r.error);
  if (market) body.push(`Market basket: ${market.memberCount} of up to ${P.market_members} eligible coins; weights fixed at issue.`);
  return { title: `Ranges ${hh} UTC: ${reliableCells} of ${cells} met the recent hit threshold`, message: body.join('\n') };
}

// The phone's once-a-day version (push-policy.js): one line a coin, 24 hours only.
export function formatDaily(results, tally, nowMs) {
  const rows = [], left = [], missing = [];
  for (const r of results) {
    const f = r.horizons?.[24];
    if (r.error || !f) missing.push(label(r.asset));
    else if (!f.reliable) left.push(label(r.asset));
    else rows.push(`${label(r.asset)} ${fmtPrice(r.price)}: ${fmtPrice(f.lo, r.price)} to ${fmtPrice(f.hi, r.price)}`);
  }
  const t = tally?.[24];
  return { title: `Ranges to ${new Date(nowMs + 24 * HOUR).toISOString().slice(11, 16)} UTC tomorrow`, message: [
    rows.length ? 'Where the price should be 24 hours from now, about 8 times in 10:' : 'No coin has a range that has held well enough lately.',
    ...rows,
    left.length ? `Left out, their ranges missed too often lately: ${left.join(', ')}.` : '',
    missing.length ? `No range, the price data was not there: ${missing.join(', ')}.` : '',
    t?.total ? `Record: ${t.held} of ${t.total} held.` : '',
    'This does not say up or down.'
  ].filter(Boolean).join('\n') };
}

// ---- the job ----------------------------------------------------------------------------------------

function monthFile(dir, kind, ms) { return join(dir, `${kind}-${new Date(ms).toISOString().slice(0, 7)}.ndjson`); }
function loadMem(dir) { const p = join(dir, 'state.json'); if (!existsSync(p)) return {}; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } }
function saveMem(dir, mem) { const p = join(dir, 'state.json'), tmp = `${p}.tmp`; writeFileSync(tmp, JSON.stringify(mem)); renameSync(tmp, p); }
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
const toBars = (k, nowMs) => (Array.isArray(k) ? k : []).filter((x) => Number(x[6]) < nowMs)
  .map((x) => ({ t: Number(x[6]) + 1, h: Number(x[2]), l: Number(x[3]), c: Number(x[4]) }));

export async function runWatch({ fetchJson, readSupply, post, dataDir, now = Date.now(), forceDigest = false, phoneHours = null, log = console.log, P = PROTOCOL }) {
  mkdirSync(dataDir, { recursive: true });
  const klines = async (sym) => toBars(await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${sym}USDT&interval=1h&limit=${P.history_hours}`), now);

  // Market members: largest by circulating supply x current mark price, among coins with a USDT perp.
  let supply = {}, members = [];
  try {
    supply = await readSupply();
    const prem = await fetchJson(`${FAPI}/fapi/v1/premiumIndex`);
    const mark = new Map((Array.isArray(prem) ? prem : []).filter((x) => x.symbol?.endsWith('USDT')).map((x) => [x.symbol.slice(0, -4), Number(x.markPrice)]));
    members = Object.entries(supply).filter(([s, q]) => !NON_MARKET.has(s) && q > 0 && mark.get(s) > 0)
      .sort((a, b) => b[1] * mark.get(b[0]) - a[1] * mark.get(a[0])).slice(0, P.market_members).map(([s]) => s);
  } catch (e) { log(`range-watch market members: ${e.message || e}`); }

  const mem = loadMem(dataDir);
  const targetT = Math.floor(now / HOUR) * HOUR;
  const owed = (mem.sent || []).flatMap((s) => Object.keys(s.basket || {}));
  const syms = [...new Set([...ASSETS, ...members, ...owed])];
  const series = Object.fromEntries((await pool(syms, 6, async (s) => {
    try { return [s, await klines(s)]; } catch (e) { log(`range-watch ${s}: ${e.message || e}`); return [s, []]; }
  })));
  // A member short of the window would cut the index's history to its own; drop it instead.
  const full = members.filter((s) => series[s].at(-1)?.t === targetT && contiguous(series[s]).length >= P.history_hours * 0.9);
  const index = marketIndex(Object.fromEntries(full.map((s) => [s, contiguous(series[s])])), supply);

  const results = [];
  for (const a of [...ASSETS, MARKET]) {
    const bars = a === MARKET ? index : series[a];
    if (bars.length && bars.at(-1).t !== targetT) {
      results.push({ asset: a, error: 'latest completed hour unavailable' });
      continue;
    }
    const f = forecastSeries(bars, P);
    results.push(f.error ? { asset: a, error: f.error } : { asset: a, t: f.t, price: f.price, horizons: f.horizons, bars: f.bars, ...(a === MARKET ? { memberCount: full.length } : {}) });
  }

  // Settle ranges already pushed.
  const closes = Object.fromEntries(Object.entries(series).map(([asset, bars]) =>
    [asset, new Map(bars.map((bar) => [bar.t, bar.c]))]));
  const closeAt = (asset, t, basket) => {
    if (asset !== MARKET) return closes[asset]?.get(t);
    let total = 0;
    for (const [symbol, quantity] of Object.entries(basket)) {
      const price = closes[symbol]?.get(t);
      if (!(price > 0)) return null;
      total += quantity * price;
    }
    return total;
  };
  const { keep, settled, unscored } = settleSent(mem.sent, closeAt, now);
  if (unscored.length) appendFileSync(monthFile(dataDir, 'unscored', now), unscored.map((s) => JSON.stringify(s)).join('\n') + '\n');
  const tally = mem.tally || {};
  for (const s of unscored) {
    tally[s.H] ??= { held: 0, total: 0 };
    tally[s.H].unscored = (tally[s.H].unscored || 0) + 1;
  }
  for (const s of settled) {
    tally[s.H] = tally[s.H] || { held: 0, total: 0 };
    tally[s.H].total++; if (s.held) tally[s.H].held++;
  }
  if (settled.length) appendFileSync(monthFile(dataDir, 'settled', now), settled.map((s) => JSON.stringify(s)).join('\n') + '\n');

  const slim = results.map(({ bars, ...r }) => r);
  appendFileSync(monthFile(dataDir, 'runs', now), JSON.stringify({ at: new Date(now).toISOString(), protocol: P.id, members: full, results: slim }) + '\n');

  const latestT = Math.max(...results.filter((r) => finite(r.t)).map((r) => r.t));
  const hourUtc = new Date(latestT).getUTCHours();
  const due = finite(latestT) && P.digest_hours.includes(hourUtc);
  let pushed = false, digest = null, issued = null;
  if ((due || forceDigest) && finite(latestT) && mem.lastDigestT !== latestT) {
    digest = formatDigest(slim, tally, latestT, P);
    const newSent = [];
    for (const r of slim) for (const H of P.horizons) {
      const f = r.horizons?.[H];
      if (f?.reliable) newSent.push({ asset: r.asset, H, t: r.t, model: f.model, price: r.price, lo: f.lo, hi: f.hi,
        ...(r.asset === MARKET ? { basket: Object.fromEntries(full.map((s) => [s, supply[s]])) } : {}) });
    }
    // Issued means scored, whatever happens to the phone. A record that only
    // held the ranges ntfy accepted would leave out the hours it was down.
    // Without a sender this is a preview, which issues nothing.
    if (post) { keep.push(...newSent); mem.lastDigestT = latestT; }
    // phoneHours: the phone gets the short daily one, at those hours only.
    const loud = forceDigest || !phoneHours || phoneHours.includes(hourUtc);
    if (post && loud) mem.owed = { ...(phoneHours ? formatDaily(slim, tally, latestT) : digest), t: latestT };
    issued = post ? newSent : [];
  }
  // A refused note is tried again on the next two hourly runs, then dropped:
  // its ranges end at a fixed hour, so a late copy is still true but less useful.
  if (post && mem.owed) {
    const late = now - mem.owed.t >= HOUR;
    if (now - mem.owed.t >= 3 * HOUR) { log('range-watch: the note could not be delivered, dropped'); mem.owed = null; }
    else {
      try {
        await post({ title: mem.owed.title, message: late ? `${mem.owed.message}\n(Delayed: made at ${new Date(mem.owed.t).toISOString().slice(11, 16)} UTC.)` : mem.owed.message });
        pushed = true; mem.owed = null;
      } catch (e) { log(`range-watch push failed: ${e.message || e}`); }
    }
  }
  if (digest) appendFileSync(monthFile(dataDir, 'digests', now), JSON.stringify({ at: new Date(now).toISOString(), t: latestT, pushed, ...digest, sent: issued }) + '\n');
  mem.sent = keep; mem.tally = tally;
  saveMem(dataDir, mem);

  const cells = slim.flatMap((r) => (r.horizons ? P.horizons.map((H) => r.horizons[H]).filter(Boolean) : []));
  log(`range-watch ${new Date(targetT).toISOString()}: ${slim.filter((r) => !r.error).length}/${slim.length} series, `
    + `market members ${full.length}, reliable ${cells.filter((c) => c.reliable).length}/${cells.length}, settled ${settled.length}`
    + `${digest ? `, digest ${pushed ? 'pushed' : 'not pushed'}` : ''}`
    + `${slim.filter((r) => r.error).length ? `, errors: ${slim.filter((r) => r.error).map((r) => `${r.asset} ${r.error}`).join('; ')}` : ''}`);
  return { results: slim, digest, pushed, settled, unscored, members: full };
}

async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-range-watch/1' } });
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  return null;
}

function ntfyPoster(topic) {
  return async ({ title, message }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: message, signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: 'straight_ruler' }
      });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    } finally { clearTimeout(t); }
  };
}

async function readSupplyLive() {
  const { d1 } = await import('./d1-client.mjs');
  const env = { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID: process.env.FCS_D1_DATABASE_ID };
  const rows = await d1(env, 'SELECT symbol, circulating_supply FROM asset_supply_snapshot WHERE circulating_supply > 0 LIMIT 500');
  return Object.fromEntries(rows.map((r) => [String(r.symbol).toUpperCase().replace(/USDT$/, ''), Number(r.circulating_supply)]));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dataDir = process.env.RANGE_DATA_DIR || '/var/lib/fcs-range-watch';
  const topic = process.env.NTFY_TOPIC;
  const push = process.env.RANGE_PUSH !== 'off';
  runWatch({ fetchJson: fetchJsonLive, readSupply: readSupplyLive, post: push && topic ? ntfyPoster(topic) : null, dataDir,
    forceDigest: process.env.RANGE_FORCE_DIGEST === '1', phoneHours: RANGE_PHONE_HOURS })
    .then(({ results }) => process.exit(results.some((r) => !r.error) ? 0 : 1))
    .catch((e) => { console.error(`range-watch failed: ${e?.stack || e}`); process.exit(1); });
}
