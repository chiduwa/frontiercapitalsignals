// Flash-risk shadow: hourly, public Binance USD-M and Deribit reads, local files only. NO pushes, NO orders, NO D1.
// Owner decisions L27 (a) and L30 (a) (fcs-forecasting-lab DECISIONS.md, approved by Kwame 2026-12-03): one shadow record.
// Every hour, for each of the eight tracked coins, it logs:
//   - L27: E027's frozen tracked-coin model (Codex's contract): P(a counted 5% flash episode opens in the next hour),
//     alarm at its frozen 2.78765% threshold;
//   - L30: E030's frozen models (P of a flash move within 24h / 7 days, of a top-2% 24h move, of a top-2% alt week) with
//     their volatility-only references, and challengers retrained on every settled outcome. Alarms are ranked against each
//     coin's own last 90 days of scores and against the frozen training quantiles.
// Each forecast is settled when its outcome matures (E027's episode detector, ported and checked against the lab). On the
// first run of each month the champions are retrained on everything settled so far; a retrained challenger replaces a
// champion only after it wins on forecasts logged before their outcomes: the model tournament's bounded-loss e-process
// (alpha 0.05 spent 6/(pi^2 j^2), minimum forward blocks, retire at reverse e >= 20). It may re-weigh its inputs and move
// its alarm levels; it may not add inputs, change targets or push anything: those need a new experiment and the owner.
// Size only: nothing here forecasts direction. Lab evidence: E027 (Codex review 2026-12-02), E030 (f08031c).
// Parity with the lab (2026-12-03): features within 8e-7 relative on every hour whose 90-day window the seed covers, every
// model probability within 2e-9 there, all 76 November episodes identical; the monthly refit reproduces the lab's training
// rows exactly and reaches a lower objective than sklearn's default stopping point (differences only along collinear columns).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';

export const PROTOCOL = 'flash-shadow-v1';
const MIN_MS = 60_000, HOUR_MS = 3_600_000, DAY = 1440;
const FAPI = 'https://fapi.binance.com', DERIBIT = 'https://www.deribit.com/api/v2/public';
export const COINS = Object.freeze(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XLMUSDT', 'XRPUSDT', 'HYPEUSDT', 'HBARUSDT', 'ARBUSDT']);
const BAR_COLS = ['o', 'h', 'l', 'c', 'qv', 'tbq', 'nt', 'ic'];   // nt = trade count
export const STORE_DAYS = 35, OI_DAYS = 9, ROW_DAYS = 92, RANK_DAYS = 90, RANK_MIN = 720;
const PAGE_CAP = 10;                                  // pages per series per run (10,000 minutes); a longer gap needs a reseed
export const EPS = 1e-4, BOUND = Math.log((1 - EPS) / EPS);
export const LAMBDAS = [0.05, 0.1, 0.2, 0.35, 0.5];
export const ALPHA = 0.05, RETIRE_E = 20, LIVE_CHALLENGERS = 6;
export const MIN_BLOCKS = (horizonHours) => (horizonHours > 24 ? 20 : 60);
const MODELS_PATH = fileURLToPath(new URL('./flash-shadow-models.json', import.meta.url));   // lab export, E030 shadow/export.py
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const nz = (v) => (finite(v) ? v : NaN);
const iso = (ms) => new Date(ms).toISOString();
const dayStart = (m) => Math.floor(m / DAY) * DAY;
const dayKey = (m) => iso(dayStart(m) * MIN_MS).slice(0, 10);
const monthKey = (m) => iso(m * MIN_MS).slice(0, 7);
const num = (v) => { const x = typeof v === 'string' ? Number(v) : v; return finite(x) ? x : NaN; };
const f32 = (v) => { const x = num(v); return Number.isNaN(x) ? NaN : Math.fround(x); };
const clean = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v)));

// ---------------------------------------------------------------- numerics (numpy / pandas semantics) ----------
/** numpy.quantile(x, p) with the default linear method, on an ascending array. */
export function quantileSorted(a, p) {
  const n = a.length; if (!n) return NaN;
  const v = p * (n - 1), lo = Math.floor(v), hi = Math.min(lo + 1, n - 1), g = v - lo;
  const d = a[hi] - a[lo];
  return g >= 0.5 ? a[hi] - d * (1 - g) : a[lo] + d * g;
}
export const LEVELS201 = Array.from({ length: 201 }, (_, i) => i / 200);
export function quantileTable(values) {
  const a = values.filter(finite).sort((x, y) => x - y);
  return LEVELS201.map((p) => quantileSorted(a, p));
}
/** features.to_pct: mid-rank of x among the table's 201 values, in percent. */
export function toPct(x, Q) {
  if (!finite(x) || !Q || Q.some((q) => !finite(q))) return NaN;
  let lo = 0, hi = 0;
  for (const q of Q) { if (q < x) lo++; if (q <= x) hi++; }
  return (100 * (lo + hi)) / 2 / Q.length;
}
export function median(values) { const a = values.filter(finite).sort((x, y) => x - y); return a.length ? quantileSorted(a, 0.5) : NaN; }
function meanStd(a) {
  const x = a.filter(finite); const n = x.length; if (!n) return [NaN, NaN];
  const mu = x.reduce((s, v) => s + v, 0) / n;
  if (n < 2) return [mu, NaN];
  return [mu, Math.sqrt(x.reduce((s, v) => s + (v - mu) ** 2, 0) / (n - 1))];
}
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// ---------------------------------------------------------------- bar store ----------
// bars/{SYM}/{YYYY-MM-DD}.f32: Float32Array(8 x 1440), column-major (o, h, l, c, qv, tbq, trades, index close); NaN where no bar.
function dayPath(dir, sym, dm) { return join(dir, 'bars', sym, `${dayKey(dm)}.f32`); }
function readDay(dir, sym, dm) {
  const p = dayPath(dir, sym, dm);
  if (!existsSync(p)) return null;
  const b = readFileSync(p); if (b.length !== 8 * DAY * 4) return null;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}
function writeDay(dir, sym, dm, arr) {
  mkdirSync(join(dir, 'bars', sym), { recursive: true });
  const p = dayPath(dir, sym, dm), tmp = `${p}.tmp`;
  writeFileSync(tmp, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)); renameSync(tmp, p);
}
/** Load [fromDay, toDay] into Float64 columns indexed by minute - m0. last = 1 + the last minute with a close. */
export function loadStore(dir, sym, fromM, toM) {
  const d0 = dayStart(fromM), d1 = dayStart(toM), nd = (d1 - d0) / DAY + 1, n = nd * DAY;
  const S = { sym, m0: d0, n, last: d0 }; for (const c of BAR_COLS) S[c] = new Float64Array(n).fill(NaN);
  for (let k = 0; k < nd; k++) {
    const a = readDay(dir, sym, d0 + k * DAY); if (!a) continue;
    BAR_COLS.forEach((c, j) => { const col = S[c]; for (let i = 0; i < DAY; i++) col[k * DAY + i] = a[j * DAY + i]; });
  }
  for (let i = n - 1; i >= 0; i--) if (finite(S.c[i])) { S.last = d0 + i + 1; break; }
  return S;
}
export function lastStoredMinute(dir, sym, nowM) {
  for (let d = dayStart(nowM); d > dayStart(nowM) - STORE_DAYS * DAY; d -= DAY) {
    const a = readDay(dir, sym, d); if (!a) continue;
    for (let i = DAY - 1; i >= 0; i--) if (finite(a[3 * DAY + i])) return d + i;
  }
  return null;
}
/** Merge closed 1-minute klines (and index closes) into the day files. */
export function writeBars(dir, sym, bars) {
  const byDay = new Map();
  for (const b of bars) { const d = dayStart(b.m); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(b); }
  for (const [d, list] of byDay) {
    const a = readDay(dir, sym, d) || new Float32Array(8 * DAY).fill(NaN);
    for (const b of list) BAR_COLS.forEach((c, j) => { if (c in b) a[j * DAY + (b.m - d)] = b[c]; });
    writeDay(dir, sym, d, a);
  }
}
function pruneStore(dir, nowM) {
  const keep = dayStart(nowM) - (STORE_DAYS - 1) * DAY;
  for (const sym of COINS) {
    const p = join(dir, 'bars', sym); if (!existsSync(p)) continue;
    for (const f of readdirSync(p)) if (f.endsWith('.f32') && Date.parse(`${f.slice(0, 10)}T00:00:00Z`) / MIN_MS < keep) rmSync(join(p, f));
  }
}

