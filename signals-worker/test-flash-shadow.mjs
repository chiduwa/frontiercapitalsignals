// Flash-risk shadow (L27 + L30): the ported lab maths against fixtures the lab's own code produced
// (fcs-forecasting-lab E030 shadow/make_fixtures.py), and the hourly run end to end on a synthetic store without network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  detectEpisodes, quantileTable, toPct, median, quantileSorted, fitLogistic, eValue, alphaFor, logLoss, toX, e030Prob, e027Prob,
  loadModels, writeBars, runShadow, COINS, BOUND, LAMBDAS, MODELS_PATH
} from './scripts/flash-shadow.mjs';

const FIX = new URL('./test-fixtures/flash-shadow/', import.meta.url);
const fixture = (name) => JSON.parse(readFileSync(new URL(name, FIX), 'utf8'));
const arr = (a) => Float64Array.from(a, (v) => (v === null ? NaN : v));
const close = (a, b, rel, msg) => assert.ok(Math.abs(a - b) <= rel * Math.max(1e-12, Math.abs(b)), `${msg}: ${a} vs ${b}`);

test('episode detector matches E027 flash.episodes on the synthetic series', () => {
  const F = fixture('detector.json');
  const S = { m0: F.m0, n: F.c.length, o: arr(F.o), h: arr(F.h), l: arr(F.l), c: arr(F.c), qv: arr(F.qv) };
  const got = detectEpisodes(S);
  assert.equal(got.length, F.episodes.length);
  F.episodes.forEach((e, i) => {
    const g = got[i];
    assert.deepEqual([g.t0, g.ref_idx, g.side, g.counted, g.tier], [e.t0, e.ref_idx, e.side, e.counted, e.tier], `episode ${i}`);
    close(g.depth15, e.depth15, 1e-9, `depth ${i}`);
    assert.equal(g.m_t0, F.m0 + e.t0);
  });
  // the counter-leg inside the spike's hour is logged but not counted
  assert.ok(got.some((e) => !e.counted));
});

test('quantile tables and mid-rank percentiles match numpy and features.to_pct', () => {
  const F = fixture('quantile.json');
  assert.equal(F.levels, 201);
  for (const c of F.cases) {
    const Q = quantileTable(arr(c.x));
    Q.forEach((q, i) => close(q, c.q[i], 1e-12, `level ${i}`));
    c.probes.forEach((p, i) => assert.equal(toPct(p, c.q), c.ranks[i], `probe ${p}`));
    close(median(Array.from(arr(c.x))), c.median, 1e-12, 'median');
    close(quantileSorted(Array.from(arr(c.x)).filter(Number.isFinite).sort((a, b) => a - b), 0.95), c.q95, 1e-12, 'q95');
  }
  assert.ok(Number.isNaN(toPct(NaN, F.cases[0].q)));
});

test('Newton logistic fit reaches the sklearn C=1 optimum', () => {
  const F = fixture('logistic.json');
  const n = F.X.length, p = F.X[0].length, X = Float64Array.from(F.X.flat());
  const fit = fitLogistic(X, n, p, Float64Array.from(F.y));
  fit.coef.forEach((c, j) => close(c, F.coef[j], 1e-5, `coef ${j}`));
  close(fit.intercept, F.intercept, 1e-5, 'intercept');
});

test('model scoring reproduces the lab probabilities from the lab inputs', () => {
  const meta = loadModels(mkdtempSync(join(tmpdir(), 'flash-shadow-m-')), MODELS_PATH);
  const { rows } = fixture('models-sample.json');
  assert.equal(rows.length, 16);
  for (const r of rows) {
    const row = { tau: r.tau };
    for (const k of ['rv_60', 'rv_1440', 'rv_7d', 'rv_30d', 'oi_chg_1440', 'oi_chg_7d', 'oi_turn', 'p_rv_7d', 'btc_rv_60_relmed', 'btc_rv_1440_relmed', 'dvol', 'dvol_vrp']) row[k] = r[k] === null ? NaN : r[k];
    const X = toX(row);
    for (const [k, v] of Object.entries(X)) {
      if (r[k] === null) assert.ok(Number.isNaN(v), `${r.sym} ${k} should be missing`);
      else assert.ok(Math.abs(v - r[k]) < 1e-8, `${r.sym} ${k}: ${v} vs ${r[k]}`);
    }
    for (const m of meta.e030) {
      const want = r[`p:${m.id}`], got = e030Prob(m, r.sym, X, meta);
      if (want === null) assert.ok(Number.isNaN(got), `${m.id} ${r.sym} not covered`);
      else close(got, want, 1e-7, `${m.id} ${r.sym}`);
    }
    close(e027Prob(meta.e027, r), r['p:e027-tracked'], 1e-7, `e027 ${r.sym}`);
  }
});

