// Positioning watch: E028 rules (build, dedupe, unwind), message wording, and the fetch-to-ledger-to-push path, without network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { percentile, sideOf, coinState, detect, formatBuild, formatUnwind, formatDigest, breadthOf, runWatch, TRACKED } from './scripts/positioning-watch.mjs';

const HOUR = 3_600_000;
const T = Date.parse('2026-12-03T06:00:00Z');
const LEVELS = [0.01, 0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99];
const Q = [-0.12, -0.07, -0.05, -0.025, 0, 0.022, 0.046, 0.065, 0.18];
const BR = { SHORT: { events: 74, p_squeeze_first: 0.247, p_continuation_first: 0.192, med_against_72h: 0.0358, med_with_72h: 0.0261 } };
const cfg = { quantiles: LEVELS, build_quantile: 0.95, quantile_window_end: '2026-11-14 23:00:00', unwind: { oi_drop: 0.03, against_sd: 0.5, within_hours: 72 },
  coins: { XLMUSDT: { b24_q: Q, b72_q: Q.map((v) => v * 2), base_rates: BR }, FOOUSDT: { b24_q: Q, b72_q: Q.map((v) => v * 2), base_rates: {} } } };

// hourly series ending at `end`: oiAt(t) and pxAt(t) give values at hour marks
function series(end, hours, oiAt, pxAt) {
  const oiRows = [], klines = [];
  for (let t = end - (hours - 1) * HOUR; t <= end; t += HOUR) {
    oiRows.push({ timestamp: t, sumOpenInterest: String(oiAt(t)) });
    const open = t - HOUR, c = pxAt(t);
    klines.push([open, String(c), String(c * 1.001), String(c * 0.999), String(c), '1', open + HOUR - 1, '1']);
  }
  klines.push([end, '1', '1', '1', '1', '0', end + HOUR - 1, '0']);   // the current, unfinished hour must be ignored
  return { oiRows, klines };
}
const wiggle = (t) => 1 + 0.004 * Math.sin(t / HOUR);   // gives the 7-day sd something to measure
const flat = (v) => (t) => v * wiggle(t);
// OI +10% over the last 24h, price -6% over the same 24h
const shortBuild = (end) => series(end, 200, (t) => (t > end - 24 * HOUR ? 100 * (1 + 0.10 * (t - (end - 24 * HOUR)) / (24 * HOUR)) : 100),
  (t) => (t > end - 24 * HOUR ? 0.125 * (1 - 0.06 * (t - (end - 24 * HOUR)) / (24 * HOUR)) : 0.125) * wiggle(t));

test('percentile interpolates and clips', () => {
  assert.equal(percentile(0, Q, LEVELS), 0.5);
  assert.ok(Math.abs(percentile(0.0555, Q, LEVELS) - 0.925) < 1e-9);
  assert.equal(percentile(1, Q, LEVELS), 0.995);
  assert.equal(percentile(-1, Q, LEVELS), 0.005);
  assert.equal(percentile(NaN, Q, LEVELS), null);
});

test('side needs the 95th percentile and a price move', () => {
  assert.equal(sideOf(0.95, -0.01), 'SHORT');
  assert.equal(sideOf(0.97, 0.02), 'LONG');
  assert.equal(sideOf(0.94, -0.05), null);
  assert.equal(sideOf(0.99, 0), null);
});

test('coinState: short build detected at the latest closed hour; stale data refused', () => {
  const { oiRows, klines } = shortBuild(T);
  const s = coinState({ sym: 'XLMUSDT', oiRows, klineRows: klines, prem: { lastFundingRate: '-0.00042', markPrice: '0.1172', indexPrice: '0.1174' }, ls: { longShortRatio: '0.99' }, cfg, now: T + 12 * 60_000 });
  assert.equal(s.T, T);
  assert.ok(Math.abs(s.b24 - Math.log(1.10)) < 1e-9);
  assert.ok(s.r24 < 0 && s.q24 >= 0.95);
  assert.equal(s.side24, 'SHORT');
  assert.ok(s.sd > 0);
  assert.ok(s.premium < 0 && s.funding === -0.00042 && s.glob_ls === 0.99);
  const stale = coinState({ sym: 'XLMUSDT', oiRows, klineRows: klines, cfg, now: T + 3 * HOUR });
  assert.match(stale.error, /stale/);
  assert.equal(coinState({ sym: 'NOPEUSDT', oiRows, klineRows: klines, cfg, now: T }).error, 'no config');
});