// ---------------------------------------------------------------- E030 features (lab features.py) ----------
export function e030Series(S) {
  const n = S.n, r2 = new Float64Array(n + 1), valid = new Float64Array(n + 1), qv = new Float64Array(n + 1), lcff = new Float64Array(n);
  const missingBars = new Uint32Array(n + 1);
  let prev = NaN, last = NaN;
  for (let i = 0; i < n; i++) {
    const observed = S.o[i] > 0 && S.h[i] > 0 && S.l[i] > 0 && S.c[i] > 0 &&
      finite(S.o[i]) && finite(S.h[i]) && finite(S.l[i]) && finite(S.c[i]) && finite(S.qv[i]) && S.qv[i] >= 0;
    missingBars[i + 1] = missingBars[i] + (observed ? 0 : 1);
    const lc = Math.log(S.c[i]); let r = lc - prev; if (!Number.isFinite(r)) r = 0; prev = lc;
    r2[i + 1] = r2[i] + r * r; valid[i + 1] = valid[i] + (finite(S.c[i]) ? 1 : 0); qv[i + 1] = qv[i] + (finite(S.qv[i]) ? S.qv[i] : 0);
    if (finite(lc)) last = lc; lcff[i] = last;
  }
  const M0 = S.m0, span = S.last - S.m0;
  const wsum = (A, m, w) => { const b = m - M0, a = b - w; return a >= 1 && b <= span ? A[b] - A[a] : NaN; };
  const cov = (m, w) => wsum(valid, m, w) / w;
  return {
    observed: (from, to) => from >= M0 && to <= S.last && missingBars[to - M0] === missingBars[from - M0],
    rv: (m, w) => { const v = wsum(r2, m, w), c = cov(m, w); return c >= 0.5 ? Math.sqrt(v / Math.max(c, 1e-9)) : NaN; },
    rvAnn: (m, days) => { const w = days * DAY, v = wsum(r2, m, w), c = cov(m, w); return c >= 0.5 ? 100 * Math.sqrt((v / c) * 365 / days) : NaN; },
    qvSum: (m, w) => wsum(qv, m, w),
    relActivity: (m, w) => { const cur = wsum(qv, m, w), base = wsum(qv, m, 30 * DAY) / (30 * DAY) * w; return cov(m, w) >= 0.5 && base > 0 ? cur / base : NaN; },
    logcAt: (m) => { const i = m - 1 - M0; return i >= 0 && i < span ? lcff[i] : NaN; }
  };
}
/** Last value whose stamp is <= m - lag (stamps ascending, minutes). */
export function lastAt(stamps, vals, m, lag = 0) {
  let lo = 0, hi = stamps.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (stamps[mid] <= m - lag) lo = mid + 1; else hi = mid; }
  return lo > 0 ? vals[lo - 1] : NaN;
}
/** One E030 hourly row at minute tau (features.py window_features / point_features plus the derived ranks). */
export function e030Row(sym, tau, ser, btcSer, oi, dvol, history) {
  const row = { sym, tau, rv_60: ser.rv(tau, 60), rv_1440: ser.rv(tau, DAY), rv_7d: ser.rv(tau, 7 * DAY), rv_30d: ser.rv(tau, 30 * DAY) };
  const oiAt = (m) => lastAt(oi.stamps, oi.oi, m, 10), oivAt = (m) => lastAt(oi.stamps, oi.oiv, m, 10);
  row.oi_chg_1440 = Math.log(oiAt(tau) / oiAt(tau - DAY));
  row.oi_chg_7d = Math.log(oiAt(tau) / oiAt(tau - 7 * DAY));
  row.oi_turn = Math.log(oivAt(tau) / ser.qvSum(tau, DAY));
  const isBtc = sym === 'BTCUSDT';
  row.btc_rv_60 = isBtc ? NaN : btcSer.rv(tau, 60); row.btc_rv_1440 = isBtc ? NaN : btcSer.rv(tau, DAY);
  const dv = dvol ? lastAt(dvol.stamps, dvol.close, tau, 0) : NaN;
  row.dvol = dv; row.dvol_vrp = dv - ser.rvAnn(tau, 30);
  const d = dayStart(tau), win = (rows, key) => rows.filter((r) => r.tau >= d - 90 * DAY && r.tau < d).map((r) => r[key]);
  const own = win(history.get(sym) || [], 'rv_7d');
  row.p_rv_7d = own.filter(finite).length >= 30 * 24 ? toPct(row.rv_7d, quantileTable(own)) : NaN;
  for (const [k, bk] of [['btc_rv_60', 'rv_60'], ['btc_rv_1440', 'rv_1440']]) {
    const ref = win(history.get('BTCUSDT') || [], bk);
    const med = ref.filter(finite).length >= 30 * 24 ? quantileTable(ref)[100] : NaN;
    row[`${k}_relmed`] = isBtc ? NaN : Math.log(row[k] / med);
  }
  row.qv_rel_1440 = ser.relActivity(tau, DAY); row.ret24 = ser.logcAt(tau) - ser.logcAt(tau - DAY);
  for (const k of Object.keys(row)) if (typeof row[k] === 'number' && !Number.isFinite(row[k])) row[k] = NaN;
  return row;
}
/** analyze_b.load: model inputs from a row. */
export function toX(row) {
  const lg = (x) => (finite(x) ? Math.log(Math.max(x, 1e-6)) : NaN);
  const t = new Date(row.tau * MIN_MS), hr = t.getUTCHours(), wd = t.getUTCDay();
  const X = { b_rv1h: lg(row.rv_60), b_rv24h: lg(row.rv_1440), b_rv7d: lg(row.rv_7d), b_rv30d: lg(row.rv_30d) };
  for (const k of [1, 2]) { X[`b_hs${k}`] = Math.sin(2 * Math.PI * k * hr / 24); X[`b_hc${k}`] = Math.cos(2 * Math.PI * k * hr / 24); }
  X.b_weekday = wd >= 1 && wd <= 5 ? 1 : 0;
  X.f1_oi24 = nz(row.oi_chg_1440); X.f1_oi7d = nz(row.oi_chg_7d); X.f1_oiturn = nz(row.oi_turn);
  X.f1_quietbuild = nz(row.oi_chg_7d) * (1 - nz(row.p_rv_7d) / 100);
  X.f6_btc1h = nz(row.btc_rv_60_relmed); X.f6_btc24h = nz(row.btc_rv_1440_relmed);
  X.f7_dvol = finite(row.dvol) && row.dvol > 0 ? Math.log(row.dvol) : NaN; X.f7_vrp = nz(row.dvol_vrp);
  for (const k of Object.keys(X)) if (!Number.isFinite(X[k])) X[k] = NaN;
  return X;
}
/** analyze_b.design for one row, then the logistic probability. NaN if the coin is not covered. */
export function e030Prob(model, sym, X, meta) {
  if (!model.coins.includes(sym)) return NaN;
  if (model.inputs.filter((c) => c.startsWith('b_')).some((c) => !finite(X[c]))) return NaN;   // baseline rows are required
  const v = {};
  for (const s of meta.trained_coins.slice(1)) v[`c_${s}`] = (sym === s ? 1 : 0) + (sym === 'HYPEUSDT' && meta.alts5.includes(s) ? 0.2 : 0);
  for (const c of model.inputs) {
    let [med, mu, sd] = model.fill[c]; if (!finite(med)) { med = 0; mu = 0; sd = 1; }
    const x = X[c];
    v[c] = ((finite(x) ? x : med) - mu) / (finite(sd) && sd > 0 ? sd : 1);
    v[`m_${c}`] = finite(x) ? 0 : 1;
  }
  let z = model.intercept;
  model.design_columns.forEach((c, i) => { z += model.coef[i] * v[c]; });
  return sigmoid(z);
}

