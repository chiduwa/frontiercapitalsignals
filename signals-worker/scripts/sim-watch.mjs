// Simulation watch: which price simulations are playing out. Daily at 00:40 UTC on the host; Monday push.
//
// Kwame, 2026-12-17: "take a look back at the simulations we made and see which ones are playing out to inform us on
// what to expect (be doing this automatically). run more simulations if you have to".
//
// Three jobs, one file (forecasting lab E060, PREREG committed before the replay):
//  1. ISSUE. Every Monday, from Sunday's close, three simulation families for the 8 tracked coins plus NEAR at 7, 14 and 30
//     days. Each is written once to an append-only log with its sha256 and never reissued:
//       VH  volatility-scaled history: every past window of the coin's own history, its path scaled by today's volatility
//           over the volatility then (E048's "random periods", all of them).
//       AN  similar past patterns: E048's construction unchanged (60-day z path, RMS distance, 20 nearest, no two within
//           30 days), the 20 paths scaled the same way.
//       Z0  no drift: a normal random walk at today's volatility.
//  2. SCORE. Every day, every open simulation (these weekly ones and the lab's frozen ones in sim-registry.json: E048,
//     E010, E011, E017) gets "where is the price now inside its spread at the same elapsed time": a percentile, labelled
//     on track (25-75), running below/above (10-25, 75-90) or off track (outside 10-90). On a target date the final
//     percentile, whether the 80% range (10-90) held, and the quantile loss are written once to settled-YYYY.ndjson.
//  3. TELL. Monday ~00:45 UTC: what matured, each family's record (ranges held / issued, and whether outcomes keep landing
//     on one side), what is running, and the next 7/14/30 days from the family with the best record.
//
// What it does not claim: the simulation that has tracked best so far is not a better guide to the rest (lab E048, 0 of
// 24). A family's coverage over many issues is what counts. Every range is about size, not direction.
// The replay (`node scripts/sim-watch.mjs replay <closesDir> <out.ndjson>`) runs this same engine on history for E060.
// No D1 writes, no orders.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { splitMessage } from './levels-watch.mjs';
import { phone } from '../push-policy.js';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DAY = 86_400_000;
export const QS = Object.freeze(Array.from({ length: 19 }, (_, i) => Math.round(5 * (i + 1)) / 100));
export const SIM = Object.freeze({
  id: 'sim-watch-v1',
  assets: ['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HYPE', 'HBAR', 'ARB', 'NEAR'],
  horizons: [7, 14, 30],
  L: 60, K: 20, space: 30,
  minHistory: 365,
  families: { VH: 'plain history (vol-scaled)', AN: 'similar past patterns', Z0: 'no-drift random walk' },
  issueLateHours: 36,           // an issue is made only while Sunday's close is at most this old
  digestWeekday: 1              // Monday (UTC)
});
const finite = Number.isFinite;

// ---- engine (pure) ----------------------------------------------------------------------------------

