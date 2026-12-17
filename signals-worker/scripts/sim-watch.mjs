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

export function formatDigest({ nowMs, matured, record, running, outlook, evidence, best, plain = null }) {
  const L = [];
  if (plain) L.push(plain);
  const fam = (f) => SIM.families[f] || f;
  if (matured.length) {
    L.push('Scored this week:');
    for (const m of matured) L.push(`- ${m.text}`);
  }
  L.push('Record of 80% ranges at their end dates (held / ended):');
  const keys = Object.keys(record).sort((a, b) => record[b].n - record[a].n);
  for (const f of keys) {
    const r = record[f], side = r.n >= 5 ? (r.below / r.n >= 0.7 ? '; most outcomes BELOW the middle of the spread' : r.below / r.n <= 0.3 ? '; most outcomes ABOVE the middle of the spread' : '') : '';
    const rp = evidence?.replay?.[f] ? `; replay 2021-26 ${Math.round(100 * evidence.replay[f].cover80)}% of ${evidence.replay[f].n}` : '';
    L.push(`- ${fam(f)}: ${r.held}/${r.n}${side}${rp}`);
  }
  if (!keys.length) L.push('- none ended yet');
  if (running.length) {
    L.push('Running now (where price sits inside each simulation\'s spread today):');
    for (const r of running) L.push(`- ${r}`);
  }
  if (outlook.length) {
    L.push(`Next 7 / 14 / 30 days, median [80% range], ${fam(best.family)} (${best.basis}):`);
    for (const o of outlook) L.push(`- ${o}`);
  }
  L.push('Ranges say how far, not which way. The simulation that tracked best so far has not been a better guide to the rest (lab E048, 0 of 24); the family record above is what counts. Not financial advice.');
  const d = new Date(nowMs).toISOString().slice(0, 10);
  return { title: `Simulations: what is playing out (${d})`, message: L.join('\n') };
}

// ---- I/O --------------------------------------------------------------------------------------------