test('bounded-loss e-process: no evidence at zero, alpha spending, clipped log loss', () => {
  assert.deepEqual(eValue([]), { e: 1, n: 0 });
  assert.equal(eValue(Array(30).fill(0)).e, 1);
  const x = 0.1, n = 60, want = LAMBDAS.reduce((s, l) => s + (1 + l * x) ** n, 0) / LAMBDAS.length;
  close(eValue(Array(n).fill(x)).e, want, 1e-12, 'e after 60 blocks');
  assert.ok(eValue(Array(n).fill(-x)).e < 1);
  close(1 / alphaFor(1), Math.PI ** 2 / 0.3, 1e-12, 'first threshold');
  assert.ok(alphaFor(2) < alphaFor(1));
  close(logLoss(0, 0), -Math.log(1 - 1e-4), 1e-12, 'clip low');
  close(logLoss(0, 1), BOUND + logLoss(0, 0), 1e-12, 'bound');
});

// ---------------------------------------------------------------- end to end ----------
const MIN = 60_000, DAY = 1440;
const T0 = Date.parse('2026-12-03T12:02:30Z');                 // first run; the hour is 12:00
const CRASH = Date.parse('2026-12-03T13:10:00Z') / MIN;         // SOL falls 7% over 5 minutes inside the 13:00 hour
const noise = (m, k) => { const s = Math.sin(m * 12.9898 + k * 78.233) * 43758.5453; return s - Math.floor(s) - 0.5; };
function price(sym, m) {
  const k = COINS.indexOf(sym);
  let lp = Math.log(100 * (k + 1)) + 0.002 * Math.sin(m / 53 + k) + 0.0015 * Math.sin(m / 7.3 + 2 * k) + 0.002 * noise(m, k);
  if (sym === 'SOLUSDT' && m >= CRASH) lp += Math.log(m >= CRASH + 5 ? 0.93 : 1 - 0.07 * (m - CRASH) / 5);
  return Math.fround(Math.exp(lp));
}
const bar = (sym, m) => {
  const o = price(sym, m - 1), c = price(sym, m), qv = 1e6 * (1 + 0.5 * noise(m, 9));
  return { m, o, h: Math.fround(Math.max(o, c) * 1.0005), l: Math.fround(Math.min(o, c) * 0.9995), c, qv: Math.fround(qv), tbq: Math.fround(qv / 2), nt: 100, ic: c };
};
function fakeFetch(clock) {
  return async (url) => {
    const u = new URL(url), q = Object.fromEntries(u.searchParams), now = clock.now;
    if (u.pathname.endsWith('/klines') || u.pathname.endsWith('/indexPriceKlines')) {
      const sym = q.symbol || q.pair, out = [];
      for (let m = Number(q.startTime) / MIN; out.length < Number(q.limit) && m * MIN <= now; m++) {
        const b = bar(sym, m);
        out.push([m * MIN, String(b.o), String(b.h), String(b.l), String(b.c), '1', m * MIN + MIN - 1, String(b.qv), 100, '1', String(b.tbq), '0']);
      }
      return out;   // the last one is the unfinished minute: the job must drop it
    }
    if (u.pathname.endsWith('/openInterestHist')) {
      const out = [], k = COINS.indexOf(q.symbol);
      for (let t = Math.ceil(Number(q.startTime) / 300_000) * 300_000; t <= Math.min(Number(q.endTime), now) && out.length < 500; t += 300_000) {
        const oi = 1e6 * (k + 1) * (1 + 0.05 * Math.sin(t / 86_400_000));
        out.push({ symbol: q.symbol, timestamp: t, sumOpenInterest: String(oi), sumOpenInterestValue: String(oi * 100) });
      }
      return out;
    }
    if (u.pathname.endsWith('/get_volatility_index_data')) {
      const data = [];
      for (let t = Math.ceil(Number(q.start_timestamp) / 3_600_000) * 3_600_000; t <= Number(q.end_timestamp); t += 3_600_000) data.push([t, 50, 51, 49, 50 + Math.sin(t / 3.6e6)]);
      return { result: { data } };
    }
    throw new Error(`unexpected url ${url}`);
  };
}
const ndjson = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('hourly run: forecasts every coin, skips a repeated hour, logs a missed hour, settles a flash crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flash-shadow-'));
  try {
    const t0m = Math.floor(T0 / MIN), start = (Math.floor(t0m / DAY) - 34) * DAY;
    for (const sym of COINS) { const bars = []; for (let m = start; m < t0m - 32; m++) bars.push(bar(sym, m)); writeBars(dir, sym, bars); }
    const clock = { now: T0 }, fetchJson = fakeFetch(clock), quiet = () => {};
    const a = await runShadow({ fetchJson, dataDir: dir, now: clock.now, log: quiet });
    assert.equal(a.forecasts.length, COINS.length);
    assert.deepEqual(a.errors, []);
    for (const f of a.forecasts) {
      assert.equal(f.tau_iso, '2026-12-03T12:00:00.000Z');
      assert.equal(f.bars_last_hour, 60, `${f.sym} has a full last hour`);
      assert.equal(f.last_bar, '2026-12-03T12:01:00.000Z', 'the unfinished minute is not stored');
      for (const id of ['e027-tracked', 'e030-y1-base', 'e030-y1-lev', 'e030-y2-lev']) assert.ok(f.p[id] > 0 && f.p[id] < 1, `${f.sym} ${id}`);
      assert.equal(f.rank['e030-y1-lev'], null, 'no 90-day history yet: no rank alarm');
      assert.ok(Number.isFinite(f.inputs.oi_chg_1440), `${f.sym} OI change present`);
    }
    const btc = a.forecasts.find((f) => f.sym === 'BTCUSDT'), sol = a.forecasts.find((f) => f.sym === 'SOLUSDT');
    assert.ok(btc.p['e030-y2be-opt'] > 0 && Number.isFinite(btc.inputs.dvol), 'BTC reads DVOL');
    assert.ok(!Number.isFinite(sol.p['e030-y2be-opt']), 'the BTC/ETH options model does not score SOL');

    assert.equal((await runShadow({ fetchJson, dataDir: dir, now: clock.now, log: quiet })).skipped, true, 'same hour twice');
    clock.now = T0 + 3_600_000; await runShadow({ fetchJson, dataDir: dir, now: clock.now, log: quiet });
    clock.now = T0 + 3 * 3_600_000; const c = await runShadow({ fetchJson, dataDir: dir, now: clock.now, log: quiet });   // 14:00 missed
    assert.deepEqual(c.missed, [Date.parse('2026-12-03T14:00:00Z') / MIN]);

    const fc = ndjson(join(dir, 'forecasts-2026-12.ndjson'));
    assert.equal(fc.filter((f) => f.kind === 'forecast').length, 3 * COINS.length);
    assert.equal(fc.filter((f) => f.kind === 'missed' && f.tau_iso === '2026-12-03T14:00:00.000Z').length, COINS.length);
    const rows = ndjson(join(dir, 'rows-2026-12.ndjson'));
    assert.equal(rows.filter((r) => r.kind === 'history').length, COINS.length, 'the missed hour still gets feature rows');

    const st = ndjson(join(dir, 'settlements-2026-12.ndjson'));
    const h1 = st.filter((s) => s.target === 'H1');
    assert.equal(h1.length, 2 * COINS.length, '12:00 and 13:00 have matured; 15:00 has not');
    assert.deepEqual(h1.filter((s) => s.y === 1).map((s) => `${s.sym} ${s.tau_iso}`), ['SOLUSDT 2026-12-03T13:00:00.000Z']);
    assert.equal(st.filter((s) => s.target !== 'H1').length, 0, '24-hour and 7-day outcomes are not yet mature');

    const reg = JSON.parse(readFileSync(join(dir, 'registry.json'), 'utf8'));
    assert.equal(reg.slots['flash-1h'].frozen, true, 'the E027 model is frozen');
    assert.deepEqual(reg.slots['flash-24h'].challengers.map((x) => x.id), ['e030-y1-lev@retrained-2026-12']);
    assert.equal(reg.slots['flash-24h'].champion, 'e030-y1-lev');
    const runs = ndjson(join(dir, 'runs.ndjson'));
    assert.equal(runs.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