// ---------------------------------------------------------------- E027 features and detector (lab flash.py) ----------
export function e027Series(S) {
  const n = S.n, ok = new Uint8Array(n), Cf = new Float64Array(n);
  let last = NaN;
  for (let i = 0; i < n; i++) {
    ok[i] = S.qv[i] > 0 && finite(S.c[i]) && finite(S.h[i]) && finite(S.l[i]) && finite(S.o[i]) ? 1 : 0;
    if (ok[i]) last = S.c[i]; Cf[i] = last;
  }
  const r2 = new Float64Array(n + 1), q = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    let r = i > 0 ? Math.log(Cf[i] / Cf[i - 1]) : 0; if (!Number.isFinite(r) || !ok[i]) r = 0;
    r2[i + 1] = r2[i] + r * r; q[i + 1] = q[i] + (ok[i] ? S.qv[i] : 0);
  }
  const s = (A, a, b) => { a = Math.max(0, Math.min(n, a)); b = Math.max(0, Math.min(n, b)); return A[b] - A[a]; };
  return { n, ok, Cf, r2, q, s, S };
}
export function e027Features(E, t, firstArchiveMinute) {
  const S = E.S, i = t - S.m0;
  const f = {};
  for (const [k, w] of [['rv_1h', 60], ['rv_24h', DAY], ['rv_7d', 7 * DAY]]) f[k] = Math.sqrt(E.s(E.r2, i - w, i));
  const q24 = E.s(E.q, i - DAY, i), q30 = E.s(E.q, i - 30 * DAY, i);
  f.vol_24h_ratio = Math.log(q24 / (q30 / 30));
  // sigma15 at the close of bar i-1: std of 15-minute log returns over the trailing 43,200 bars, at least 2,880 of them
  let sm = 0, sq = 0, m = 0;
  for (let k = Math.max(15, i - 43200); k <= i - 1; k++) {
    if (E.ok[k] && E.ok[k - 15] && S.c[k] > 0 && S.c[k - 15] > 0) { const x = Math.log(S.c[k] / S.c[k - 15]); sm += x; sq += x * x; m++; }
  }
  const v = m >= 2880 ? (sq - (sm * sm) / m) / (m - 1) : NaN; f.sigma15 = v > 0 ? Math.sqrt(v) : NaN;
  let mx = -Infinity, mn = Infinity;
  for (let k = Math.max(0, i - DAY); k < i; k++) { if (finite(S.h[k]) && S.h[k] > mx) mx = S.h[k]; if (finite(S.l[k]) && S.l[k] < mn) mn = S.l[k]; }
  f.range_24h = finite(mx) && finite(mn) ? Math.log(mx / mn) : NaN;
  const d = new Date(t * MIN_MS), hr = d.getUTCHours(), wd = d.getUTCDay();
  const X = {};
  for (const k of ['sigma15', 'rv_1h', 'rv_24h', 'rv_7d', 'range_24h']) X[`log_${k}`] = finite(f[k]) ? Math.log(Math.max(f[k], 1e-6)) : NaN;
  X.vol_24h_ratio = Number.isFinite(f.vol_24h_ratio) ? f.vol_24h_ratio : NaN;
  for (const k of [1, 2]) { X[`hs${k}`] = Math.sin(2 * Math.PI * k * hr / 24); X[`hc${k}`] = Math.cos(2 * Math.PI * k * hr / 24); }
  X.weekend = wd === 0 || wd === 6 ? 1 : 0;
  X.log_age_days = Math.log(Math.max((t - firstArchiveMinute) / DAY, 1));
  let valid = 0, closes = 0;
  for (let k = Math.max(0, i - 60); k < Math.min(i, E.n); k++) {
    valid += E.ok[k];
    if (finite(S.c[k]) && S.c[k] > 0) closes++;
  }
  if (closes < 60 || valid === 0) X.log_rv_1h = NaN;
  return { raw: f, X, bars_last_hour: valid };
}
export function e027Prob(model, X) {
  let z = model.intercept;
  model.feature_order.forEach((k, j) => { z += ((X[k] - model.scaler_mean[j]) / model.scaler_scale[j]) * model.coef[j]; });
  return Number.isFinite(z) ? sigmoid(z) : NaN;
}
/** flash.episodes on store arrays (all tracked coins are years old, so every bar is eligible). Minutes are absolute. */
export function detectEpisodes(S, okArr) {
  const n = S.n, O = S.o, H = S.h, L = S.l, ok = okArr || e027Series(S).ok, WIN = 15;
  const d = new Float64Array(n).fill(NaN), u = new Float64Array(n).fill(NaN), rd = new Int32Array(n).fill(-1), ru = new Int32Array(n).fill(-1);
  for (let t = WIN; t < n; t++) {
    if (!ok[t]) continue;
    let mx = -1, imx = -1, mn = 1e300, imn = -1, cnt = 0;
    for (let j = t - WIN; j < t; j++) if (ok[j]) { cnt++; if (H[j] > mx) { mx = H[j]; imx = j; } if (L[j] < mn) { mn = L[j]; imn = j; } }
    if (cnt < 10) continue;
    if (O[t] > mx) { mx = O[t]; imx = t; }
    if (O[t] < mn) { mn = O[t]; imn = t; }
    d[t] = 1 - L[t] / mx; rd[t] = imx; u[t] = H[t] / mn - 1; ru[t] = imn;
  }
  const rows = [];
  for (const [side, sz, rf, P, Hx] of [[-1, d, rd, L, H], [1, u, ru, H, L]]) {
    let t = 0, nxt = 0;
    while (t < n) {
      if (t < nxt || Number.isNaN(sz[t]) || sz[t] < 0.03) { t++; continue; }
      const t0 = t, end = Math.min(n, t0 + 60), ri = rf[t0], ref = ri !== t0 ? Hx[ri] : O[t0];
      let dep = -1, tm = t0, first5 = null;
      for (let j = t0; j < end; j++) {
        if (Number.isNaN(sz[j])) continue;
        let v;
        if (side < 0) { const R = P[j] / (1 - sz[j]), Rc = R < ref ? R : ref; v = 1 - P[j] / Rc; }
        else { const R = P[j] / (1 + sz[j]), Rc = R > ref ? R : ref; v = P[j] / Rc - 1; }
        if (first5 === null && v >= 0.05) first5 = S.m0 + j;
        if (v > dep) { dep = v; tm = j; }
      }
      rows.push({ t0, ref_idx: ri, side, depth15: dep, first5_m: first5, complete: t0 + 60 <= n, m_t0: S.m0 + t0, ref_m: S.m0 + ri });
      nxt = t0 + 60; t = t0 + 1;
    }
  }
  rows.sort((a, b) => a.t0 - b.t0 || a.side - b.side);
  rows.forEach((r) => { r.counter_of = -1; });
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length && rows[j].t0 <= rows[i].t0 + 60; j++) {
      if (rows[j].side !== rows[i].side && rows[j].t0 > rows[i].t0 && rows[j].ref_idx >= rows[i].t0 && rows[j].counter_of < 0) rows[j].counter_of = i;
    }
  }
  const TIERS = [[0.5, 'XXL'], [0.3, 'XL'], [0.2, 'L'], [0.1, 'M'], [0.05, 'S'], [0.03, 'T3']];
  for (const r of rows) { r.counted = r.counter_of < 0; r.tier = (TIERS.find(([th]) => r.depth15 >= th) || [0, 'nan'])[1]; }
  return rows;
}