test('detect: one build per coin, side and window per 24h; unwind after OI falls 3% off its high with price 0.5 SD against the crowd', () => {
  const now = T + 12 * 60_000;
  const a = shortBuild(T);
  const s0 = coinState({ sym: 'XLMUSDT', oiRows: a.oiRows, klineRows: a.klines, cfg, now });
  const r0 = detect([s0], {}, cfg);
  assert.equal(r0.events.length, 1);
  assert.deepEqual([r0.events[0].side, r0.events[0].window], ['SHORT', 24]);
  assert.equal(r0.mem.active.length, 1);
  // next hour, still building: no new event
  const b = shortBuild(T + HOUR);
  const s1 = coinState({ sym: 'XLMUSDT', oiRows: b.oiRows, klineRows: b.klines, cfg, now: now + HOUR });
  assert.equal(detect([s1], r0.mem, cfg).events.filter((e) => e.window === 24).length, 0);
  // 10 hours later: OI 5% below its post-build high, price +8% from the build: unwind at the first qualifying hour
  const p0 = s0.price, oiHigh = s0.oi, end = T + 10 * HOUR;
  const c = series(end, 200, (t) => (t <= T ? a.oiRows.find((r) => r.timestamp === t)?.sumOpenInterest * 1 || 100 : t < T + 6 * HOUR ? oiHigh : oiHigh * 0.95),
    (t) => (t <= T ? a.klines.find((k) => k[0] + HOUR === t)?.[4] * 1 || 0.125 : t < T + 6 * HOUR ? p0 : p0 * 1.08));
  const s2 = coinState({ sym: 'XLMUSDT', oiRows: c.oiRows, klineRows: c.klines, cfg, now: end + 12 * 60_000 });
  const r2 = detect([s2], r0.mem, cfg);
  assert.equal(r2.unwinds.length, 1);
  assert.equal(r2.unwinds[0].t, T + 6 * HOUR);
  assert.equal(r2.unwinds[0].side, 'SHORT');
  assert.equal(r2.mem.active.length, 0);
  // 25 hours later the build can fire again
  const d = shortBuild(T + 25 * HOUR);
  const s3 = coinState({ sym: 'XLMUSDT', oiRows: d.oiRows, klineRows: d.klines, cfg, now: T + 25 * HOUR + 60_000 });
  assert.equal(detect([s3], r2.mem, cfg).events.filter((e) => e.window === 24).length, 1);
});

test('active builds expire after 72h without an unwind', () => {
  const mem = { active: [{ sym: 'XLMUSDT', side: 'SHORT', t0: T, p0: 0.125, oiHigh: 110, sd0: 0.03, last: T }] };
  const e = series(T + 80 * HOUR, 200, flat(110), flat(0.125));
  const s = coinState({ sym: 'XLMUSDT', oiRows: e.oiRows, klineRows: e.klines, cfg, now: T + 80 * HOUR + 60_000 });
  assert.equal(detect([s], mem, cfg).mem.active.length, 0);
});

test('messages: facts, history, and never a direction call', () => {
  const ev = { sym: 'XLMUSDT', side: 'SHORT', window: 24, t: T, price: 0.1172, b: Math.log(1.075), r: Math.log(0.939), q: 0.955, funding: -0.00042, funding_hours: 8, premium: -0.0008, glob_ls: 0.99, breadth: 9, breadth_coins: ['BTC', 'ETH', 'SOL', 'XLM', 'FIL', 'ETC', 'SUI', 'ZRO', 'WLFI'] };
  const m = formatBuild(ev, cfg);
  assert.equal(m.title, 'XLM: shorts building (24h)');
  assert.match(m.message, /Open interest \+7\.5% in 24h \(top 5% for XLM over 180 days\) while price fell 6\.1%/);
  assert.match(m.message, /Funding -0\.0420%\/8h/);
  assert.match(m.message, /9 coins building shorts this hour: BTC, ETH/);
  assert.match(m.message, /74 past short builds/);
  assert.match(m.message, /Not a direction call\./);
  const u = formatUnwind({ sym: 'XLMUSDT', side: 'SHORT', t: T + 6 * HOUR, t0: T, p0: 0.1172, price: 0.1221, oi_off_high: Math.log(0.966), move: Math.log(0.1221 / 0.1172) });
  assert.equal(u.title, 'XLM: short squeeze under way');
  assert.match(u.message, /Not a direction call\./);
  const noHist = formatBuild({ ...ev, sym: 'FOOUSDT' }, cfg);
  assert.match(noHist.message, /no build history/);
  for (const x of [m, u, noHist]) assert.doesNotMatch(x.title + x.message, /—/);   // no em dashes
});

