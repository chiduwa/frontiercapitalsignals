// Range watch: pure engine, wording and the job's push/settle cycle, on simulated prices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contiguous, methodVariances, track, choose, forecastSeries, marketIndex, settleSent, formatDigest, fmtPrice, runWatch, PROTOCOL, ASSETS, MODELS } from './scripts/range-watch.mjs';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-10-01T00:00:00Z');
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function normal(r) { const u = Math.max(r(), 1e-12), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
// n hourly bars of iid normal log returns with the given hourly sd, ending at `end`.
function sim(n, sd, seed = 1, end = T0 + 1000 * HOUR, start = 100) {
  const r = rng(seed), bars = []; let c = start;
  for (let i = 0; i < n; i++) {
    const x = sd * normal(r), prev = c; c = prev * Math.exp(x);
    const wig = Math.abs(sd * normal(r)) * 0.5;
    bars.push({ t: end - (n - 1 - i) * HOUR, h: Math.max(prev, c) * Math.exp(wig), l: Math.min(prev, c) * Math.exp(-wig), c });
  }
  return bars;
}

test('contiguous keeps the last unbroken run of hours', () => {
  const b = sim(10, 0.01);
  const gap = [...b.slice(0, 4), ...b.slice(5)];
  assert.equal(contiguous(gap).length, 5);
  assert.equal(contiguous(b).length, 10);
});

test('a forecast made at an hour never changes when later hours change (no look-ahead)', () => {
  const full = sim(700, 0.01, 7);
  const cut = full.slice(0, 500);
  const altered = [...cut, ...sim(200, 0.05, 99, full[699].t, cut[499].c)];
  for (const m of MODELS) for (const H of [1, 4, 24]) {
    const a = track(cut, methodVariances(cut), m, H), b = track(altered, methodVariances(altered), m, H);
    const last = a[a.length - 1], same = b.find((x) => x.i === last.i);
    assert.ok(Math.abs(last.w - same.w) < 1e-12, `${m} ${H}h`);
  }
});

test('on steady 1% hourly swings the 80% ranges hold about 80% and the multiplier is about 1.28', () => {
  const b = sim(1000, 0.01, 3), mv = methodVariances(b);
  for (const H of [1, 4]) {
    const rows = track(b, mv, 'ewma2d', H).filter((x) => x.hit !== undefined).slice(200);
    const held = rows.filter((x) => x.hit).length / rows.length;
    assert.ok(held > 0.74 && held < 0.86, `${H}h held ${held}`);
    const k = rows[rows.length - 1].k;
    assert.ok(k > 1.1 && k < 1.45, `k ${k}`);
  }
});

test('a method that has been too narrow widens itself', () => {
  // Calm for 600 hours, then twice the swings: the multiplier fitted on recent misses rises above the calm one.
  const calm = sim(600, 0.005, 5), wild = sim(400, 0.01, 6, calm[599].t + 400 * HOUR, calm[599].c);
  const b = [...calm, ...wild], rows = track(b, methodVariances(b), 'week', 1);
  const kCalm = rows.find((x) => x.i === 599).k, kAfter = rows.find((x) => x.i === 700).k;
  assert.ok(kAfter > kCalm * 1.1, `${kCalm} -> ${kAfter}`);
});

test('choose picks the lowest score and applies the reliability rule', () => {
  const b = sim(1000, 0.01, 11), f = choose(b, methodVariances(b), 1);
  assert.equal(f.model, f.ranking[0].m);
  assert.ok(f.ranking.every((x, i, a) => i === 0 || a[i - 1].score <= x.score));
  assert.equal(f.reliable, f.hits >= 19 && f.recentHits >= 5);
  assert.ok(f.lo < f.price && f.price < f.hi);
  assert.ok(f.typical > 0 && f.typical < f.pct80);
});

test('too little history is an error, not a forecast', () => {
  assert.match(forecastSeries(sim(100, 0.01)).error, /hours of history/);
});

test('market index is supply x price over the hours every member has', () => {
  const a = [{ t: 1, c: 2 }, { t: 2, c: 3 }], b = [{ t: 2, c: 10 }, { t: 3, c: 11 }];
  assert.deepEqual(marketIndex({ A: a, B: b }, { A: 100, B: 5 }), [{ t: 2, h: 350, l: 350, c: 350 }]);
});

test('pushed ranges settle once their hour has passed', () => {
  const sent = [{ asset: 'BTC', H: 1, t: 0, lo: 9, hi: 11 }, { asset: 'BTC', H: 4, t: 0, lo: 9, hi: 11 }, { asset: 'ETH', H: 1, t: -100 * HOUR, lo: 1, hi: 2 }];
  const { keep, settled } = settleSent(sent, (a, t) => (a === 'BTC' && t === HOUR ? 12 : null), 2 * HOUR);
  assert.deepEqual(settled.map((s) => [s.H, s.held]), [[1, false]]);
  assert.deepEqual(keep.map((s) => s.H), [4]);   // ETH is past its 48 h grace and dropped
});

test('digest: only reliable ranges, a not-yet list, the record, no direction, no em dashes', () => {
  const f = (H, reliable) => ({ H, reliable, lo: 98, hi: 102, pct80: 2, hits: reliable ? 20 : 15, of: 24 });
  const d = formatDigest([{ asset: 'BTC', price: 100, horizons: { 1: f(1, true), 4: f(4, false), 24: f(24, true) } }, { asset: 'MARKET', error: 'only 10 hours of history' }],
    { 1: { held: 3, total: 4, unscored: 2 } }, Date.parse('2026-12-06T08:00:00Z'));
  assert.equal(d.title, 'Ranges 08:00 UTC: 2 of 3 met the recent hit threshold');
  assert.match(d.message, /BTC 100\.0: 1h 98\.0-102\.0 \(\+\/-2\.0%\) \| 24h 98\.0-102\.0/);
  assert.match(d.message, /Below the recent hit threshold or unavailable \(hits in last 24\): BTC 4h 15\/24, Market \(only 10 hours of history\)\./);
  assert.match(d.message, /held so far: 1h 3\/4\./);
  assert.match(d.message, /verifiable closing price or basket: 2/);
  assert.match(d.message, /not direction/);
  assert.doesNotMatch(d.title + d.message, /—/);
  assert.match(d.title, /^[\x20-\x7e]+$/);
  assert.equal(fmtPrice(0.04411, 0.04615), '0.04411');
  assert.equal(fmtPrice(1.252e12, 1.298e12), '1.252T');
  assert.equal(fmtPrice(42146.4, 43992), '42,146');
});

test('runWatch: digest pushed once per digest hour, ranges logged, then settled and tallied', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-range-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const end = Date.parse('2026-12-06T08:00:00Z');
  const P = { ...PROTOCOL, history_hours: 420 };   // a shorter history keeps the guardrail run quick
  const make = (endT) => {
    const data = Object.fromEntries([...ASSETS, 'AAA', 'BBB'].map((s, i) => [s, sim(420, 0.008, 100 + i, endT)]));
    return async (url) => {
      if (url.includes('premiumIndex')) return [{ symbol: 'AAAUSDT', markPrice: '10' }, { symbol: 'BBBUSDT', markPrice: '5' }, { symbol: 'USDCUSDT', markPrice: '1' }];
      const sym = url.match(/symbol=([A-Z0-9]+)USDT/)[1];
      return (data[sym] || []).map((b) => [b.t - HOUR, '0', String(b.h), String(b.l), String(b.c), '0', b.t - 1]);
    };
  };
  const posts = [];
  const post = async (m) => { posts.push(m); };
  const readSupply = async () => ({ AAA: 1000, BBB: 50, USDC: 1e9 });
  const r1 = await runWatch({ fetchJson: make(end), readSupply, post, dataDir: dir, now: end + 120_000, log: () => {}, P });
  assert.equal(posts.length, 1);
  assert.deepEqual(r1.members, ['AAA', 'BBB']);   // the stablecoin is not in the market
  assert.ok(r1.results.find((x) => x.asset === 'MARKET').horizons);
  await runWatch({ fetchJson: make(end), readSupply, post, dataDir: dir, now: end + 300_000, log: () => {}, P });
  assert.equal(posts.length, 1, 'same hour: no second digest');
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  const sent1h = state.sent.filter((s) => s.H === 1).length;
  const r3 = await runWatch({ fetchJson: make(end + HOUR), readSupply, post, dataDir: dir, now: end + HOUR + 120_000, log: () => {}, P });
  assert.equal(posts.length, 1, '09:00 is not a digest hour');
  assert.equal(r3.settled.filter((s) => s.H === 1).length, sent1h);
  const tally = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).tally;
  assert.equal(tally[1].total, sent1h);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('runs-')) && readdirSync(dir).some((f) => f.startsWith('digests-')));
});