// ---------------------------------------------------------------- logistic fit (sklearn C=1 objective) ----------
/** Minimize 0.5|w|^2 + C * sum logloss (intercept unpenalized) by damped Newton: the exact optimum of sklearn's
 * LogisticRegression(C) objective. X: row-major Float64Array of n rows x p columns. */
export function fitLogistic(X, n, p, y, C = 1, maxIter = 60) {
  const k = p + 1;
  let w = new Float64Array(k);
  const obj = (wv) => {
    let s = 0; for (let j = 0; j < p; j++) s += 0.5 * wv[j] * wv[j];
    for (let i = 0, o = 0; i < n; i++, o += p) { let z = wv[p]; for (let j = 0; j < p; j++) z += wv[j] * X[o + j]; s += C * (Math.max(z, 0) - z * y[i] + Math.log1p(Math.exp(-Math.abs(z)))); }
    return s;
  };
  let f = obj(w);
  const xe = new Float64Array(k); xe[p] = 1;
  for (let it = 0; it < maxIter; it++) {
    const g = new Float64Array(k), Hm = Array.from({ length: k }, () => new Float64Array(k));
    for (let j = 0; j < p; j++) { g[j] = w[j]; Hm[j][j] = 1; }
    for (let i = 0, o = 0; i < n; i++, o += p) {
      let z = w[p]; for (let j = 0; j < p; j++) { xe[j] = X[o + j]; z += w[j] * xe[j]; }
      const pi = sigmoid(z), r = C * (pi - y[i]), h = C * pi * (1 - pi);
      for (let a = 0; a < k; a++) { g[a] += r * xe[a]; const ha = h * xe[a], row = Hm[a]; for (let b = a; b < k; b++) row[b] += ha * xe[b]; }
    }
    for (let a = 0; a < k; a++) for (let b = 0; b < a; b++) Hm[a][b] = Hm[b][a];
    const step = solve(Hm, g);
    let t = 1, wn = w, fn = f;
    for (let ls = 0; ls < 30; ls++) { wn = w.map((v, j) => v - t * step[j]); fn = obj(wn); if (fn <= f + 1e-12 * Math.abs(f)) break; t /= 2; }
    const moved = Math.max(...step.map((st) => Math.abs(st * t)));
    w = wn; f = fn;
    if (moved < 1e-10) break;
  }
  return { coef: Array.from(w.slice(0, p)), intercept: w[p], objective: f };
}
function solve(A, b) {   // Gaussian elimination with partial pivoting
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = c + 1; r < n; r++) { const fct = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= fct * M[c][j]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let j = r + 1; j < n; j++) s -= M[r][j] * x[j]; x[r] = s / M[r][r]; }
  return x;
}
/** analyze_b.design + fit. D: columnar data (see loadTrainMatrix), idx: the training rows. Returns a model in the export's format. */
export function trainModel(spec, D, idx, meta, label) {
  const n = idx.length, y = Float64Array.from(idx, (i) => D.Y[spec.target][i]);
  const fill = {}, design = [], cols = [];
  for (const s of meta.trained_coins.slice(1)) {
    const code = D.symCodes.indexOf(s), hype = D.symCodes.indexOf('HYPEUSDT'), extra = meta.alts5.includes(s) ? 0.2 : 0;
    design.push(`c_${s}`); cols.push((i) => (D.sym[i] === code ? 1 : 0) + (D.sym[i] === hype ? extra : 0));
  }
  for (const c of spec.inputs) {
    const col = D.X[c], vals = Array.from(idx, (i) => col[i]); const [mu, sd] = meanStd(vals);
    fill[c] = [median(vals), mu, sd];
    let [med, m2, s2] = fill[c]; if (!finite(med)) { med = 0; m2 = 0; s2 = 1; }
    const sc = finite(s2) && s2 > 0 ? s2 : 1;
    design.push(c); cols.push((i) => ((finite(col[i]) ? col[i] : med) - m2) / sc);
    if (!c.startsWith('b_') && vals.some((v) => !finite(v))) { design.push(`m_${c}`); cols.push((i) => (finite(col[i]) ? 0 : 1)); }
  }
  const p = design.length, X = new Float64Array(n * p);
  for (let r = 0; r < n; r++) for (let j = 0; j < p; j++) X[r * p + j] = cols[j](idx[r]);
  const fit = fitLogistic(X, n, p, y);
  const train = new Float64Array(n);
  for (let r = 0; r < n; r++) { let z = fit.intercept; for (let j = 0; j < p; j++) z += fit.coef[j] * X[r * p + j]; train[r] = sigmoid(z); }
  train.sort();
  let pos = 0; for (const v of y) pos += v;
  return { ...spec, fill, design_columns: design, id: `${spec.spec}@retrained-${label}`, scheme: 'retrained', role: 'challenger', coef: fit.coef, intercept: fit.intercept,
    objective: fit.objective, train_rows: n, train_positives: pos,
    train_quantiles: { '0.95': quantileSorted(train, 0.95), '0.99': quantileSorted(train, 0.99) } };
}

// ---------------------------------------------------------------- e-process (model tournament, bounded-loss rule) ----------
export const alphaFor = (j) => (ALPHA * 6) / (Math.PI ** 2 * j * j);
export function eValue(xs) {
  const logs = LAMBDAS.map(() => 0); let n = 0;
  for (const x of xs) { if (!finite(x)) continue; LAMBDAS.forEach((l, i) => { logs[i] += Math.log1p(l * x); }); n++; }
  return { e: logs.reduce((s, v) => s + Math.exp(v), 0) / LAMBDAS.length, n };
}
export function logLoss(p, y) { const q = Math.min(1 - EPS, Math.max(EPS, p)); return -(y * Math.log(q) + (1 - y) * Math.log(1 - q)); }

// ---------------------------------------------------------------- files ----------
const monthFile = (dir, kind, m) => join(dir, `${kind}-${monthKey(m)}.ndjson`);
function readNdjson(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function readMonths(dir, kind, fromM, toM) {
  const out = []; let m = Date.UTC(new Date(fromM * MIN_MS).getUTCFullYear(), new Date(fromM * MIN_MS).getUTCMonth(), 1) / MIN_MS;
  while (m <= toM) { out.push(...readNdjson(join(dir, `${kind}-${monthKey(m)}.ndjson`))); const d = new Date(m * MIN_MS); m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / MIN_MS; }
  return out;
}
const revive = (r) => { for (const k of Object.keys(r)) if (r[k] === null) r[k] = NaN; return r; };
function loadState(dir) { try { return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); } catch { return {}; } }
function saveState(dir, s) { const p = join(dir, 'state.json'); writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 1)); renameSync(`${p}.tmp`, p); }
export function loadModels(dir, path = MODELS_PATH) {
  const base = JSON.parse(readFileSync(path, 'utf8'));
  const extra = existsSync(join(dir, 'models')) ? readdirSync(join(dir, 'models')).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, 'models', f), 'utf8'))) : [];
  const e030 = [...base.e030]; for (const m of extra) if (!e030.some((x) => x.id === m.id)) e030.push(m);
  return { ...base, e030 };
}
/** Feature history: the lab seed (seed-rows.ndjson) plus rows-YYYY-MM.ndjson, last ROW_DAYS, per coin, ascending tau. */
function loadHistory(dir, tau, from = tau - ROW_DAYS * DAY) {
  const H = new Map(COINS.map((s) => [s, new Map()]));
  for (const r of [...readNdjson(join(dir, 'seed-rows.ndjson')), ...readMonths(dir, 'rows', from, tau)]) {
    if (r.tau < from || r.tau >= tau || !H.has(r.sym)) continue; H.get(r.sym).set(r.tau, revive(r));
  }
  return new Map([...H].map(([s, m]) => [s, [...m.values()].sort((a, b) => a.tau - b.tau)]));
}
/** The lab's training matrix as columns: { n, symCodes, sym: Uint8Array, tau: Float64Array, X: {input: Float64Array}, Y: {Y1..Y4: Float64Array} }. */
export function loadTrainMatrix(dir, extra = []) {
  const p = join(dir, 'train_matrix.csv.gz'); if (!existsSync(p)) return null;
  const text = gunzipSync(readFileSync(p)).toString('latin1');
  let at = text.indexOf('\n'); const head = text.slice(0, at).split(',');
  let lines = 0; for (let k = at; k !== -1; k = text.indexOf('\n', k + 1)) lines++;
  const n = lines + extra.length, symCodes = [...COINS], sym = new Uint8Array(n), tau = new Float64Array(n), X = {}, Y = {};
  const targets = head.filter((h) => /^y[1-4]$/.test(h));
  for (const h of head) if (h !== 'sym' && h !== 'tau') (targets.includes(h) ? Y : X)[targets.includes(h) ? h.toUpperCase() : h] = new Float64Array(n).fill(NaN);
  const setters = head.map((h) => (h === 'sym' ? (r, v) => { sym[r] = symCodes.indexOf(v); } : h === 'tau' ? (r, v) => { tau[r] = Number(v); }
    : ((col) => (r, v) => { if (v !== '') col[r] = Number(v); })(targets.includes(h) ? Y[h.toUpperCase()] : X[h])));
  let r = 0;
  while (at !== -1 && at < text.length - 1) {
    const end = text.indexOf('\n', at + 1), line = text.slice(at + 1, end === -1 ? undefined : end);
    if (line) { const v = line.split(','); for (let j = 0; j < setters.length; j++) setters[j](r, v[j]); r++; }
    at = end;
  }
  const labRows = r;
  for (const e of extra) {   // host rows: { sym, tau, X, y }
    sym[r] = symCodes.indexOf(e.sym); tau[r] = e.tau;
    for (const c of Object.keys(X)) X[c][r] = finite(e.X[c]) ? e.X[c] : NaN;
    for (const t of Object.keys(Y)) Y[t][r] = e.y[t] === 0 || e.y[t] === 1 ? e.y[t] : NaN;
    r++;
  }
  return { n: r, labRows, symCodes, sym, tau, X, Y };
}

