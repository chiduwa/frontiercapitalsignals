// Positioning watch: E028 rules (build, dedupe, unwind), message wording, and the fetch-to-ledger-to-push path, without network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { percentile, sideOf, coinState, detect, formatBuild, formatUnwind, formatDigest, formatAccounts, accountRank, rankText, breadthOf, runWatch, TRACKED, retireOpposite, seedAccountsLog, scoreAccountsLog, accountsRecord, accountsRecordLine } from './scripts/positioning-watch.mjs';

const HOUR = 3_600_000;
const T = Date.parse('2026-12-03T06:00:00Z');
const LEVELS = [0.01, 0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99];
const Q = [-0.12, -0.07, -0.05, -0.025, 0, 0.022, 0.046, 0.065, 0.18];
const BR = { SHORT: { events: 74, p_squeeze_first: 0.247, p_continuation_first: 0.192, med_against_72h: 0.0358, med_with_72h: 0.0261 } };
// account ratio: BTC's real history (E023 panel, 2021-12-01 to 2026-11-14), log ratio quantiles
const LS_LEVELS = [0.001, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.98, 0.99, 0.995, 0.999];
const BTC_LS = { ls_from: '2021-12-01', ls_max: 5.761, ls_max_t: '2021-12-03 21:00', ls_min: 0.416, ls_min_t: '2025-05-22 06:00',
  ls_q: [-0.78437, -0.69401, -0.58825, -0.51298, -0.38047, -0.24849, 0.01809, 0.36319, 0.66705, 0.86172, 0.9721, 1.09944, 1.15565, 1.20631, 1.47589] };
const cfg = { quantiles: LEVELS, build_quantile: 0.95, quantile_window_end: '2026-11-14 23:00:00', unwind: { oi_drop: 0.03, against_sd: 0.5, within_hours: 72 }, ls_levels: LS_LEVELS,
  coins: { XLMUSDT: { b24_q: Q, b72_q: Q.map((v) => v * 2), base_rates: BR, ...BTC_LS, ls_from: '2021-12-01' }, FOOUSDT: { b24_q: Q, b72_q: Q.map((v) => v * 2), base_rates: {} },
    BTCUSDT: { b24_q: Q, b72_q: Q.map((v) => v * 2), base_rates: {}, ...BTC_LS } } };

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
  const s = coinState({ sym: 'XLMUSDT', oiRows, klineRows: klines, prem: { lastFundingRate: '-0.00042', markPrice: '0.1172', indexPrice: '0.1174' }, ls: { longShortRatio: '0.99', timestamp: T }, cfg, now: T + 12 * 60_000 });
  assert.equal(s.T, T);
  assert.ok(Math.abs(s.b24 - Math.log(1.10)) < 1e-9);
  assert.ok(s.r24 < 0 && s.q24 >= 0.95);
  assert.equal(s.side24, 'SHORT');
  assert.ok(s.sd > 0);
  assert.ok(s.premium < 0 && s.funding === -0.00042 && s.glob_ls === 0.99);
  assert.ok(s.ls_q > 0.1 && s.ls_q < 0.25);   // 0.99 sits between BTC's 10th and 25th percentiles
  const old = coinState({ sym: 'XLMUSDT', oiRows, klineRows: klines, ls: { longShortRatio: '0.99', timestamp: T - 4 * HOUR }, cfg, now: T + 12 * 60_000 });
  assert.equal(old.glob_ls, null);   // a ratio reading over 3h old is not used
  assert.equal(old.ls_q, null);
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