const SYMBOL_SOURCE = { HYPE: 'hyperliquid' };
async function binanceDaily(fetchJson, sym, sinceDay, nowMs) {
  const out = []; let start = Date.parse(sinceDay + 'T00:00:00Z');
  for (let page = 0; page < 12; page++) {
    const k = await fetchJson(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}USDT&interval=1d&startTime=${start}&limit=1000`);
    if (!Array.isArray(k) || !k.length) break;
    for (const x of k) if (+x[6] < nowMs) out.push({ day: new Date(+x[0]).toISOString().slice(0, 10), c: +x[4] });
    if (k.length < 1000) break;
    start = +k[k.length - 1][0] + DAY;
  }
  return out;
}
async function hyperliquidDaily(postJson, coin, sinceDay, nowMs) {
  const k = await postJson('https://api.hyperliquid.xyz/info', { type: 'candleSnapshot', req: { coin, interval: '1d', startTime: Date.parse(sinceDay + 'T00:00:00Z'), endTime: nowMs } });
  return (Array.isArray(k) ? k : []).filter((x) => +x.T < nowMs).map((x) => ({ day: new Date(+x.t).toISOString().slice(0, 10), c: +x.c }));
}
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

// Closes cache per asset in dataDir/closes/<ASSET>.json; each run refetches only the last 40 days.
async function loadCloses(asset, { fetchJson, postJson, dataDir, nowMs }) {
  const dir = join(dataDir, 'closes'); mkdirSync(dir, { recursive: true });
  const f = join(dir, `${asset}.json`);
  let have = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
  const since = have.length ? isoDay(dayNum(have[have.length - 1].day) - 40) : '2017-01-01';
  let fresh;
  if (YAHOO[asset]) fresh = await yahooDaily(fetchJson, YAHOO[asset], nowMs);
  else if (asset === 'TOTAL') fresh = await cmcTotal(fetchJson, have.length ? since : '2026-09-01', nowMs);
  else if (SYMBOL_SOURCE[asset] === 'hyperliquid') fresh = await hyperliquidDaily(postJson, asset, have.length ? since : '2024-11-01', nowMs);
  else fresh = await binanceDaily(fetchJson, asset, since, nowMs);
  const m = new Map(have.map((x) => [x.day, x.c]));
  for (const x of fresh) if (x.c > 0) m.set(x.day, x.c);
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
    digest = state.pending?.digest || buildDigest({ nowMs, settled, reads, prices, evidence });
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

export function buildDigest({ nowMs, settled, reads, prices, evidence }) {
  const weekAgo = new Date(nowMs - 7 * DAY).toISOString().slice(0, 10);
  // record per family: weekly engines by their own name, lab ones grouped by family across labs
  const liveRec = familyRecord(settled.filter((s) => s.lab === 'weekly'));
  const labRec = familyRecord(settled.filter((s) => s.lab !== 'weekly' && s.pct != null).map((s) => ({ ...s, family: `lab ${s.family.split(':')[1]}` })));
  const record = { ...liveRec, ...labRec };
  // matured this week: group lab sims by lab+asset; weekly by horizon+family
  const recent = settled.filter((s) => (s.settled_at || s.target).slice(0, 10) > weekAgo && s.pct != null);
  const byKey = new Map();
  for (const s of recent) { const k = s.lab === 'weekly' ? `weekly ${s.id.split('|')[3]}d ${s.family}` : `${s.lab} ${s.asset} to ${s.target}`; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(s); }
  const matured = [...byKey.entries()].map(([k, rows]) => {
    if (k.startsWith('weekly')) return { text: `${k}: 80% range held ${rows.filter((r) => r.held).length}/${rows.length} coins; median percentile ${pctTxt(median(rows.map((r) => r.pct)))}` };
    // one line per lab, asset and date: how many views held and the spread of their final percentiles
    const ps = rows.map((r) => r.pct).filter(finite), lo = Math.min(...ps), hi = Math.max(...ps);
    const range = pctTxt(lo) === pctTxt(hi) ? pctTxt(lo) : `${pctTxt(lo)} to ${pctTxt(hi)}`;
    return { text: `${k}: ${rows.filter((r) => r.held).length} of ${rows.length} views held; final percentile ${range}` };
  });
  // running: lab sims grouped by lab+asset+next target; weekly sims summarised per family
  const groups = new Map();
  for (const { sim, r } of reads) {
    if (!r.nextTarget) continue;
    const k = sim.lab === 'weekly' ? null : `${sim.lab} ${sim.asset} to ${sim.kind === 'per-day' ? sim.days[sim.days.length - 1] : r.nextTarget}`;
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ sim, r });
  }
  const labRunning = [...groups.entries()].map(([k, xs]) => {
    if (xs[0].sim.kind === 'point') return `${k}: price ${fmtPrice(xs[0].r.price)} vs mirror level ${fmtPrice(xs[0].sim.levels[xs[0].sim.days.indexOf(xs[0].r.nextTarget)])} (${(100 * xs[0].r.gapToNext).toFixed(0)}%)`;
    const ps = xs.map((x) => x.r.pct).filter(finite);
    if (!ps.length) return `${k}: not started`;
    const lo = Math.min(...ps), hi = Math.max(...ps), approx = xs.some((x) => x.r.approx) ? ' (approx.)' : '';
    const fams = [...new Set(xs.map((x) => x.sim.family))];
    const span = pctTxt(lo) === pctTxt(hi) ? pctTxt(lo) : `${pctTxt(lo)}-${pctTxt(hi)}`;
    return `${k}: ${fams.length > 1 ? `${xs.length} views ` : ''}${span} pct${approx}, ${trackLabel(median(ps))}`;
  });
  const weeklyOpen = reads.filter(({ sim, r }) => sim.lab === 'weekly' && r.nextTarget && finite(r.pct));
  const running = [];
  for (const f of ['VH', 'AN', 'Z0']) {
    const xs = weeklyOpen.filter(({ sim }) => sim.family === f); if (!xs.length) continue;
    const on = xs.filter(({ r }) => r.pct >= 0.1 && r.pct <= 0.9).length;
    running.push(`weekly ${SIM.families[f]}: ${on}/${xs.length} open ranges inside 10-90 today`);
  }
  running.push(...labRunning);
  // plain reading: where price sits across every open simulation with a percentile today
  const open = reads.filter(({ r }) => r.nextTarget && finite(r.pct)).map(({ r }) => r.pct);
  const plain = open.length ? `Plain reading: price is below the middle of ${open.filter((p) => p < 0.5).length} of ${open.length} open simulations (under the 10th percentile in ${open.filter((p) => p < 0.1).length}), above it in ${open.filter((p) => p >= 0.5).length}.` : null;
  const best = bestFamily(liveRec, evidence);
  // outlook from the latest weekly issue of the best family; price levels from that issue's reference
  const latestRef = lastSundayClose(nowMs);
  const outlook = [];
  const weekly = reads.filter(({ sim }) => sim.lab === 'weekly' && sim.ref_day === latestRef);
  if (weekly.length) for (const a of SIM.assets) {
    const bands = (family) => SIM.horizons.map((H) => weekly.find(({ sim }) => sim.asset === a && sim.H === H && sim.family === family));
    let rows = bands(best.family), fallback = '';
    if (!rows.every(Boolean) && best.family !== 'VH') { rows = bands('VH'); fallback = ' (plain history)'; }
    if (!rows.every(Boolean)) { outlook.push(`${a} unavailable this week`); continue; }
    const band = ({ sim }) => {
      const q = sim.q[sim.H - 1], price = (i) => fmtPrice(sim.ref * Math.exp(q[i]));
      return `${price(9)} [${price(1)}-${price(17)}]`;
    };
    outlook.push(`${a}${fallback} ${rows.map(band).join(' / ')}`);
  }
  return formatDigest({ nowMs, matured, record, running, outlook, evidence, best, plain });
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
    .then(({ issued, newlySettled, errors, digest, sent }) => {
      console.log(`issued ${issued.length}, newly settled ${newlySettled.length}, digest ${digest ? (sent ? 'sent' : 'built') : 'none'}, errors ${errors.length}`);
      if (digest && process.env.SIM_PRINT === '1') console.log(digest.title + '\n' + digest.message);
      process.exit(errors.length > 3 ? 1 : 0);
    })
    .catch((e) => { console.error(`sim-watch failed: ${e?.stack || e}`); process.exit(1); });
}