// ---------------------------------------------------------------- live inputs ----------
async function fetchBars(fetchJson, dir, sym, nowMs, tau, errors) {
  const last = lastStoredMinute(dir, sym, tau);
  if (last === null) { errors.push(`${sym}: no stored bars (seed the store)`); return 0; }
  let from = last + 1, pages = 0, wrote = 0;
  while (from < tau && pages < PAGE_CAP) {
    let k, ix;
    try {
      [k, ix] = await Promise.all([
        fetchJson(`${FAPI}/fapi/v1/klines?symbol=${sym}&interval=1m&startTime=${from * MIN_MS}&limit=1000`),
        fetchJson(`${FAPI}/fapi/v1/indexPriceKlines?pair=${sym}&interval=1m&startTime=${from * MIN_MS}&limit=1000`).catch(() => null)
      ]);
    } catch (e) {
      errors.push(`${sym} bars: ${e.message || e}`);
      return wrote;
    }
    pages++;
    if (!Array.isArray(k) || !k.length) break;
    const ic = new Map((Array.isArray(ix) ? ix : []).filter((r) => Number(r[6]) < nowMs).map((r) => [Math.floor(Number(r[0]) / MIN_MS), f32(r[4])]));
    const bars = k.filter((r) => Number(r[6]) < nowMs).map((r) => {
      const m = Math.floor(Number(r[0]) / MIN_MS);
      return { m, o: f32(r[1]), h: f32(r[2]), l: f32(r[3]), c: f32(r[4]), qv: f32(r[7]), nt: f32(r[8]), tbq: f32(r[10]), ic: ic.has(m) ? ic.get(m) : NaN };
    });
    if (!bars.length) break;
    writeBars(dir, sym, bars); wrote += bars.length;
    const nf = bars[bars.length - 1].m + 1; if (nf <= from) break; from = nf;
    if (k.length < 1000) break;
  }
  if (from < tau) errors.push(`${sym}: bars end ${iso(from * MIN_MS)}, before ${iso(tau * MIN_MS)}`);
  return wrote;
}
async function fetchOi(fetchJson, dir, sym, tau, errors, keep = tau - OI_DAYS * DAY) {
  const p = join(dir, 'oi', `${sym}.json`); mkdirSync(join(dir, 'oi'), { recursive: true });
  let C = { stamps: [], oi: [], oiv: [] }; try { C = JSON.parse(readFileSync(p, 'utf8')); } catch { /* first run */ }
  const map = new Map();
  C.stamps.forEach((s, i) => { if (s >= keep) map.set(s, [C.oi[i], C.oiv[i]]); });
  const have = C.stamps.filter((s) => s >= keep);
  let from = have.length && have[0] <= keep + 10 ? have[have.length - 1] + 5 : keep, pages = 0;
  const maxPages = Math.ceil((tau - from) / 2500) + 2;
  try {
    while (from <= tau && pages < maxPages) {
      const d = await fetchJson(`${FAPI}/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=500&startTime=${from * MIN_MS}&endTime=${Math.min(tau + 5, from + 500 * 5) * MIN_MS}`);
      pages++;
      if (!Array.isArray(d)) break;
      for (const r of d) { const s = Math.floor(Number(r.timestamp) / MIN_MS); const o = f32(r.sumOpenInterest), v = f32(r.sumOpenInterestValue); map.set(s, [o > 0 ? o : NaN, v > 0 ? v : NaN]); }
      const mx = d.length ? Math.max(...d.map((r) => Math.floor(Number(r.timestamp) / MIN_MS))) : from + 500 * 5;
      from = Math.max(from + 5, mx + 5);
    }
  } catch (e) { errors.push(`${sym} oi: ${e.message || e}`); }
  const st = [...map.keys()].sort((a, b) => a - b);
  const out = { stamps: st, oi: st.map((s) => map.get(s)[0]), oiv: st.map((s) => map.get(s)[1]) };
  writeFileSync(p, JSON.stringify(clean(out)));
  return { stamps: out.stamps, oi: out.oi.map(nz), oiv: out.oiv.map(nz) };
}
async function fetchDvol(fetchJson, dir, cur, nowMs, errors, days = 3) {
  const p = join(dir, 'dvol', `${cur}.json`); mkdirSync(join(dir, 'dvol'), { recursive: true });
  let C = { stamps: [], close: [] }; try { C = JSON.parse(readFileSync(p, 'utf8')); } catch { /* first run */ }
  try {
    const d = await fetchJson(`${DERIBIT}/get_volatility_index_data?currency=${cur}&start_timestamp=${nowMs - days * 86_400_000}&end_timestamp=${nowMs}&resolution=3600`);
    const rows = (d?.result?.data || []).filter((r) => Number(r[0]) + HOUR_MS <= nowMs);
    const map = new Map(C.stamps.map((s, i) => [s, C.close[i]]));
    for (const r of rows) map.set(Math.floor(Number(r[0]) / MIN_MS) + 60, num(r[4]));   // usable at open + 1h
    const keep = Math.floor(nowMs / MIN_MS) - Math.max(4, days + 1) * DAY; const st = [...map.keys()].filter((s) => s >= keep).sort((a, b) => a - b);
    C = { stamps: st, close: st.map((s) => map.get(s)) };
    writeFileSync(p, JSON.stringify(clean(C)));
  } catch (e) { errors.push(`${cur} dvol: ${e.message || e}`); }
  return { stamps: C.stamps, close: C.close.map(nz) };
}

// ---------------------------------------------------------------- settlement ----------
function flashWindow(target, tau, e) {
  const start = target === 'H1' ? e.m_t0 : e.ref_m;
  const horizon = target === 'H1' ? 60 : target === 'Y1' ? DAY : 7 * DAY;
  return e.counted && e.depth15 >= 0.05 && start >= tau && start < tau + horizon;
}

