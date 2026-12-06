// Stand-out watch, wide (L37): universe, push selection, wording, and the job's flag/push/score cycle on a
// simulated market.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cryptoPerps, namedPerps, pickUniverse, meanDailyVolume, selectPushes, standoutAlert, runWatch, SW } from './scripts/standout-watch.mjs';

const HOUR = 3_600_000, DAY = 86_400_000;
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function normal(r) { const u = Math.max(r(), 1e-12), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

const perp = (base, extra = {}) => ({ symbol: `${base}USDT`, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', underlyingType: 'COIN', ...extra });

test('crypto perps only: stocks, indexes, stablecoins, quarterlies, halted and non-USDT contracts out', () => {
  const info = { symbols: [
    perp('BTC'), perp('STRK'), perp('1000PEPE'),
    perp('CRWV', { underlyingType: 'EQUITY' }), perp('BTCDOM', { underlyingType: 'INDEX' }), perp('USDC'),
    perp('ETH', { contractType: 'CURRENT_QUARTER', symbol: 'ETHUSDT_261225' }), perp('OLD', { status: 'SETTLING' }),
    { ...perp('SOL'), quoteAsset: 'USDC', symbol: 'SOLUSDC' }, perp('XAU', { underlyingType: 'COMMODITY' })
  ] };
  assert.deepEqual(cryptoPerps(info), ['BTC', 'STRK', '1000PEPE']);
  assert.deepEqual(cryptoPerps(null), []);
});

test('named coins keep their place whatever their volume; PEPE maps to 1000PEPE', () => {
  const perps = ['BTC', 'ALGO', '1000PEPE', 'STRK', 'THIN', 'MID'];
  assert.deepEqual(namedPerps(perps), ['BTC', 'ALGO', '1000PEPE']);
  const u = pickUniverse(perps, { BTC: 9e9, ALGO: 1e6, '1000PEPE': 0, STRK: 3e7, THIN: 4.9e6, MID: 5e6 });
  assert.deepEqual(u, ['1000PEPE', 'ALGO', 'BTC', 'MID', 'STRK']);
});

test('30-day mean daily volume uses closed days only and needs 20 of them', () => {
  const now = Date.parse('2026-12-06T00:03:00Z');
  const k = Array.from({ length: 31 }, (_, i) => { const o = now - (30 - i) * DAY - 3 * 60_000; return [o, 0, 0, 0, 0, 0, o + DAY - 1, String(i === 30 ? 1e12 : 6e6)]; });
  assert.equal(meanDailyVolume(k, now), 6e6);   // the open day (1e12) is not counted
  assert.equal(meanDailyVolume(k.slice(-15), now), 0);
});

test('phone selection: pull-aheads outside the named 40, 5+ swings, strongest first, daily cap', () => {
  const named = new Set(['ALGO']);
  const f = (symbol, side, excessZ) => ({ symbol, side, excessZ });
  const flags = [f('A', 1, 5.5), f('B', 1, 9), f('ALGO', 1, 12), f('C', -1, -11), f('D', 1, 4.9), f('E', 1, 6), f('G', 1, 7)];
  assert.deepEqual(selectPushes(flags, { named }).map((x) => x.symbol), ['B', 'G', 'E']);
  assert.deepEqual(selectPushes(flags, { named, sentToday: 2 }).map((x) => x.symbol), ['B']);
  assert.deepEqual(selectPushes(flags, { named, sentToday: 3 }), []);
});

test('wording: size not direction, strength-band odds, the live record, ASCII title, no em dash', () => {
  const f = { symbol: 'STRK', side: 1, at: '2026-12-03T08:00:00.000Z', excessPct: 26.6, excessZ: 10.6, volumeRatio: 6.9, relVolume: 6.6, marketPct: -1.2 };
  const a = standoutAlert(f, null);
  assert.equal(a.title, 'STRK pulling away from the market: +26.6% in 8h');
  assert.match(a.message, /in the 8 hours to 09:00 UTC, 10\.6 times its usual 8-hour swing/);
  assert.match(a.message, /flags 8 or more swings strong\): about 4 in 10 made another big move/);
  assert.match(a.message, /About 1 in 3 outpaced the market over the following day; the typical one gave back 3\.2%/);
  assert.match(a.message, /across all flags, 14% moved big, against 8-11% for coins with a similar volume burst but a smaller move/);
  assert.match(a.message, /relative to the market at the 24-hour close \(at least 5%, higher for volatile coins, either direction\)/);
  assert.match(a.message, /no flags scored yet/);
  assert.match(a.message, /Size, not direction/);
  const b = standoutAlert({ ...f, excessZ: 5.6 }, { ahead: { n: 10, big: 4, kept: 5, baseSum: 0.5 } });
  assert.match(b.message, /flags 5 to 8 swings strong\): about 1 in 4 made another big move/);
  assert.match(b.message, /About 4 in 10 outpaced the market/);
  assert.match(b.message, /4 of 10 had a big move at the 24-hour close \(all coins, same hours: 5%\); 5 of 10 outpaced the market over those 24 hours/);
  for (const m of [a, b]) assert.ok(!/—/.test(m.title + m.message));
});

// ---- the job on a simulated market --------------------------------------------------------------------------

const END = Date.parse('2026-12-03T09:00:00Z');        // the hour that opens as the spike's 8 hours close
const COINS = ['BTC', 'ETH', 'ALGO', 'STRK', 'DUMP', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'THIN'];
function market() {
  const r = rng(7), start = END - 2100 * HOUR, hours = 2100 + 40;
  const m = Array.from({ length: hours }, () => 0.004 * normal(r));
  const data = {};
  for (const [k, s] of COINS.entries()) {
    let c = 10 + k; const rows = [];
    for (let i = 0; i < hours; i++) {
      const t = start + i * HOUR, spike = t >= END - 8 * HOUR && t < END;
      let e = 0.006 * normal(r), qv = (s === 'THIN' ? 4e4 : 1e6) * Math.exp(0.2 * normal(r));
      if (spike && (s === 'STRK' || s === 'ALGO')) { e += 0.03; qv *= 8; }
      if (spike && s === 'DUMP') { e -= 0.03; qv *= 8; }
      c *= Math.exp(m[i] + e);
      rows.push([t, c, qv]);
    }
    data[s] = rows;
  }
  return data;
}
function fetcher(data, nowMs, seen = []) {
  const info = { symbols: [...COINS.map((s) => perp(s)), perp('CRWV', { underlyingType: 'EQUITY' })] };
  return async (url) => {
    seen.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith('/exchangeInfo')) return info;
    const sym = u.searchParams.get('symbol').replace(/USDT$/, ''), limit = Number(u.searchParams.get('limit')), endTime = u.searchParams.get('endTime');
    if (u.searchParams.get('interval') === '1d') {
      const d0 = Math.floor(nowMs / DAY) * DAY;
      return Array.from({ length: 31 }, (_, i) => { const o = d0 - (30 - i) * DAY; return [o, '0', '0', '0', '1', '0', o + DAY - 1, String(sym === 'THIN' ? 1e6 : 24e6)]; });
    }
    let rows = data[sym].filter((b) => b[0] <= nowMs && (endTime == null || b[0] <= Number(endTime)));
    rows = rows.slice(-limit);
    return rows.map((b) => [b[0], '0', '0', '0', String(b[1]), '0', b[0] + HOUR - 1, String(b[2])]);
  };
}