test('a newer opposite-side build retires the older one, so one coin never squeezes and flushes at once', () => {
  const short0 = { sym: 'HYPEUSDT', side: 'SHORT', t0: T, p0: 30, oiHigh: 110, sd0: 0.03, last: T };
  const long1 = { sym: 'HYPEUSDT', side: 'LONG', t0: T + 30 * HOUR, p0: 31, oiHigh: 120, sd0: 0.03, last: T + 30 * HOUR };
  const other = { sym: 'XLMUSDT', side: 'SHORT', t0: T, p0: 0.12, oiHigh: 100, sd0: 0.03, last: T };
  const kept = retireOpposite([short0, long1, other]);
  assert.deepEqual(kept.map((a) => `${a.sym}|${a.side}`), ['HYPEUSDT|LONG', 'XLMUSDT|SHORT']);
  // Order does not matter, and two same-side builds are both kept (each has its own window).
  assert.equal(retireOpposite([long1, short0]).length, 1);
  const short2 = { ...short0, t0: T + 40 * HOUR, last: T + 40 * HOUR };
  assert.deepEqual(retireOpposite([short0, short2]).map((a) => a.t0), [T, T + 40 * HOUR]);
  // Through detect(): a saved memory holding both sides (the 2026-12-05 HYPE state)
  // comes out of the next run with only the newer side under watch.
  // Price 30.5 sits above the short build's 30 and below the long build's 31 by
  // more than half an sd, and open interest then drops 9%: each build alone
  // unwinds on that hour, which is what happened to HYPE.
  const e = series(T + 36 * HOUR, 200, (t) => (t >= T + 36 * HOUR ? 100 : 110), () => 30.5);
  const s = coinState({ sym: 'XLMUSDT', oiRows: e.oiRows, klineRows: e.klines, cfg, now: T + 36 * HOUR + 60_000 });
  assert.ok(!s.error, s.error);
  const xs = { ...short0, sym: 'XLMUSDT' }, xl = { ...long1, sym: 'XLMUSDT' };
  assert.deepEqual(detect([s], { active: [xs] }, cfg).unwinds.map((u) => u.side), ['SHORT']);
  assert.deepEqual(detect([s], { active: [xl] }, cfg).unwinds.map((u) => u.side), ['LONG']);
  const r = detect([s], { active: [xs, xl] }, cfg);
  assert.deepEqual(r.unwinds.map((u) => u.side), ['LONG']);
  assert.ok(r.mem.active.every((a) => a.side === 'LONG'));
});

test('messages: facts, history, and never a direction call', () => {
  const ev = { sym: 'XLMUSDT', side: 'SHORT', window: 24, t: T, price: 0.1172, b: Math.log(1.075), r: Math.log(0.939), q: 0.955, funding: -0.00042, funding_hours: 8, premium: -0.0008, glob_ls: 0.99, breadth: 9, breadth_coins: ['BTC', 'ETH', 'SOL', 'XLM', 'FIL', 'ETC', 'SUI', 'ZRO', 'WLFI'] };
  const m = formatBuild(ev, cfg);
  assert.equal(m.title, 'XLM: open interest +7.5% as price fell 6.1% (24h)');
  assert.match(m.message, /Usually read as shorts adding; the data cannot show who opened the positions\./);
  assert.match(m.message, /Open interest \+7\.5% in 24h \(top 5% for XLM over 180 days\) while price fell 6\.1%/);
  assert.match(m.message, /Funding -0\.0420%\/8h/);
  assert.match(m.message, /9 coins with the same pattern this hour: BTC, ETH/);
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
      if (url.includes('globalLongShortAccountRatio')) return [{ longShortRatio: '0.99', timestamp: end }];
      throw new Error(`unexpected ${url}`);
    };
  };
  const posts = [];
  const post = async (n) => { posts.push(n); };
  const cfg2 = { ...cfg, coins: { XLMUSDT: cfg.coins.XLMUSDT, FOOUSDT: cfg.coins.FOOUSDT } };   // explicit two-coin universe (Codex E028 review)
  const r1 = await runWatch({ fetchJson: async (u) => make(T)(u), post, dataDir: dir, now: T + 14 * 60_000, cfg: cfg2, log: () => {}, story: false });
  assert.equal(r1.events.filter((e) => e.window === 24).length, 2);   // both coins build
  assert.equal(r1.pushed.length, 1);                                  // only the tracked coin pushes
  assert.ok(TRACKED.includes(r1.pushed[0].sym));
  assert.equal(posts.length, 2);                                      // the build push and the first digest of the day
  assert.match(posts[0].title, /XLM: open interest \+[\d.]+% as price fell/);
  assert.match(posts[1].title, /Positioning digest: 2 short builds/);
  const r2 = await runWatch({ fetchJson: async (u) => make(T + HOUR)(u), post, dataDir: dir, now: T + HOUR + 14 * 60_000, cfg: cfg2, log: () => {}, story: false });
  {   // both muted (push-policy.js): the same builds are found and logged, the phone stays quiet
    const quietDir = mkdtempSync(join(tmpdir(), 'fcs-pos-quiet-')); t.after(() => rmSync(quietDir, { recursive: true, force: true })); const heard = [];
    const q = await runWatch({ fetchJson: async (u) => make(T)(u), post: async (m) => { heard.push(m); }, dataDir: quietDir, now: T + 14 * 60_000, cfg: cfg2, log: () => {}, story: false, builds: false, dailyDigest: false });
    assert.deepEqual(heard, []); assert.equal(q.events.length, r1.events.length); assert.ok(q.events.length > 0);
  }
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
  await runWatch({ fetchJson: async (u) => make(T)(u), post: null, dataDir: dir2, now: T + 14 * 60_000, cfg: cfg2, pushMode: 'off', log: () => {}, story: false });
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