test('runWatch: fetch to ledger to push; tracked only; one digest a day; no repeat push next hour', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (end) => {
    const x = shortBuild(end);
    return (url) => {
      if (url.includes('/fapi/v1/premiumIndex')) return [{ symbol: 'XLMUSDT', lastFundingRate: '-0.00042', markPrice: '0.117', indexPrice: '0.1171' }, { symbol: 'FOOUSDT', lastFundingRate: '0.0001', markPrice: '1', indexPrice: '1' }];
      if (url.includes('/fapi/v1/fundingInfo')) return [];
      if (url.includes('openInterestHist')) return x.oiRows.slice(-80);
      if (url.includes('/fapi/v1/klines')) return x.klines;
      if (url.includes('globalLongShortAccountRatio')) return [{ longShortRatio: '0.99' }];
      throw new Error(`unexpected ${url}`);
    };
  };
  const posts = [];
  const post = async (n) => { posts.push(n); };
  const r1 = await runWatch({ fetchJson: async (u) => make(T)(u), post, dataDir: dir, now: T + 14 * 60_000, cfg, log: () => {} });
  assert.equal(r1.events.filter((e) => e.window === 24).length, 2);   // both coins build
  assert.equal(r1.pushed.length, 1);                                  // only the tracked coin pushes
  assert.ok(TRACKED.includes(r1.pushed[0].sym));
  assert.equal(posts.length, 2);                                      // the build push and the first digest of the day
  assert.match(posts[0].title, /XLM: shorts building/);
  assert.match(posts[1].title, /Positioning digest: 2 short builds/);
  const r2 = await runWatch({ fetchJson: async (u) => make(T + HOUR)(u), post, dataDir: dir, now: T + HOUR + 14 * 60_000, cfg, log: () => {} });
  assert.equal(r2.pushed.length, 0);
  assert.equal(posts.length, 2);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['events-2026-12.ndjson', 'state.json', 'states-2026-12.ndjson']);
  const ev = readFileSync(join(dir, 'events-2026-12.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(ev.some((e) => e.sym === 'XLMUSDT' && e.pushed === true) && ev.some((e) => e.sym === 'FOOUSDT' && e.pushed === false));
  assert.equal(readFileSync(join(dir, 'states-2026-12.ndjson'), 'utf8').trim().split('\n').length, 2);
  // shadow mode: nothing posted
  const dir2 = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const before = posts.length;
  await runWatch({ fetchJson: async (u) => make(T)(u), post: null, dataDir: dir2, now: T + 14 * 60_000, cfg, pushMode: 'off', log: () => {} });
  assert.equal(posts.length, before);
});

test('digest lists builds by side and the tracked coins', () => {
  const s = [{ sym: 'XLMUSDT', b24: 0.07, r24: -0.06, b72: 0.06, r72: -0.05, side24: 'SHORT', side72: null }, { sym: 'BTCUSDT', b24: 0.01, r24: -0.06, b72: 0.11, r72: -0.06, side24: null, side72: 'SHORT' }];
  const d = formatDigest(s, breadthOf(s), cfg);
  assert.match(d.title, /1 short build, 0 long/);
  assert.match(d.message, /Shorts building \(24h\): XLM OI \+7\.3% \/ px -5\.8%/);
  assert.match(d.message, /Shorts building \(72h only\): BTC/);
  assert.match(d.message, /Longs building \(24h\): none/);
});