// Runs the job once an hour (at :03) from `from` to `to` inclusive, as the timer does.
async function hourly(data, dir, from, to, post, extra = {}) {
  const out = [];
  for (let h = from; h <= to; h += HOUR) {
    const now = h + 3 * 60_000, urls = [];
    out.push({ now, urls, r: await runWatch({ fetchJson: fetcher(data, now, urls), post, dataDir: dir, now, log: () => {}, gapMs: 0, fillGapMs: 0, ...extra }) });
  }
  return out;
}

test('the job flags the stand-outs as they form, pushes only the unnamed pull-ahead, once, and scores it a day later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'standout-')), data = market(), sent = [];
  const post = async (n) => { sent.push(n); };
  try {
    const runs = await hourly(data, dir, END - 8 * HOUR, END + HOUR, post);
    const r0 = runs[0].r;
    assert.ok(!r0.universe.includes('THIN'));                 // under $5M a day and not named
    assert.ok(r0.universe.includes('ALGO') && !r0.universe.includes('CRWV'));
    assert.equal(r0.evaluated, r0.universe.length);
    // first fill pages back two 1000-bar pages per coin; later runs ask for a few bars only
    assert.ok(runs[0].urls.some((u) => /interval=1h&limit=1000&endTime=/.test(u)));
    const later = runs.slice(1).flatMap((x) => x.urls).filter((u) => /interval=1h/.test(u));
    assert.ok(later.length && later.every((u) => Number(new URL(u).searchParams.get('limit')) <= 100));
    const fresh = runs.flatMap((x) => x.r.fresh), bySym = Object.fromEntries(fresh.map((f) => [f.symbol, f]));
    assert.equal(fresh.filter((f) => f.symbol === 'STRK').length, 1);   // once, at the first hour the rule holds
    assert.equal(bySym.STRK.side, 1);
    assert.equal(bySym.ALGO?.side, 1);
    assert.equal(bySym.DUMP?.side, -1);
    assert.ok(Date.parse(bySym.STRK.at) < END - HOUR);       // before the 8-hour run had finished
    const pushed = runs.flatMap((x) => x.r.pushed);
    const strkPushed = bySym.STRK.excessZ >= SW.pushZ;
    assert.deepEqual(pushed, strkPushed ? [`STRK|${bySym.STRK.at}`] : []);   // ALGO is the live scan's; DUMP is a fall-behind
    assert.equal(sent.length, pushed.length);
    if (sent.length) {
      assert.match(sent[0].title, /^STRK pulling away from the market: \+\d+\.\d% in 8h$/);
      assert.equal(sent[0].tags, 'eyes');
    }
    const flags = readFileSync(join(dir, 'flags-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(flags.map((x) => x.symbol).sort(), fresh.map((f) => f.symbol).sort());
    assert.equal(flags.find((x) => x.symbol === 'STRK').pushed, strkPushed);
    assert.equal(flags.find((x) => x.symbol === 'ALGO').named, true);

    // 26 hours after the flags: each is scored into the record and leaves the open list
    const t = Math.max(...fresh.map((f) => Date.parse(f.at)));
    const [{ r: r3 }] = await hourly(data, dir, t + 26 * HOUR, t + 26 * HOUR, post);
    const scored = Object.fromEntries(r3.scoredNow.map((x) => [x.symbol, x]));
    assert.ok(scored.STRK && scored.ALGO && scored.DUMP);
    assert.equal(r3.record.ahead.n, r3.scoredNow.filter((x) => x.side > 0).length);
    assert.equal(r3.record.behind.n, r3.scoredNow.filter((x) => x.side < 0).length);
    assert.ok(readdirSync(dir).includes('scored-2026-12.ndjson'));
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(state.open.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a strong unnamed pull-ahead is pushed; the daily cap holds it back once three went out', async () => {
  const data = market();
  const strong = { ...SW, pushZ: 2 };                        // the simulated spike is gradual: test the gate at the rule's floor
  for (const [already, expect] of [[0, 1], [SW.pushPerDay, 0]]) {
    const dir = mkdtempSync(join(tmpdir(), 'standout-cap-')), sent = [];
    try {
      writeFileSync(join(dir, 'state.json'), JSON.stringify({ pushDay: '2026-12-03', pushedToday: already }));
      const runs = await hourly(data, dir, END - 8 * HOUR, END, async (n) => { sent.push(n); }, { P: strong });
      assert.ok(runs.some((x) => x.r.fresh.some((f) => f.symbol === 'STRK')));
      assert.equal(sent.length, expect);
      if (expect) assert.match(sent[0].title, /^STRK /);
      const flags = readFileSync(join(dir, 'flags-2026-12.ndjson'), 'utf8');
      assert.match(flags, new RegExp(`"symbol":"STRK"[^\\n]*"pushed":${expect ? 'true' : 'false'}`));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a rejected notification is retried once, charged once and scored against its original peers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standout-retry-')), data = market();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;
  const post = async () => { if (++attempts === 1) throw Error('HTTP 503'); };
  const extra = { P: { ...SW, pushZ: 2 } };
  const runs = await hourly(data, dir, END - 8 * HOUR, END + HOUR, post, extra);
  assert.equal(attempts, 2);
  assert.equal(runs.flatMap(x => x.r.pushed).length, 1);
  const statePath = join(dir, 'state.json');
  const st = JSON.parse(readFileSync(statePath));
  const sent = st.open.find(o => o.pushed);
  assert.equal(sent.symbol, 'STRK');
  assert.equal(st.pushedToday, 1);
  assert.deepEqual(st.pending, []);
  assert.ok(sent.universe.includes('STRK'));
  const delivery = JSON.parse(readFileSync(join(dir, 'deliveries-2026-12.ndjson'), 'utf8').trim());
  assert.equal(delivery.at, sent.at);

  const maturity = Date.parse(sent.at) + 26 * HOUR;
  st.universe.symbols = st.universe.symbols.filter(s => s !== 'STRK');
  st.universe.asof = Math.floor(maturity / DAY) * DAY;
  writeFileSync(statePath, JSON.stringify(st));
  const [{ r, urls }] = await hourly(data, dir, maturity, maturity, post, extra);
  assert.ok(urls.some(url => url.includes('symbol=STRKUSDT&interval=1h')));
  assert.equal(r.scoredNow.find(o => o.symbol === 'STRK').pushed, true);
  assert.equal(r.record.pushed.n, 1);
});

test('a failed daily volume read retains a former member and only that symbol is retried', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standout-volume-')), data = market();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const time = END + 3 * 60_000, urls = [];
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ universe: { asof: 0, symbols: ['STRK'] } }));
  const good = fetcher(data, time, urls);
  const once = async url => {
    if (url.includes('STRKUSDT&interval=1d')) throw Error('HTTP 503');
    return good(url);
  };
  const args = { dataDir: dir, now: time, gapMs: 0, fillGapMs: 0, log: () => {} };
  const first = await runWatch({ ...args, fetchJson: once });
  assert.ok(first.universe.includes('STRK'));
  urls.length = 0;
  await runWatch({ ...args, fetchJson: good });
  assert.deepEqual(urls.filter(url => url.includes('interval=1d')).map(url => new URL(url).searchParams.get('symbol')), ['STRKUSDT']);
});