test('account ratio: rank within history and its wording', () => {
  assert.ok(accountRank(3.995, cfg.coins.BTCUSDT, cfg) > 0.997 && accountRank(3.995, cfg.coins.BTCUSDT, cfg) < 0.999);
  assert.ok(Math.abs(accountRank(Math.exp(0.36319), cfg.coins.BTCUSDT, cfg) - 0.5) < 1e-9);
  assert.equal(accountRank(9, cfg.coins.BTCUSDT, cfg), 0.9995);
  assert.equal(accountRank(0.1, cfg.coins.BTCUSDT, cfg), 0.0005);
  assert.equal(accountRank(2, cfg.coins.FOOUSDT, cfg), null);
  assert.equal(accountRank(-1, cfg.coins.BTCUSDT, cfg), null);
  assert.equal(rankText(0.9977), 'top 0.2%');
  assert.equal(rankText(0.9995), 'top 0.1%');
  assert.equal(rankText(0.96), 'top 4%');
  assert.equal(rankText(0.035), 'bottom 4%');
  assert.equal(rankText(0.61), '61st percentile');
  assert.equal(rankText(0.12), '12th percentile');
  assert.equal(rankText(0.73), '73rd percentile');
  assert.equal(rankText(null), 'no history');
});

test('account ratio: BTC pushes once on entering its top 1%, re-arms only below the 98th percentile, 24h dedupe', () => {
  const st = (t, q, ratio = 4) => [{ sym: 'BTCUSDT', T: t, ls_q: q, glob_ls: ratio, top_pos_ls: 2.06, price: 92000, r24: -0.01, hourly: [] },
    { sym: 'XLMUSDT', T: t, ls_q: 0.001, glob_ls: 0.4, hourly: [] }];   // XLM is not an account-ratio push coin
  const r0 = detect(st(T, 0.9977), {}, cfg);
  assert.equal(r0.accounts.length, 1);
  assert.deepEqual([r0.accounts[0].sym, r0.accounts[0].zone], ['BTCUSDT', 'HIGH']);
  const r1 = detect(st(T + HOUR, 0.999), r0.mem, cfg);
  assert.equal(r1.accounts.length, 0);                       // still extreme: no repeat
  const r2 = detect(st(T + 2 * HOUR, 0.985), r1.mem, cfg);   // inside the 98-99% band: stays armed off
  const r3 = detect(st(T + 3 * HOUR, 0.992), r2.mem, cfg);
  assert.equal(r3.accounts.length, 0);
  const r4 = detect(st(T + 4 * HOUR, 0.97), r3.mem, cfg);    // left the band: re-armed
  const r5 = detect(st(T + 5 * HOUR, 0.995), r4.mem, cfg);
  assert.equal(r5.accounts.length, 0);                       // re-entry within 24h of the push: silent
  const r6 = detect(st(T + 26 * HOUR, 0.97), r5.mem, cfg);
  const r7 = detect(st(T + 27 * HOUR, 0.995), r6.mem, cfg);
  assert.equal(r7.accounts.length, 1);                       // re-entry a day later: pushes again
  const r8 = detect(st(T + 28 * HOUR, 0.004, 0.5), r7.mem, cfg);
  assert.equal(r8.accounts.length, 1);
  assert.equal(r8.accounts[0].zone, 'LOW');
});