// Acklam's inverse normal CDF (relative error < 1.2e-9).
export function invNorm(p) {
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// numpy's default (linear) quantile of an ascending array.
export function quantileSorted(s, p) {
  if (!s.length) return NaN;
  const pos = (s.length - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

// series: [{day:'YYYY-MM-DD', c}] ascending; gaps are filled with NaN so index = calendar day.
export function toDaily(series) {
  const m = new Map(series.filter((x) => x && x.c > 0).map((x) => [x.day, +x.c]));
  if (!m.size) return [];
  const days = [...m.keys()].sort(); const out = [];
  for (let t = Date.parse(days[0] + 'T00:00:00Z'), end = Date.parse(days[days.length - 1] + 'T00:00:00Z'); t <= end; t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10); out.push({ day, c: m.has(day) ? m.get(day) : NaN });
  }
  return out;
}

// sig[t]: sd (ddof 1) of the L daily log returns ending at t; Z[t]: the window's log path minus its end, over sig[t] (E048).
export function prepare(daily, L = SIM.L) {
  const n = daily.length, lp = daily.map((x) => Math.log(x.c));
  const fin = lp.map((x) => finite(x)); const cf = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) cf[i + 1] = cf[i] + (fin[i] ? 1 : 0);
  const sig = new Float64Array(n).fill(NaN), Z = new Array(n).fill(null);
  for (let t = L; t < n; t++) {
    if (cf[t + 1] - cf[t - L] !== L + 1) continue;
    let m = 0; for (let j = t - L + 1; j <= t; j++) m += lp[j] - lp[j - 1]; m /= L;
    let v = 0; for (let j = t - L + 1; j <= t; j++) v += (lp[j] - lp[j - 1] - m) ** 2;
    const sd = Math.sqrt(v / (L - 1));
    if (!(sd > 0)) continue;
    sig[t] = sd; const z = new Float64Array(L + 1);
    for (let j = 0; j <= L; j++) z[j] = (lp[t - L + j] - lp[t]) / sd;
    Z[t] = z;
  }
  return { days: daily.map((x) => x.day), lp, sig, Z, cf, n, L };
}
const forwardOk = (A, s, H) => s + H < A.n && A.cf[s + H + 1] - A.cf[s + 1] === H;

function perDayQuantiles(paths, H) {
  const q = [];
  for (let d = 0; d < H; d++) { const col = paths.map((p) => p[d]).sort((x, y) => x - y); q.push(QS.map((p) => quantileSorted(col, p))); }
  return q;
}
function scaledPath(A, s, t, H) {
  const k = A.sig[t] / A.sig[s], p = new Float64Array(H);
  for (let d = 1; d <= H; d++) p[d - 1] = (A.lp[s + d] - A.lp[s]) * k;
  return p;
}
// Candidate window ends for an issue at t: sigma and Z defined, H forward closes, and the forward window ends by t.
function candidates(A, t, H) {
  const c = [];
  for (let s = A.L; s <= t - H; s++) if (A.Z[s] && forwardOk(A, s, H)) c.push(s);
  return c;
}
export function engineVH(A, t, H) {
  const c = candidates(A, t, H);
  if (c.length < 30 || !(A.sig[t] > 0)) return null;
  return { q: perDayQuantiles(c.map((s) => scaledPath(A, s, t, H)), H), n: c.length };
}
export function engineAN(A, t, H, K = SIM.K, space = SIM.space) {
  const c = candidates(A, t, H);
  if (c.length < K || !A.Z[t]) return null;
  const zt = A.Z[t];
  const dist = c.map((s) => { const z = A.Z[s]; let e = 0; for (let j = 0; j < zt.length; j++) e += (z[j] - zt[j]) ** 2; return Math.sqrt(e / zt.length); });
  const order = c.map((s, i) => i).sort((i, j) => dist[i] - dist[j] || i - j);
  const picked = [];
  for (const i of order) { const s = c[i]; if (picked.every((p) => Math.abs(s - p.s) > space)) picked.push({ s, d: dist[i] }); if (picked.length === K) break; }
  if (picked.length < K) return null;
  return { q: perDayQuantiles(picked.map((p) => scaledPath(A, p.s, t, H)), H), n: K, ends: picked.map((p) => A.days[p.s]), dist: picked.map((p) => +p.d.toFixed(4)) };
}
export function engineZ0(A, t, H) {
  if (!(A.sig[t] > 0)) return null;
  const z = QS.map(invNorm), q = [];
  for (let d = 1; d <= H; d++) q.push(z.map((x) => A.sig[t] * Math.sqrt(d) * x));
  return { q, n: 0 };
}
export function issueAt(A, t, H) {
  return { VH: engineVH(A, t, H), AN: engineAN(A, t, H), Z0: engineZ0(A, t, H) };
}

// Percentile of outcome y (log return) inside 19 quantiles; outside the 5-95 grid it is reported as 2.5 / 97.5.
export function pitOf(q, y) {
  if (!finite(y) || !q || q.some((x) => !finite(x))) return NaN;
  if (y < q[0]) return 0.025;
  if (y > q[18]) return 0.975;
  for (let i = 0; i < 18; i++) {
    if (y <= q[i + 1]) { const w = q[i + 1] > q[i] ? (y - q[i]) / (q[i + 1] - q[i]) : 0.5; return QS[i] + w * (QS[i + 1] - QS[i]); }
  }
  return 0.95;
}
export function pinball(q, y) {
  let s = 0; for (let i = 0; i < 19; i++) { const e = y - q[i]; s += Math.max(QS[i] * e, (QS[i] - 1) * e); }
  return s / 19;
}
export const cover80 = (q, y) => y >= q[1] && y <= q[17];      // 10% .. 90%
export function trackLabel(p) {
  if (!finite(p)) return 'no price';
  if (p < 0.10) return 'off track, below';
  if (p < 0.25) return 'running below';
  if (p <= 0.75) return 'on track';
  if (p <= 0.90) return 'running above';
  return 'off track, above';
}
// Spread at elapsed day e (1-based) of a target-only simulation whose first target is at day T: median x e/T plus the
// deviation from the median x sqrt(e/T). A Brownian-scaling approximation; marked approximate wherever it is shown.
export function scaleBack(q, e, T) {
  const f = Math.min(1, Math.max(0, e / T)), med = q[9];
  return q.map((x) => med * f + (x - med) * Math.sqrt(f));
}

// ---- reading simulations at a date ------------------------------------------------------------------

const dayNum = (day) => Math.round(Date.parse(String(day).slice(0, 10) + 'T00:00:00Z') / DAY);
const isoDay = (n) => new Date(n * DAY).toISOString().slice(0, 10);

// For one simulation (registry or live) and a price series (Map day -> close): its state on the latest closed day.
// Returns { latestDay, elapsed, pct, approx, matured: [{target, pct, held, loss, y}] }.
export function readSim(sim, prices, latestDay = null) {
  const startDay = dayNum(sim.kind === 'live' ? sim.ref_day : (sim.start_day || sim.ref_day));
  let latest = latestDay;
  if (!latest) { const known = [...prices.keys()].filter((d) => prices.get(d) > 0).sort(); latest = known[known.length - 1]; }
  if (!latest) return null;
  const ln = dayNum(latest);
  const y = Math.log(prices.get(latest) / sim.ref);
  const out = { latestDay: latest, price: prices.get(latest), ret: y, matured: [] };
  const targets = sim.days.map((d, i) => {
    const close = sim.settle_days?.[i] || d;
    return { d, i, close, n: dayNum(close) };
  });
  for (const tg of targets) {
    if (tg.n > ln || !(prices.get(tg.close) > 0)) continue;
    const yt = Math.log(prices.get(tg.close) / sim.ref);
    if (sim.kind === 'point') { out.matured.push({ target: tg.d, level: sim.levels[tg.i], gap: prices.get(tg.close) / sim.levels[tg.i] - 1 }); continue; }
    const isEnd = sim.kind === 'target-only' || tg.i === targets.length - 1;
    if (!isEnd) continue;
    const q = sim.q[tg.i];
    out.matured.push({ target: tg.d, closeDay: tg.close, pct: pitOf(q, yt), held: cover80(q, yt), loss: pinball(q, yt), y: yt });
  }
  const open = targets.filter((tg) => tg.n > ln);
  if (!open.length) return out;
  out.nextTarget = open[0].d;
  if (sim.kind === 'point') { out.gapToNext = prices.get(latest) / sim.levels[open[0].i] - 1; return out; }
  if (sim.kind === 'per-day' || sim.kind === 'live') {
    const idx = targets.findIndex((tg) => tg.n === ln);
    if (idx >= 0) { out.pct = pitOf(sim.q[idx], y); out.approx = false; }
    else if (ln < targets[0].n) { out.pct = NaN; }
    return out;
  }
  // On the observation date use the actual frozen quantiles, even if later targets remain open.
  const exact = targets.find((tg) => tg.n === ln);
  if (exact) { out.pct = pitOf(sim.q[exact.i], y); out.approx = false; return out; }
  const e = ln - startDay, T = open[0].n - startDay;
  if (e > 0 && T > 0) { out.pct = pitOf(scaleBack(sim.q[open[0].i], e, T), y); out.approx = true; }
  return out;
}

// ---- formatting ----------------------------------------------------------------------------------------

export function fmtPrice(x) {
  if (!finite(x)) return '?';
  if (x >= 1e12) return (x / 1e12).toFixed(2) + 'T';
  if (x >= 1e9) return (x / 1e9).toFixed(1) + 'B';
  if (x >= 10000) return (x / 1000).toFixed(1) + 'k';
  if (x >= 100) return x.toFixed(0);
  if (x >= 1) return x.toFixed(2);
  return x.toPrecision(3);
}
const ord = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
export const pctTxt = (p) => (finite(p) ? (p <= 0.025 ? '<5th' : p >= 0.975 ? '>95th' : ord(Math.round(100 * p))) : '?');

export function familyRecord(settled) {
  const rec = {};
  for (const s of settled) {
    if (s.family == null || s.held == null) continue;
    const r = (rec[s.family] ||= { n: 0, held: 0, pit: 0, below: 0 });
    r.n++; r.held += s.held ? 1 : 0; r.pit += s.pct; r.below += s.pct < 0.5 ? 1 : 0;
  }
  for (const r of Object.values(rec)) r.meanPit = r.pit / r.n;
  return rec;
}

// Pick the family whose 80% ranges have held closest to 80% with outcomes centred, given at least `min` matured;
// otherwise the replay's best (evidence file), otherwise VH.
export function bestFamily(rec, evidence, min = 20) {
  const live = Object.entries(rec).filter(([f, r]) => ['VH', 'AN', 'Z0'].includes(f) && r.n >= min)
    .map(([f, r]) => [f, Math.abs(r.held / r.n - 0.8) + Math.abs(r.meanPit - 0.5)]).sort((a, b) => a[1] - b[1]);
  if (live.length) return { family: live[0][0], basis: 'forward record' };
  return { family: evidence?.replay_best || 'VH', basis: evidence?.replay_best ? 'replay 2021-26' : 'default' };
}

// Kwame, 2026-12-21: "can they be concise and use simple words". One short push: where prices sit against the
// simulations still running, what finished this week, and each coin's likely range. Per-simulation detail stays in
// snapshot.json and the lab. A "simulated range" is a simulation's 80% range (10th to 90th percentile): what the
// model expects 8 in 10 times, which is not what has happened (Codex review, 2026-12-21).
export function formatDigest({ running, week, all, ranges }) {
  const L = [], n = running.n, plural = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  if (n) {
    const side = running.below >= (2 / 3) * n ? ['lower', running.below, running.under] : running.above >= (2 / 3) * n ? ['higher', running.above, running.over] : null;
    // Mixed signs are not "close": half could be far above and half far below.
    L.push(side ? `Prices are ${side[0]} than ${side[1] === n ? `all ${n}` : `${side[1]} of ${n}`} running simulations expected${side[2] ? `, and outside the simulated range in ${side[2]}` : ''}.`
      : `Mixed: prices are lower than ${running.below} of ${n} running simulations expected and higher than ${running.above}. ${running.inside} of ${n} are still inside their simulated range.`);
  }
  if (running.stale) L.push(`${plural(running.stale, 'simulation')} left out: no recent price.`);
  const misses = (r) => {
    const out = r.n - r.held;
    if (!out) return '';
    if (!r.higher) return out === 1 ? ' The other one ended lower.' : ` The other ${out} all ended lower.`;
    if (!r.lower) return out === 1 ? ' The other one ended higher.' : ` The other ${out} all ended higher.`;
    return ` Of the other ${out}, ${r.lower} ended lower and ${r.higher} higher.`;
  };
  L.push(week.n ? `Finished this week: ${week.held} of ${plural(week.n, 'simulation')} ended inside their simulated range.${misses(week)}` : 'Nothing finished this week.');
  if (all.n > week.n) L.push(`So far: ${all.held} of ${all.n} inside. If the ranges were right, about ${Math.round(0.8 * all.n)} would be.`);
  else if (week.n >= 5) L.push(`If the ranges were right, about ${Math.round(0.8 * week.n)} would be inside.`);
  if (ranges.length) {
    L.push('', 'Range covering 8 in 10 simulated paths, next 7 days / 30 days:');
    for (const r of ranges) L.push(r.missing ? `${r.asset} unavailable this week` : `${r.asset} ${r.short} / ${r.long}`);
  }
  const poor = all.n >= 20 && all.held / all.n < 0.7;
  L.push('', `These show how far prices may move, not which way.${poor ? ' So far real prices have left the ranges more often than that.' : ''} Not financial advice.`);
  return { title: 'Simulations this week', message: L.join('\n') };
}

// ---- I/O --------------------------------------------------------------------------------------------

const SYMBOL_SOURCE = { HYPE: 'hyperliquid' };
async function binanceDaily(fetchJson, sym, sinceDay, nowMs) {
  const out = []; let start = Date.parse(sinceDay + 'T00:00:00Z');
  for (let page = 0; page < 12; page++) {
    const k = await fetchJson(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=1d&startTime=${start}&limit=1000`);
    if (!Array.isArray(k) || !k.length) break;
    for (const x of k) if (+x[6] < nowMs) out.push({ day: new Date(+x[0]).toISOString().slice(0, 10), c: +x[4], h: +x[2], l: +x[3] });
    if (k.length < 1000) break;
    start = +k[k.length - 1][0] + DAY;
  }
  return out;
}
async function hyperliquidDaily(postJson, coin, sinceDay, nowMs) {
  const k = await postJson('https://api.hyperliquid.xyz/info', { type: 'candleSnapshot', req: { coin, interval: '1d', startTime: Date.parse(sinceDay + 'T00:00:00Z'), endTime: nowMs } });
  return (Array.isArray(k) ? k : []).filter((x) => +x.T < nowMs).map((x) => ({ day: new Date(+x.t).toISOString().slice(0, 10), c: +x.c, h: +x.h, l: +x.l }));
}
// Daily candles with their high and low, from the same two feeds the simulations use (seasonal-watch.mjs keeps its own cache).
export const dailyBars = (asset, { fetchJson, postJson, sinceDay, nowMs }) => (SYMBOL_SOURCE[asset] === 'hyperliquid'
  ? hyperliquidDaily(postJson, asset, sinceDay, nowMs) : binanceDaily(fetchJson, asset, sinceDay, nowMs));
async function cmcTotal(fetchJson, sinceDay, nowMs) {
  const js = await fetchJson(`https://api.coinmarketcap.com/data-api/v3/global-metrics/quotes/historical?format=chart_crypto_details&interval=1d&timeStart=${Math.floor(Date.parse(sinceDay + 'T00:00:00Z') / 1000)}&timeEnd=${Math.floor(nowMs / 1000)}`);
  return (js?.data?.quotes || []).map((x) => ({ day: isoDay(dayNum(String(x.timestamp).slice(0, 10)) - 1), c: +x.quote?.[0]?.totalMarketCap }));
}
async function yahooDaily(fetchJson, ticker, nowMs) {
  const js = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=2y&interval=1d`);
  const r = js?.chart?.result?.[0]; if (!r) return [];
  const close = r.indicators?.quote?.[0]?.close || [];
  const today = new Date(nowMs).toISOString().slice(0, 10);       // only sessions that closed before this UTC day
  return r.timestamp.map((t, i) => ({ day: new Date(t * 1000).toISOString().slice(0, 10), c: close[i] })).filter((x) => x.c > 0 && x.day < today);
}
const YAHOO = { SPX: '^GSPC', IXIC: '^IXIC', RUT: '^RUT' };

// A daily close is known only after its UTC date ends. Check cached and
// newly downloaded rows alike, before choosing a fetch cursor or scoring.
export function completedDay(d, today) {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && d < today &&
    finite(dayNum(d)) && isoDay(dayNum(d)) === d;
}

// Closes cache per asset in dataDir/closes/<ASSET>.json; each run refetches only the last 40 days.
async function loadCloses(asset, { fetchJson, postJson, dataDir, nowMs }) {
  const dir = join(dataDir, 'closes'); mkdirSync(dir, { recursive: true });
  const f = join(dir, `${asset}.json`);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const usable = x => completedDay(x?.day, today) && finite(x.c) && x.c > 0;
  let have = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).filter(usable) : [];
  const since = have.length ? isoDay(dayNum(have[have.length - 1].day) - 40) : '2017-01-01';
  let fresh;
  if (YAHOO[asset]) fresh = await yahooDaily(fetchJson, YAHOO[asset], nowMs);
  else if (asset === 'TOTAL') fresh = await cmcTotal(fetchJson, have.length ? since : '2026-09-01', nowMs);
  else if (SYMBOL_SOURCE[asset] === 'hyperliquid') fresh = await hyperliquidDaily(postJson, asset, have.length ? since : '2024-11-01', nowMs);
  else fresh = await binanceDaily(fetchJson, asset, since, nowMs);
  const m = new Map(have.map((x) => [x.day, x.c]));
  for (const x of fresh) if (usable(x)) m.set(x.day, x.c);
  have = [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, c]) => ({ day, c }));
  const tmp = f + '.tmp'; writeFileSync(tmp, JSON.stringify(have)); renameSync(tmp, f);
  return have;
}

function readNdjson(dir, prefix) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((x) => x.startsWith(prefix) && x.endsWith('.ndjson')).sort()
    .flatMap((x) => readFileSync(join(dir, x), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}
const round6 = (q) => q.map((row) => row.map((x) => +x.toFixed(6)));

// Live issues become simulations in the same shape as the registry's per-day ones.
export function liveSims(issues) {
  const out = [], seen = new Set();
  for (const is of issues) for (const f of ['VH', 'AN', 'Z0']) {
    if (seen.has(`${is.id}|${f}`)) continue; seen.add(`${is.id}|${f}`);
    const e = is.engines?.[f]; if (!e) continue;
    const days = Array.from({ length: is.H }, (_, i) => isoDay(dayNum(is.ref_day) + i + 1));
    out.push({ id: `F|${is.ref_day}|${is.asset}|${is.H}|${f}`, lab: 'weekly', family: f, label: `weekly ${f} ${is.H}d from ${is.ref_day}`, asset: is.asset,
      ref: is.ref, ref_day: is.ref_day, kind: 'live', days, q: e.q, H: is.H });
  }
  return out;
}

const lastSundayClose = (now) => isoDay(dayNum(new Date(now).toISOString()) - (new Date(now).getUTCDay() || 7));

export async function runSimWatch({ fetchJson, postJson, post, dataDir, registry, evidence = null, now = Date.now(), forceDigest = false, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const nowMs = now, ym = new Date(nowMs).toISOString().slice(0, 7);
  const statePath = join(dataDir, 'state.json');
  const save = () => { writeFileSync(statePath + '.tmp', JSON.stringify(state)); renameSync(statePath + '.tmp', statePath); };
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { digests: [], issuedRefs: [] };
  const assets = new Set([...SIM.assets, ...registry.sims.map((s) => s.asset)]);
  const prices = {}; const errors = [];
  for (const a of assets) {
    try { prices[a] = await loadCloses(a, { fetchJson, postJson, dataDir, nowMs }); }
    catch (e) { errors.push(`${a}: ${e.message || e}`); log(`closes ${a} failed: ${e.message || e}`); }
  }
  // 1. issue (Monday, from Sunday's close, once)
  const issued = [];
  // Recover partial writes using the immutable issue IDs even if state.json was never updated.
  const issues = readNdjson(dataDir, 'issues-');
  const written = new Set(issues.map((row) => row.id));
  const lastSunday = lastSundayClose(nowMs);
  const sundayCloseMs = (dayNum(lastSunday) + 1) * DAY;
  const fresh = nowMs - sundayCloseMs <= SIM.issueLateHours * 3_600_000;
  const issueId = (a, H) => `F|${lastSunday}|${a}|${H}`;
  const complete = (a) => SIM.horizons.every((H) => written.has(issueId(a, H)));
  if (fresh && !SIM.assets.every(complete)) {
    for (const a of SIM.assets) {
      if (complete(a)) continue;
      const series = prices[a]; if (!series?.length) continue;
      const daily = toDaily(series); const t = daily.findIndex((x) => x.day === lastSunday);
      if (t < 0 || !finite(daily[t].c) || t < SIM.minHistory) { log(`${a}: no issue (${t < 0 ? 'no Sunday close' : 'short history'})`); continue; }
      const A = prepare(daily.slice(0, t + 1));
      if (!(A.sig[t] > 0)) { errors.push(`${a}: incomplete volatility history`); continue; }
      for (const H of SIM.horizons) {
        if (written.has(issueId(a, H))) continue;
        const eng = issueAt(A, t, H);
        const engines = {};
        for (const [f, e] of Object.entries(eng)) if (e) engines[f] = { ...e, q: round6(e.q) };
        const rec = { id: `F|${lastSunday}|${a}|${H}`, protocol: SIM.id, ref_day: lastSunday, asset: a, H, ref: daily[t].c, sig: A.sig[t], engines, issued_at: new Date(nowMs).toISOString() };
        rec.sha256 = createHash('sha256').update(JSON.stringify(rec)).digest('hex');
        appendFileSync(join(dataDir, `issues-${lastSunday.slice(0, 4)}.ndjson`), JSON.stringify(rec) + '\n');
        issued.push(rec); issues.push(rec); written.add(rec.id);
      }
    }
    if (SIM.assets.every(complete) && !state.issuedRefs.includes(lastSunday)) {
      state.issuedRefs.push(lastSunday); state.issuedRefs = state.issuedRefs.slice(-60);
    }
    log(`issued ${issued.length} from the ${lastSunday} close`);
  }
  // 2. score
  const sims = [...registry.sims, ...liveSims(issues)];
  const settledPrev = readNdjson(dataDir, 'settled-'); const seen = new Set(settledPrev.map((s) => `${s.id}|${s.target}`));
  const newlySettled = [], reads = [];
  const priceMaps = Object.fromEntries(Object.entries(prices).filter(([, s]) => s?.length)
    .map(([a, s]) => [a, { m: new Map(s.map((x) => [x.day, x.c])), latest: s[s.length - 1].day }]));
  for (const sim of sims) {
    const pm = priceMaps[sim.asset]; if (!pm) continue;
    const r = readSim(sim, pm.m, pm.latest); if (!r) continue;
    reads.push({ sim, r });
    for (const mt of r.matured) {
      const key = `${sim.id}|${mt.target}`; if (seen.has(key)) continue;
      const row = { id: sim.id, lab: sim.lab, family: sim.lab === 'weekly' ? sim.family : `${sim.lab}:${sim.family}`, asset: sim.asset, target: mt.target, settled_at: new Date(nowMs).toISOString(), ...mt };
      appendFileSync(join(dataDir, `settled-${ym}.ndjson`), JSON.stringify(row) + '\n'); seen.add(key); newlySettled.push(row);
    }
  }
  const settled = [...settledPrev, ...newlySettled];
  // 3. snapshot for the dashboard / debugging, and the Monday digest
  const snapshot = { at: new Date(nowMs).toISOString(), errors, open: reads.filter(({ r }) => r.nextTarget).map(({ sim, r }) => ({ id: sim.id, asset: sim.asset, label: sim.label, next: r.nextTarget, pct: r.pct, approx: r.approx, price: r.price, gapToNext: r.gapToNext })) };
  writeFileSync(join(dataDir, 'snapshot.json.tmp'), JSON.stringify(snapshot)); renameSync(join(dataDir, 'snapshot.json.tmp'), join(dataDir, 'snapshot.json'));
  const isDigestDay = new Date(nowMs).getUTCDay() === SIM.digestWeekday;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  let sent = false, digest = null;
  // Resume the identical digest after delivery failures, including on the next daily timer.
  if (state.pending && (dayNum(today) - dayNum(state.pending.day) >= 7 || (isDigestDay && state.pending.day !== today))) delete state.pending;
  if ((isDigestDay && !state.digests.includes(today)) || forceDigest || state.pending) {
    digest = state.pending?.digest || buildDigest({ nowMs, settled, reads, evidence });
    if (post) {
      const batch = state.pending ||= { day: today, digest, parts: splitMessage(digest), sent: 0 };
      save();
      try {
        while (batch.sent < batch.parts.length) {
          await post(batch.parts[batch.sent]);
          batch.sent++;
          save();
        }
        sent = true;
        state.digests.push(batch.day);
        state.digests = state.digests.slice(-30);
        delete state.pending;
      } catch (e) { errors.push(`ntfy: ${e.message || e}`); log(`push failed: ${e.message || e}`); }
    }
  }
  save();
  return { issued, newlySettled, reads, digest, sent, errors };
}

export function buildDigest({ nowMs, settled, reads, evidence = null }) {
  const weekAgo = new Date(nowMs - 7 * DAY).toISOString().slice(0, 10);
  const tally = (rows) => {
    const r = { n: 0, held: 0, lower: 0, higher: 0 };
    for (const s of rows) {
      if (s.held == null) continue;
      r.n++;
      if (s.held) r.held++; else if (finite(s.pct) && s.pct >= 0.5) r.higher++; else r.lower++;
    }
    return r;
  };
  // By the day each simulation ended, not the day it was scored: a late catch-up is not this week's news.
  const today = new Date(nowMs).toISOString().slice(0, 10);
  // A Monday digest covers last Monday through Sunday. Today's candle
  // is unfinished. Future ledger entries cannot affect family selection.
  const closed = settled.filter(s => completedDay(s.closeDay || s.target, today));
  const week = tally(closed.filter(s => (s.closeDay || s.target) >= weekAgo)), all = tally(closed);
  // A reading on an old close (a feed that missed days) is left out, not shown as today's. Stock indexes skip weekends.
  const live = reads.filter(({ r }) => r.nextTarget && finite(r.pct));
  const fresh = live.filter(({ sim, r }) => completedDay(r.latestDay, today) && dayNum(today) - dayNum(r.latestDay) <= (YAHOO[sim.asset] ? 4 : 2));
  const open = fresh.map(({ r }) => r.pct);
  const running = { n: open.length, below: open.filter((p) => p < 0.5).length, above: open.filter((p) => p >= 0.5).length,
    under: open.filter((p) => p < 0.1).length, over: open.filter((p) => p > 0.9).length, inside: open.filter((p) => p >= 0.1 && p <= 0.9).length,
    stale: live.length - fresh.length };
  // Ranges from the latest weekly issue of the family whose ranges have held best (plain history until enough have ended).
  const best = bestFamily(familyRecord(closed.filter((s) => s.lab === 'weekly')), evidence);
  const latestRef = lastSundayClose(nowMs), weekly = reads.filter(({ sim }) => sim.lab === 'weekly' && sim.ref_day === latestRef);
  const ranges = [];
  if (weekly.length) for (const a of SIM.assets) {
    const pick = (family) => [7, 30].map((H) => weekly.find(({ sim }) => sim.asset === a && sim.H === H && sim.family === family));
    let rows = pick(best.family);
    if (!rows.every(Boolean)) rows = pick('VH');
    if (!rows.every(Boolean)) { ranges.push({ asset: a, missing: true }); continue; }
    const band = ({ sim }) => { const q = sim.q[sim.H - 1]; return `${fmtPrice(sim.ref * Math.exp(q[1]))}-${fmtPrice(sim.ref * Math.exp(q[17]))}`; };
    ranges.push({ asset: a, short: band(rows[0]), long: band(rows[1]) });
  }
  return formatDigest({ running, week, all, ranges });
}
function median(xs) { const s = xs.filter(finite).sort((a, b) => a - b); return s.length ? quantileSorted(s, 0.5) : NaN; }

// ---- replay for E060 (same engine) ----------------------------------------------------------------
// closesDir holds <ASSET>.json files ([{day, c}]); writes one NDJSON row per issue x asset x horizon x engine.
export function replay(closesDir, outPath, { firstIssue = '2021-01-03', lastTarget = '2026-12-14' } = {}) {
  const rows = [];
  for (const a of SIM.assets) {
    const f = join(closesDir, `${a}.json`); if (!existsSync(f)) continue;
    const daily = toDaily(JSON.parse(readFileSync(f, 'utf8')));
    const A = prepare(daily);
    for (let t = 0; t < daily.length; t++) {
      const day = daily[t].day;
      if (isoDay(dayNum(day) + Math.max(...SIM.horizons)) > lastTarget) break;
      if (day < firstIssue || new Date(day + 'T00:00:00Z').getUTCDay() !== 0 || !finite(daily[t].c) || t < SIM.minHistory) continue;
      for (const H of SIM.horizons) {
        if (isoDay(dayNum(day) + H) > lastTarget || t + H >= daily.length || !finite(daily[t + H].c)) continue;
        // the engine sees only closes up to t: prepare() on a cut series would be identical for indices <= t
        const y = Math.log(daily[t + H].c / daily[t].c);
        for (const [fam, e] of Object.entries(issueAt(A, t, H))) {
          if (!e) continue;
          const q = e.q[H - 1];
          rows.push({ asset: a, issue: day, H, engine: fam, sig: A.sig[t], y, pit: pitOf(q, y), cover80: cover80(q, y), pinball: pinball(q, y), q10: q[1], q50: q[9], q90: q[17], n: e.n });
        }
      }
    }
  }
  writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return rows.length;
}

// ---- CLI ---------------------------------------------------------------------------------------------

async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-sim-watch/1' } });
      if (res.ok) return await res.json();
      if (res.status < 500 && res.status !== 429) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}`);
    } catch (e) { if (i === tries - 1) throw e; } finally { clearTimeout(t); }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`failed ${url.slice(0, 80)}`);
}
async function postJsonLive(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'fcs-sim-watch/1' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}
function ntfyPoster(topic) {
  return async ({ title, message }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: message, signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: 'crystal_ball' }
      });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    } finally { clearTimeout(t); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const here = dirname(fileURLToPath(import.meta.url));
  if (process.argv[2] === 'replay') {
    const n = replay(process.argv[3], process.argv[4]); console.log(`replay rows: ${n}`); process.exit(0);
  }
  const registry = JSON.parse(readFileSync(join(here, 'sim-registry.json'), 'utf8'));
  const evPath = join(here, 'sim-evidence.json');
  const evidence = existsSync(evPath) ? JSON.parse(readFileSync(evPath, 'utf8')) : null;
  const dataDir = process.env.SIM_DATA_DIR || '/var/lib/fcs-sim-watch';
  const topic = process.env.NTFY_TOPIC;
  runSimWatch({ fetchJson: fetchJsonLive, postJson: postJsonLive, post: process.env.SIM_PUSH !== 'off' && topic ? ntfyPoster(topic) : null, dataDir, registry, evidence,
    forceDigest: process.env.SIM_FORCE_DIGEST === '1' })
    .then(async ({ issued, newlySettled, errors, digest, sent }) => {
      console.log(`issued ${issued.length}, newly settled ${newlySettled.length}, digest ${digest ? (sent ? 'sent' : 'built') : 'none'}, errors ${errors.length}`);
      if (digest && process.env.SIM_PRINT === '1') console.log(digest.title + '\n' + digest.message);
      // Time-of-year forecasts (docs/SEASONAL_WATCH.md) run last, in their own folder, only when switched on. Everything above is
      // already saved, so a fault there cannot touch the simulations; it fails the run, which the data watch reports if it lasts.
      let seasonalFailed = false;
      if (process.env.SEASONAL_WATCH === 'on') {
        try {
          const { runSeasonal } = await import('./seasonal-watch.mjs');
          const s = await runSeasonal({ fetchJson: fetchJsonLive, postJson: postJsonLive, dataDir: join(dataDir, 'seasonal'),
            post: phone('season-check', process.env.SIM_PUSH !== 'off' && topic ? ntfyPoster(topic) : null) });
          console.log(`seasonal: issued ${s.issued.length}, missed ${s.missed.length}, settled ${s.settled.length}, digest ${s.digest ? (s.sent ? 'sent' : 'built') : 'none'}, errors ${s.errors.length}`);
          for (const e of s.errors) console.error(`seasonal: ${e}`);
          seasonalFailed = s.errors.length > 3 || s.damaged > 0;
        } catch (e) { seasonalFailed = true; console.error(`seasonal failed: ${e?.stack || e}`); }
      }
      // Codex and Claude picks side by side (docs/PICK_BOARD.md). Reads the season check's frozen rows, so it runs after it.
      let boardFailed = false;
      if (process.env.PICK_BOARD === 'on') {
        try {
          const { runBoard } = await import('./pick-board.mjs');
          const b = await runBoard({ seasonalDir: join(dataDir, 'seasonal'), dataDir: join(dataDir, 'picks'),
            post: phone('pick-board', process.env.SIM_PUSH !== 'off' && topic ? ntfyPoster(topic) : null) });
          console.log(`picks: ${b.added.length} new call(s), ${b.windows.filter((w) => w.ended).length} windows ended, digest ${b.digest ? (b.sent ? 'sent' : 'built') : 'none'}, errors ${b.errors.length}`);
          for (const e of b.errors) console.error(`picks: ${e}`);
        } catch (e) { boardFailed = true; console.error(`picks failed: ${e?.stack || e}`); }
      }
      process.exit(errors.length > 3 || seasonalFailed || boardFailed ? 1 : 0);
    })
    .catch((e) => { console.error(`sim-watch failed: ${e?.stack || e}`); process.exit(1); });
}