/** Preserve event identity and issuance lead before the rolling minute store expires. */
export function flashEvidence(forecast, target, episodes) {
  const issued = Date.parse(forecast.issued_at);
  return episodes.filter((e) => flashWindow(target, forecast.tau, e)).map((e) => ({
    reference_minute: e.ref_m, trigger_minute: e.m_t0, first_5pct_minute: e.first5_m,
    side: e.side, depth15: e.depth15,
    issued_before_reference: finite(issued) ? issued < e.ref_m * MIN_MS : null
  }));
}

/** Omit a target until its observed bars support the label. Omitted labels can be retried. */
export function labelsFor(sym, tau, store, episodes, ser, thr, targets) {
  const out = {};
  for (const t of targets) {
    const horizon = t === 'H1' ? 60 : t === 'Y1' || t === 'Y3' ? DAY : 7 * DAY;
    if (t === 'H1' || t === 'Y1' || t === 'Y2') {
      // Include detector lookback, possible counter-leg linkage and the final episode's depth window.
      const from = tau - (t === 'H1' ? 60 : 135);
      const to = tau + horizon + (t === 'H1' ? 60 : 75);
      if (ser.observed(from, to)) out[t] = Number(episodes.some((e) => flashWindow(t, tau, e)));
    } else {
      const entry = store.c[tau - 1 - store.m0], exit = store.c[tau + horizon - 1 - store.m0];
      if (store.last >= tau + horizon && finite(entry) && entry > 0 && finite(exit) && exit > 0 && finite(thr[t]?.[sym])) {
        out[t] = Number(Math.abs(Math.log(exit) - Math.log(entry)) >= thr[t][sym]);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- the run ----------
export async function runShadow({ fetchJson, dataDir, now = Date.now(), modelsPath = MODELS_PATH, coins = COINS, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const tau = Math.floor(now / HOUR_MS) * 60, nowM = Math.floor(now / MIN_MS), errors = [];
  const state = loadState(dataDir);
  if (state.lastTau >= tau) { log(`flash-shadow ${iso(tau * MIN_MS)}: already logged this hour, nothing to do`); return { skipped: true }; }
  const meta = loadModels(dataDir, modelsPath);
  // 1. inputs
  const wrote = {};
  for (const sym of coins) wrote[sym] = await fetchBars(fetchJson, dataDir, sym, now, tau, errors);
  // hours since the last stored feature row (missed runs) are filled in before this hour, up to 7 days back
  const history = loadHistory(dataDir, tau);
  const lastRow = Math.max(...coins.map((s) => { const h = history.get(s); return h && h.length ? h[h.length - 1].tau : -Infinity; }));
  const fill = [];
  if (Number.isFinite(lastRow)) for (let h = Math.max(lastRow + 60, tau - 7 * DAY); h < tau; h += 60) fill.push(h);
  const earliest = fill.length ? fill[0] : tau;
  const oi = {}; for (const sym of coins) oi[sym] = await fetchOi(fetchJson, dataDir, sym, tau, errors, Math.min(tau - OI_DAYS * DAY, earliest - 7 * DAY - 60));
  const dvDays = Math.min(9, Math.max(3, Math.ceil((tau - earliest) / DAY) + 1));
  const dvol = { BTCUSDT: await fetchDvol(fetchJson, dataDir, 'BTC', now, errors, dvDays), ETHUSDT: await fetchDvol(fetchJson, dataDir, 'ETH', now, errors, dvDays) };
  const stores = {}, s30 = {}, s27 = {};
  for (const sym of coins) { stores[sym] = loadStore(dataDir, sym, tau - (STORE_DAYS - 1) * DAY, nowM); s30[sym] = e030Series(stores[sym]); s27[sym] = e027Series(stores[sym]); }
  const btcSer = s30.BTCUSDT || e030Series(loadStore(dataDir, 'BTCUSDT', tau - (STORE_DAYS - 1) * DAY, nowM));
  // 2. feature rows: the filled-in hours, then this hour
  const missed = [];
  for (const h of [...fill, tau]) {
    for (const sym of coins) {
      const row = e030Row(sym, h, s30[sym], btcSer, oi[sym], dvol[sym], history);
      row.kind = h === tau ? 'live' : 'history';
      appendFileSync(monthFile(dataDir, 'rows', h), JSON.stringify(clean(row)) + '\n');
      history.get(sym).push(row);
    }
    if (h !== tau && state.lastTau && h > state.lastTau) missed.push(h);
  }
  for (const h of missed) for (const sym of coins) appendFileSync(monthFile(dataDir, 'forecasts', h), JSON.stringify({ kind: 'missed', protocol: PROTOCOL, tau: h, tau_iso: iso(h * MIN_MS), sym }) + '\n');
  // 3. forecasts at tau
  // retired challengers stop being scored; everything else (frozen champions and references, live challengers) is logged every hour
  const retired = new Set(Object.values(state.registry?.slots || {}).flatMap((sl) => sl.retired || []));
  const models = meta.e030.filter((m) => !retired.has(m.id));
  const rankFrom = tau - RANK_DAYS * DAY;
  const forecasts = [];
  for (const sym of coins) {
    const row = history.get(sym).find((r) => r.tau === tau); const X = toX(row);
    const e27 = e027Features(s27[sym], tau, meta.e027.first_archive_minute[sym]);
    const p = { 'e027-tracked': e027Prob(meta.e027, e27.X) };
    const alarm = { 'e027-tracked': finite(p['e027-tracked']) ? p['e027-tracked'] >= meta.e027.alarm_threshold : null };
    const rank = {};
    const past = history.get(sym).filter((r) => r.tau >= rankFrom && r.tau < tau).map((r) => toX(r));
    for (const m of models) {
      const pm = e030Prob(m, sym, X, meta); p[m.id] = pm;
      if (!finite(pm)) continue;
      const hist = past.map((x) => e030Prob(m, sym, x, meta)).filter(finite).sort((a, b) => a - b);
      const enough = hist.length >= RANK_MIN;
      const below = hist.filter((v) => v < pm).length, ties = hist.filter((v) => v === pm).length;
      rank[m.id] = enough ? Math.round(10000 * (below + ties / 2) / hist.length) / 100 : null;
      alarm[m.id] = { rank5: enough ? pm >= quantileSorted(hist, 0.95) : null, rank1: enough ? pm >= quantileSorted(hist, 0.99) : null,
        train5: pm >= m.train_quantiles['0.95'], train1: pm >= m.train_quantiles['0.99'] };
    }
    const S = stores[sym];
    forecasts.push({ kind: 'forecast', protocol: PROTOCOL, models_version: meta.version, tau, tau_iso: iso(tau * MIN_MS), sym,
      last_bar: iso((S.last - 1) * MIN_MS), bars_last_hour: e27.bars_last_hour,
      oi_stamp: (() => { const s = oi[sym].stamps.filter((x) => x <= tau - 10); return s.length ? iso(s[s.length - 1] * MIN_MS) : null; })(),
      inputs: { ...Object.fromEntries(Object.entries(row).filter(([k]) => !['sym', 'tau', 'kind'].includes(k))), e027: { ...e27.raw } }, p, rank, alarm });
  }
  for (const f of forecasts) {
    f.issued_at = iso(Date.now());
    appendFileSync(monthFile(dataDir, 'forecasts', tau), JSON.stringify(clean(f)) + '\n');
  }
  // 4. settlement of matured forecasts (last 9 days)
  const settled = settle(dataDir, coins, stores, s30, meta, tau);
  // 5. monthly retrain and the promotion rule
  const registry = await promote(dataDir, meta, state, tau, coins, log);
  // the lab already shipped this month's challengers, so the first host refit is on the first run of next month
  let refit = null;
  if (state.lastRefitMonth && state.lastRefitMonth !== monthKey(tau)) refit = retrain(dataDir, meta, tau, registry);
  if (!state.lastRefitMonth || refit) state.lastRefitMonth = monthKey(tau);
  pruneStore(dataDir, nowM);
  state.lastTau = tau; state.registry = registry;
  saveState(dataDir, state);
  const alarms = forecasts.filter((f) => f.alarm['e027-tracked'] || Object.values(f.alarm).some((a) => a && a.rank5)).map((f) => f.sym.replace(/USDT$/, ''));
  const summary = { run_at: iso(now), protocol: PROTOCOL, tau: iso(tau * MIN_MS), coins: forecasts.length, bars_written: wrote, history_rows: fill.length, missed: missed.length,
    settled, refit: refit ? refit.map((m) => m.id) : null, alarms, errors };
  appendFileSync(join(dataDir, 'runs.ndjson'), JSON.stringify(summary) + '\n');
  log(`flash-shadow ${summary.tau}: ${forecasts.length} coins, settled ${settled}, missed ${missed.length}${alarms.length ? `, alarms ${alarms.join(' ')}` : ''}${refit ? `, retrained ${refit.length}` : ''}${errors.length ? `, errors: ${errors.slice(0, 4).join('; ')}` : ''}`);
  return { forecasts, settled, refit, errors, registry, missed };
}

function settle(dir, coins, stores, s30, meta, tau) {
  const from = tau - 9 * DAY;
  const done = new Set(readMonths(dir, 'settlements', from - 31 * DAY, tau).map((s) => `${s.sym}:${s.tau}:${s.target}`));
  const fc = readMonths(dir, 'forecasts', from, tau).filter((f) => f.kind === 'forecast' && f.tau >= from);
  const eps = {}; for (const sym of coins) eps[sym] = detectEpisodes(stores[sym], e027Series(stores[sym]).ok);
  let n = 0;
  for (const f of fc) {
    if (!coins.includes(f.sym)) continue;
    const want = ['H1', 'Y1', 'Y2', 'Y3', 'Y4'].filter((t) => !done.has(`${f.sym}:${f.tau}:${t}`));
    if (!want.length) continue;
    const lab = labelsFor(f.sym, f.tau, stores[f.sym], eps[f.sym], s30[f.sym], meta.size_thresholds_log, want);
    for (const [t, y] of Object.entries(lab)) {
      const evidence = y === 1 && ['H1', 'Y1', 'Y2'].includes(t) ? { flash_events: flashEvidence(f, t, eps[f.sym]) } : {};
      appendFileSync(monthFile(dir, 'settlements', f.tau), JSON.stringify(clean({ protocol: PROTOCOL, tau: f.tau, tau_iso: f.tau_iso, sym: f.sym, target: t, y, ...evidence, settled_at: iso(Date.now()) })) + '\n');
      done.add(`${f.sym}:${f.tau}:${t}`); n++;
    }
  }
  return n;
}

const TARGET_OF = (m) => m.target;
/** Champion/challenger registry per slot, recomputed from the logs: daily blocks of paired log loss, in order. */
async function promote(dir, meta, state, tau, coins, log) {
  const reg = state.registry || { slots: {} };
  for (const [slot, def] of Object.entries(meta.slots)) {
    if (slot === 'flash-1h') { reg.slots[slot] = { champion: def.champion, frozen: true }; continue; }
    const s = reg.slots[slot] || { champion: def.champion, history: [], challengers: [] };
    const champ = meta.e030.find((m) => m.id === s.champion); if (!champ) { reg.slots[slot] = s; continue; }
    if (!Number.isInteger(s.last_alpha_index)) {
      const history = s.history || [], retired = s.retired || [];
      const visible = Math.max(0, ...s.challengers.map((c) => c.alpha_index), ...history.map((h) => h.alpha_index || 0));
      // Older registries kept only retired IDs. Each champion change can start one new epoch per challenger.
      const legacyBound = retired.length ? (history.length + 1) * (s.challengers.length + history.length + retired.length) : 0;
      s.last_alpha_index = Math.max(visible, legacyBound);
    }
    for (const m of meta.e030) {
      if (m.spec !== champ.spec || m.id === s.champion || m.scheme !== 'retrained' || s.challengers.some((c) => c.id === m.id) || (s.retired || []).includes(m.id)) continue;
      s.challengers.push({ id: m.id, alpha_index: ++s.last_alpha_index, epoch_start: dayStart(tau) + DAY, admitted: iso(tau * MIN_MS) });
    }
    while (s.challengers.length > LIVE_CHALLENGERS) { const old = s.challengers.shift(); (s.retired ||= []).push(old.id); }
    reg.slots[slot] = s;
  }
  const H = Object.fromEntries(meta.e030.map((m) => [m.id, m.horizon_hours]));
  const fc = new Map(), st = new Map();
  const earliest = Math.min(...Object.values(reg.slots).flatMap((s) => (s.challengers || []).map((c) => c.epoch_start)), tau);
  for (const f of readMonths(dir, 'forecasts', earliest, tau)) if (f.kind === 'forecast' && f.tau >= earliest) fc.set(`${f.sym}:${f.tau}`, f);
  for (const r of readMonths(dir, 'settlements', earliest, tau)) st.set(`${r.sym}:${r.tau}:${r.target}`, r.y);
  for (const [slot, s] of Object.entries(reg.slots)) {
    if (s.frozen) continue;
    const champ = meta.e030.find((m) => m.id === s.champion); if (!champ) continue;
    const tgt = TARGET_OF(champ), h = H[champ.id];
    for (const c of [...s.challengers]) {
      const xs = [];
      for (let d = c.epoch_start; d + DAY + h * 60 + 75 <= tau; d += DAY) {
        let sum = 0, k = 0;
        for (let hh = d; hh < d + DAY; hh += 60) for (const sym of coins) {
          const f = fc.get(`${sym}:${hh}`); const y = st.get(`${sym}:${hh}:${tgt}`);
          if (!f || !(y === 0 || y === 1)) continue;
          const a = f.p[s.champion], b = f.p[c.id]; if (!finite(a) || !finite(b)) continue;
          sum += logLoss(a, y) - logLoss(b, y); k++;
        }
        if (k) xs.push(sum / k / BOUND);
      }
      const { e, n } = eValue(xs), worse = eValue(xs.map((x) => -x)).e;
      Object.assign(c, { e_value: e, e_worse: worse, blocks: n, mean_x: n ? xs.reduce((a, b) => a + b, 0) / n : null, threshold: 1 / alphaFor(c.alpha_index) });
      if (e >= 1 / alphaFor(c.alpha_index) && n >= MIN_BLOCKS(h)) {
        (s.history ||= []).push({ champion: s.champion, replaced_by: c.id, at: iso(tau * MIN_MS), e, blocks: n, alpha_index: c.alpha_index });
        log(`flash-shadow: ${slot} champion ${s.champion} -> ${c.id} (e=${e.toFixed(1)}, ${n} blocks)`);
        s.champion = c.id; s.challengers = s.challengers.filter((x) => x.id !== c.id);
        for (const x of s.challengers) {
          x.alpha_index = ++s.last_alpha_index;
          x.epoch_start = dayStart(tau) + DAY;
        }
        break;
      }
      if (worse >= RETIRE_E && n >= MIN_BLOCKS(h)) { s.challengers = s.challengers.filter((x) => x.id !== c.id); (s.retired ||= []).push(c.id); }
    }
  }
  writeFileSync(join(dir, 'registry.json'), JSON.stringify(clean(reg), null, 1));
  return reg;
}

/** First run of a month: retrain each slot champion's spec on the lab matrix plus every settled host row. */
export function retrain(dir, meta, tau, registry) {
  const p = join(dir, 'train_matrix.csv.gz'); if (!existsSync(p)) return null;
  const labMax = (() => { const D0 = loadTrainMatrix(dir); let mx = -Infinity; for (let i = 0; i < D0.n; i++) if (D0.tau[i] > mx) mx = D0.tau[i]; return mx; })();
  const st = new Map(); for (const s of readMonths(dir, 'settlements', labMax, tau)) st.set(`${s.sym}:${s.tau}:${s.target}`, s.y);
  const host = readMonths(dir, 'rows', labMax + 60, tau).filter((r) => r.tau > labMax && r.tau < tau).map(revive)
    .map((r) => ({ sym: r.sym, tau: r.tau, X: toX(r), y: Object.fromEntries(['Y1', 'Y2', 'Y3', 'Y4'].map((t) => [t, st.has(`${r.sym}:${r.tau}:${t}`) ? st.get(`${r.sym}:${r.tau}:${t}`) : NaN])) }));
  const D = loadTrainMatrix(dir, host), label = monthKey(tau), out = [];
  mkdirSync(join(dir, 'models'), { recursive: true });
  const specs = new Set(Object.values(registry.slots).filter((s) => !s.frozen).map((s) => meta.e030.find((m) => m.id === s.champion)?.spec).filter(Boolean));
  const from = Date.UTC(2022, 3, 1) / MIN_MS, hype = D.symCodes.indexOf('HYPEUSDT');
  for (const specId of specs) {
    const spec = meta.e030.find((m) => m.spec === specId && m.scheme === 'frozen');
    const coins = new Set(spec.coins.map((c) => D.symCodes.indexOf(c))), yc = D.Y[spec.target], base = spec.inputs.filter((c) => c.startsWith('b_')).map((c) => D.X[c]);
    const idx = []; let last = -Infinity;
    for (let i = 0; i < D.n; i++) {
      if (!coins.has(D.sym[i]) || D.sym[i] === hype || D.tau[i] < from || !(yc[i] === 0 || yc[i] === 1) || base.some((col) => !finite(col[i]))) continue;
      idx.push(i); if (D.tau[i] > last) last = D.tau[i];
    }
    const { id: _id, spec: _spec, scheme: _scheme, role: _role, design_columns: _dc, fill: _fill, coef: _coef, intercept: _int, train_quantiles: _tq, train_rows: _tr, train_positives: _tp, train_from: _tf, train_to: _tt, ...keep } = spec;
    const m = trainModel({ ...keep, spec: spec.spec }, D, Int32Array.from(idx), meta, label);
    Object.assign(m, { fitted_at: iso(Date.now()), train_from: iso(from * MIN_MS), train_to: iso(last * MIN_MS), host_rows: D.n - D.labRows });
    writeFileSync(join(dir, 'models', `${m.id}.json`), JSON.stringify(clean(m)));
    out.push(m);
  }
  return out;
}

// ---------------------------------------------------------------- verification against the lab ----------
export async function verifyAgainstLab({ fetchJson, dataDir, verifyPath, modelsPath = MODELS_PATH, log = console.log }) {
  const V = JSON.parse(readFileSync(verifyPath, 'utf8')); const meta = loadModels(dataDir, modelsPath);
  const tauLast = V.tau_last, nowMs = (tauLast + 60) * MIN_MS, errors = [];
  const stores = {}, s30 = {}, s27 = {}, oi = {};
  for (const sym of COINS) { stores[sym] = loadStore(dataDir, sym, tauLast - (STORE_DAYS - 1) * DAY, tauLast); s30[sym] = e030Series(stores[sym]); s27[sym] = e027Series(stores[sym]); }
  const tmp = join(dataDir, 'verify-tmp'); mkdirSync(tmp, { recursive: true });
  const tau0 = Math.min(...V.rows.map((r) => r.tau));
  for (const sym of COINS) oi[sym] = await fetchOi(fetchJson, tmp, sym, tauLast, errors, tau0 - 7 * DAY - 60);
  const dvDays = Math.ceil((tauLast - tau0) / DAY) + 2;
  const dvol = { BTCUSDT: await fetchDvol(fetchJson, tmp, 'BTC', nowMs, errors, dvDays), ETHUSDT: await fetchDvol(fetchJson, tmp, 'ETH', nowMs, errors, dvDays) };
  const history = loadHistory(dataDir, tauLast + 60, 0);   // rows at or after a verify hour fall outside its [day - 90d, day) windows
  // a verify hour whose 90-day rank window starts before the seed's first row sees a shorter table than the lab did: kept apart
  const seedStart = Math.max(...COINS.map((s) => (history.get(s)[0] || { tau: Infinity }).tau));
  const worst = {}, partial = {}; let W = worst; const bump = (k, a, b) => {
    if (!finite(a) && !finite(b)) return; const d = finite(a) && finite(b) ? Math.abs(a - b) / Math.max(1e-12, Math.abs(b)) : Infinity;
    if (!(k in W) || d > W[k].d) W[k] = { d, a, b, sym: cur.sym, tau: iso(cur.tau * MIN_MS) };
  };
  let cur = null, covered = 0;
  for (const r of V.rows) {
    cur = r; W = dayStart(r.tau) - 90 * DAY >= seedStart ? worst : partial; if (W === worst) covered++;
    const row = e030Row(r.sym, r.tau, s30[r.sym], s30.BTCUSDT, oi[r.sym], dvol[r.sym], history);
    for (const k of ['rv_60', 'rv_1440', 'rv_7d', 'rv_30d', 'oi_chg_1440', 'oi_chg_7d', 'oi_turn', 'p_rv_7d', 'btc_rv_60_relmed', 'btc_rv_1440_relmed', 'dvol', 'dvol_vrp']) bump(k, row[k], nz(r[k]));
    const X = toX(row);
    for (const m of meta.e030) bump(`p:${m.id}`, e030Prob(m, r.sym, X, meta), nz(r[`p:${m.id}`]));
    const e27 = e027Features(s27[r.sym], r.tau, meta.e027.first_archive_minute[r.sym]);
    for (const k of meta.e027.feature_order) bump(`e027:${k}`, e27.X[k], nz(r[k]));
    bump('p:e027-tracked', e027Prob(meta.e027, e27.X), nz(r['p:e027-tracked']));
  }
  const epsWorst = { matched: 0, missing: 0, extra: 0, depth: 0 };
  const lo = Math.max(tauLast - (STORE_DAYS - 3) * DAY, dayStart(Math.min(...V.e027_episodes_nov.map((e) => e.m_t0))));   // the lab list starts 2026-11-05
  for (const sym of COINS) {
    const js = detectEpisodes(stores[sym]).filter((e) => e.m_t0 >= lo && e.m_t0 < Date.UTC(2026, 11, 1) / MIN_MS);
    const py = V.e027_episodes_nov.filter((e) => e.sym === sym && e.m_t0 >= lo);
    for (const e of py) {
      const j = js.find((x) => x.m_t0 === e.m_t0 && x.side === e.side);
      if (!j || j.ref_m !== e.ref_m || j.counted !== e.counted) { epsWorst.missing++; continue; }
      epsWorst.matched++; epsWorst.depth = Math.max(epsWorst.depth, Math.abs(j.depth15 - e.depth15));
    }
    for (const x of js.filter((x) => !py.some((e) => e.m_t0 === x.m_t0 && e.side === x.side))) {
      epsWorst.extra++; (epsWorst.extra_list ||= []).push({ sym, t0: iso(x.m_t0 * MIN_MS), side: x.side, depth15: x.depth15, counted: x.counted, tier: x.tier });
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  return { rows: V.rows.length, covered, worst, partial_window: partial, episodes: epsWorst, errors };
}

// ---------------------------------------------------------------- entry ----------
async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-flash-shadow/1' } });
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dataDir = process.env.FLASH_SHADOW_DIR || '/var/lib/fcs-flash-shadow';
  const vi = process.argv.indexOf('--verify');
  const job = vi > 0
    ? verifyAgainstLab({ fetchJson: fetchJsonLive, dataDir, verifyPath: process.argv[vi + 1] }).then((r) => { console.log(JSON.stringify(r, null, 1)); })
    : runShadow({ fetchJson: fetchJsonLive, dataDir });
  job.then(() => process.exit(0)).catch((e) => { console.error(`flash-shadow failed: ${e?.stack || e}`); process.exit(1); });
}
export { MODELS_PATH };