test('phone hours: every digest hour is issued and scored, the phone hears one short note a day', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-range-quiet-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const P = { ...PROTOCOL, history_hours: 420 }, posts = [], eight = Date.parse('2026-12-06T08:00:00Z');
  const go = (end) => runWatch({ phoneHours: [12], P, dataDir: dir, now: end + 120_000, log: () => {}, readSupply: async () => ({}), post: async (m) => { posts.push(m); },
    fetchJson: async (url) => (url.includes('premiumIndex') ? [] : sim(420, 0.008, 100 + ASSETS.indexOf(url.match(/symbol=([A-Z0-9]+)USDT/)[1]), end).map((b) => [b.t - HOUR, '0', String(b.h), String(b.l), String(b.c), '0', b.t - 1])) });
  const quiet = await go(eight), saved = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal(posts.length, 0); assert.equal(quiet.pushed, false);
  const issued = saved().sent.length; assert.ok(issued > 0, 'issued for scoring all the same');
  await go(eight); assert.equal(saved().sent.length, issued, 'the same hour is issued once');
  const noon = await go(eight + 4 * HOUR);
  assert.equal(posts.length, 1); assert.equal(noon.pushed, true);
  assert.match(posts[0].title, /^Ranges to 12:00 UTC tomorrow$/); assert.ok(posts[0].message.length < 700, posts[0].message);
  assert.ok(noon.settled.length > 0, 'the quiet hour\'s ranges were scored');
});