test('account ratio message: facts only, no direction words', () => {
  const m = formatAccounts({ sym: 'BTCUSDT', zone: 'HIGH', t: T, ratio: 3.995, q: 0.9977, top_pos_ls: 2.0638, price: 92010, r24: Math.log(0.988) }, cfg);
  assert.equal(m.title, 'BTC: accounts unusually long (4.00 long per short)');
  assert.match(m.message, /3\.99|4\.00/);
  assert.match(m.message, /top 0\.2% of hours since Dec 2021 \(typical 1\.44, record 5\.76 on 2021-12-03\)/);
  assert.match(m.message, /top 20% of accounts by margin: 2\.06 long per short/);
  assert.match(m.message, /counts accounts, not money/);
  assert.match(m.message, /Not a direction call\.$/);
  const beyond = formatAccounts({ sym: 'BTCUSDT', zone: 'HIGH', t: T, ratio: 6.1, q: 0.9995, top_pos_ls: null, price: 92010, r24: 0 }, cfg);
  assert.match(beyond.message, /beyond the record of 5\.76 on 2021-12-03/);
  const low = formatAccounts({ sym: 'BTCUSDT', zone: 'LOW', t: T, ratio: 0.5, q: 0.004, top_pos_ls: 0.9, price: 92010, r24: 0 }, cfg);
  assert.match(low.title, /unusually short/);
  assert.match(low.message, /bottom 0\.4% of hours/);
  for (const x of [m, beyond, low]) assert.doesNotMatch(x.title + x.message, /bearish|bullish|squeeze|expect|will |—/i);
  const b = formatBuild({ sym: 'BTCUSDT', side: 'LONG', window: 24, t: T, price: 92000, b: 0.08, r: 0.03, q: 0.97, funding: 0.0001, funding_hours: 8, premium: 0.0002, glob_ls: 3.995, ls_q: 0.9977, breadth: 1, breadth_coins: ['BTC'] }, cfg);
  assert.match(b.message, /accounts 4\.00 long per short \(top 0\.2% since Dec 2021\)/);
});