test('a refused noon note is tried again within the hours that follow, and its ranges are scored either way', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-range-retry-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const P = { ...PROTOCOL, history_hours: 420 }, posts = [], noon = Date.parse('2026-12-06T12:00:00Z');
  let up = false;
  const go = (end) => runWatch({ phoneHours: [12], P, dataDir: dir, now: end + 120_000, log: () => {}, readSupply: async () => ({}),
    post: async (m) => { if (!up) throw new Error('ntfy HTTP 503'); posts.push(m); },
    fetchJson: async (url) => (url.includes('premiumIndex') ? [] : sim(420, 0.008, 100 + ASSETS.indexOf(url.match(/symbol=([A-Z0-9]+)USDT/)[1]), end).map((b) => [b.t - HOUR, '0', String(b.h), String(b.l), String(b.c), '0', b.t - 1])) });
  const saved = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal((await go(noon)).pushed, false);
  assert.ok(saved().sent.length > 0, 'issued and waiting to be scored although the phone never heard it');
  up = true;
  assert.equal((await go(noon + HOUR)).pushed, true);
  assert.match(posts[0].title, /^Ranges to 12:00 UTC tomorrow$/); assert.match(posts[0].message, /Delayed: made at 12:00 UTC/);
  await go(noon + 2 * HOUR); assert.equal(posts.length, 1, 'told once');
  up = false; await go(noon + 24 * HOUR); up = true;
  await go(noon + 28 * HOUR); assert.equal(posts.length, 1, 'too old to be worth sending'); assert.equal(saved().owed, null);
});

test('missing OHLC cannot retroactively qualify Parkinson forecasts', () => {
  const b = sim(900, 0.01);
  const sparse = b.map((x, i) => i < 80 ? { ...x, h: x.c, l: x.c } : x);
  assert.ok(Number.isNaN(methodVariances(sparse).v.parkinson[300]));
  assert.ok(Number.isFinite(methodVariances(sparse).v.parkinson[899]));
});

test('settles the issued basket after supply and membership change, even without fresh forecasts', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'range-basket-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issued = T0, target = issued + HOUR, calls = [];
  const base = { asset: 'MARKET', H: 1, t: issued, price: 99, lo: 95, hi: 105 };
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ sent: [
    { ...base, basket: { OLD: 10, BTC: 2 } }, base
  ] }));
  const fetchJson = async (url) => {
    if (url.includes('premiumIndex')) return [{ symbol: 'BTCUSDT', markPrice: '50' }];
    const sym = new URL(url).searchParams.get('symbol');
    calls.push(sym);
    const price = sym === 'OLDUSDT' ? 8 : 10;
    return [[0, 0, price, price, price, 0, target - 1]];
  };
  const r = await runWatch({ fetchJson, readSupply: async () => ({ BTC: 500 }), post: null,
    now: target + 2 * HOUR, dataDir: dir, log: () => {} });
  assert.ok(calls.includes('OLDUSDT'));
  assert.deepEqual(r.settled.map(x => [x.close, x.held]), [[100, true]]);
  assert.equal(r.unscored.length, 1);
  assert.match(r.unscored[0].reason, /weights/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'))).tally[1], { held: 1, total: 1, unscored: 1 });
  assert.ok(r.results.every(x => x.error));
  assert.equal(r.digest, null);
});

test('a preview leaves the same hour available for actual delivery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'range-preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const end = T0 + 8 * HOUR, b = sim(280, 0.01, 7, end);
  const raw = b.map(x => [x.t-HOUR, x.c, x.h, x.l, x.c, 0, x.t-1]);
  const opts = { dataDir: dir, now: end+300000, readSupply: async () => ({}), log: () => {},
    P: { ...PROTOCOL, horizons: [1], reliable: { ...PROTOCOL.reliable, min_hits: 0, min_recent: 0 } },
    fetchJson: async url => url.includes('BTCUSDT') ? raw : [] };
  const dry = await runWatch({ ...opts, post: null });
  assert.ok(dry.digest);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'))).sent.length, 0);
  let accepted = 0;
  await runWatch({ ...opts, post: async () => { accepted++; } });
  await runWatch({ ...opts, forceDigest: true, post: async () => { accepted++; } });
  assert.equal(accepted, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'))).sent.length, 1);
});