test('runWatch: an extreme BTC account ratio pushes once and triggers the digest with no builds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (end, ratio) => {
    const x = series(end, 200, flat(100), flat(92000));
    return (url) => {
      if (url.includes('/fapi/v1/premiumIndex')) return [{ symbol: 'BTCUSDT', lastFundingRate: '0.0001', markPrice: '92000', indexPrice: '92000' }];
      if (url.includes('/fapi/v1/fundingInfo')) return [];
      if (url.includes('openInterestHist')) return x.oiRows.slice(-80);
      if (url.includes('/fapi/v1/klines')) return x.klines;
      if (url.includes('globalLongShortAccountRatio')) return [{ longShortRatio: String(ratio), timestamp: end }];
      if (url.includes('topLongShortPositionRatio')) return [{ longShortRatio: '2.06', timestamp: end }];
      throw new Error(`unexpected ${url}`);
    };
  };
  const btcOnly = { ...cfg, coins: { BTCUSDT: cfg.coins.BTCUSDT } };
  const posts = [], post = async (n) => { posts.push(n); };
  const r1 = await runWatch({ fetchJson: async (u) => make(T, 3.995)(u), post, dataDir: dir, now: T + 14 * 60_000, cfg: btcOnly, log: () => {}, story: false });
  assert.equal(r1.events.length, 0);
  assert.equal(r1.accounts.length, 1);
  assert.equal(posts.length, 2);
  assert.match(posts[0].title, /BTC: accounts unusually long/);
  assert.match(posts[1].title, /accounts extreme: BTC/);
  assert.match(posts[1].message, /Accounts long per short, rank in each coin's history: BTC 4\.00 \(top 0\.2%\)/);
  await runWatch({ fetchJson: async (u) => make(T + HOUR, 4.01)(u), post, dataDir: dir, now: T + HOUR + 14 * 60_000, cfg: btcOnly, log: () => {}, story: false });
  assert.equal(posts.length, 2);
  const ev = readFileSync(join(dir, 'events-2026-12.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(ev.map((e) => [e.kind, e.sym, e.zone, e.pushed]), [['accounts', 'BTCUSDT', 'HIGH', true]]);
  const st = readFileSync(join(dir, 'states-2026-12.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(st[0].coins[0].lsq > 0.997 && st[0].coins[0].top_ls === 2.06);
});

test('runWatch: a failed account feed keeps the build; a failed push is retried next run, then dropped after 6h', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (end) => {
    const x = shortBuild(end);
    return (url) => {
      if (url.includes('/fapi/v1/premiumIndex')) return [{ symbol: 'XLMUSDT', lastFundingRate: '-0.00042', markPrice: '0.117', indexPrice: '0.1171' }];
      if (url.includes('/fapi/v1/fundingInfo')) return [];
      if (url.includes('openInterestHist')) return x.oiRows.slice(-80);
      if (url.includes('/fapi/v1/klines')) return x.klines;
      throw new Error('HTTP 429');   // account feeds refused
    };
  };
  const xlm = { ...cfg, coins: { XLMUSDT: cfg.coins.XLMUSDT } };
  const posts = []; let down = true;
  const post = async (n) => { if (down) throw new Error('ntfy 503'); posts.push(n); };
  const r1 = await runWatch({ fetchJson: async (u) => make(T)(u), post, dataDir: dir, now: T + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  assert.equal(r1.events.filter((e) => e.window === 24).length, 1);   // build kept although the account feed failed
  assert.equal(r1.pushed.length, 0);
  const st = readFileSync(join(dir, 'states-2026-12.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(st[0].coins[0].missing, ['account_ratio']);
  assert.ok(!('error' in st[0].coins[0]));
  down = false;   // next hour: delivery works; the undelivered build note and digest go out, marked delayed
  await runWatch({ fetchJson: async (u) => make(T + HOUR)(u), post, dataDir: dir, now: T + HOUR + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  assert.equal(posts.length, 2);
  assert.match(posts[0].title, /XLM: open interest/);
  assert.match(posts[0].message, /Delayed: first attempt \d\d:\d\d UTC failed/);
  assert.match(posts[1].title, /Positioning digest/);
  await runWatch({ fetchJson: async (u) => make(T + 2 * HOUR)(u), post, dataDir: dir, now: T + 2 * HOUR + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  assert.equal(posts.length, 2);   // delivered once, not again
  // a build note saved before builds were switched off is dropped, not delivered hours later
  const dir3 = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir3, { recursive: true, force: true }));
  down = true;
  await runWatch({ fetchJson: async (u) => make(T)(u), post, dataDir: dir3, now: T + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  down = false;
  await runWatch({ fetchJson: async (u) => make(T + HOUR)(u), post, dataDir: dir3, now: T + HOUR + 14 * 60_000, cfg: xlm, log: () => {}, story: false, builds: false, dailyDigest: false });
  assert.equal(posts.length, 2);
  // a note that never gets through is dropped after 6h
  const dir2 = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  down = true;
  await runWatch({ fetchJson: async (u) => make(T)(u), post, dataDir: dir2, now: T + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  down = false;
  await runWatch({ fetchJson: async (u) => make(T + 7 * HOUR)(u), post, dataDir: dir2, now: T + 7 * HOUR + 14 * 60_000, cfg: xlm, log: () => {}, story: false });
  assert.equal(posts.length, 2);
});

test('breadth counts only coins at the newest hour; a coin a bar behind is marked stale', () => {
  const st = [{ sym: 'AUSDT', T, side24: 'SHORT' }, { sym: 'BUSDT', T, side24: 'SHORT' }, { sym: 'CUSDT', T: T - HOUR, side24: 'SHORT' }, { sym: 'DUSDT', error: 'x' }];
  const b = breadthOf(st);
  assert.deepEqual(b[24].SHORT, ['AUSDT', 'BUSDT']);
  assert.equal(st[2].stale, true);
});

test('accounts record (L46 d): seeded from the ledger, scored 24 h later, quoted with n, still no direction call', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-positioning-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const t1 = Date.parse('2026-12-03T06:00:00Z'), t2 = Date.parse('2026-12-16T18:00:00Z');
  writeFileSync(join(dir, 'events-2026-12.ndjson'), [
    { kind: 'accounts', sym: 'BTCUSDT', zone: 'HIGH', t: t1, price: 56796, pushed: true },
    { kind: 'build', sym: 'XLMUSDT', t: t1, price: 0.2, pushed: true },
    { kind: 'accounts', sym: 'ETHUSDT', zone: 'HIGH', t: t1, price: 2000, pushed: false },
    { kind: 'accounts', sym: 'BTCUSDT', zone: 'HIGH', t: t2, price: 42681, pushed: true }
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const log = seedAccountsLog(dir, Date.parse('2026-12-19T12:00:00Z'));
  assert.deepEqual(log.map((e) => [e.sym, e.t]), [['BTCUSDT', t1], ['BTCUSDT', t2]]);
  const urls = [];
  const fetchJson = async (u) => { urls.push(u); const st = Number(/startTime=(\d+)/.exec(u)[1]); return [[st, st === t1 + 24 * HOUR ? '51288' : '45455', '0', '0', '0']]; };
  await scoreAccountsLog(log, fetchJson, t2 + 24 * HOUR);   // the second is not 25 h old yet
  assert.equal(urls.length, 1);
  await scoreAccountsLog(log, fetchJson, t2 + 26 * HOUR);
  assert.equal(urls.length, 2);
  await scoreAccountsLog(log, fetchJson, t2 + 27 * HOUR);   // scored rows are never fetched again
  assert.equal(urls.length, 2);
  const r = accountsRecord(log);
  assert.deepEqual([r.n, r.against, r.since], [2, 1, '2026-12-03']);
  const line = accountsRecordLine(r);
  assert.equal(line, 'Since 2026-12-03, price was against the crowd 24 h after the hourly snapshot in 1 of 2 (BTC 12-03 long -9.7%, BTC 12-16 long +6.5%), too few to judge.');
  const m = formatAccounts({ sym: 'BTCUSDT', zone: 'HIGH', t: T, ratio: 3.995, q: 0.9977, top_pos_ls: 2.0638, price: 92010, r24: 0 }, cfg, r);
  assert.ok(m.message.includes(line));
  assert.match(m.message, /Not a direction call\.$/);
  assert.doesNotMatch(m.title + m.message, /bearish|bullish|squeeze|expect|will |—/i);
  assert.equal(accountsRecordLine(accountsRecord([])), 'No scored alerts yet. Measurement starts at the hourly snapshot.');
});
