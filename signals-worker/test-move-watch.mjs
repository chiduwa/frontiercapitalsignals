// Early-move watch (E050): the tell, tiers, cooldown, scoring, the gate, wording, and the job step on a simulated market.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MW, MW_EVIDENCE, hourTell, tierOf, bandOf, scanMoves, forwardWindow, baseRateAt, excess24, scoreFire, wilsonLow, gateState,
  moveAlert, digestAlert, runMoveStep, dailyScorecard
} from './scripts/move-watch.mjs';
import { runWatch } from './scripts/standout-watch.mjs';

const HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

// Flat bars: price 1, volume 1e5, high/low +-1%; `edit(i, bar)` changes any hour.
function flat(n, edit = () => {}, start = T0) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const b = { openTime: start + i * HOUR, open: 1, close: 1, high: 1.01, low: 0.99, quoteVolume: 1e5 };
    edit(i, b); out.push(b);
  }
  return out;
}

test('the tell: median of the previous 48 hours without zero-volume hours, 24 needed; open falls back to the last close', () => {
  const bs = flat(60, (i, b) => { if (i < 40) b.quoteVolume = 0; if (i === 59) { b.quoteVolume = 6e5; b.close = 1.07; } });
  assert.equal(hourTell(bs, 59), null);                     // only 19 non-zero hours in the 48 before it
  const bs2 = flat(60, (i, b) => { if (i === 59) { b.quoteVolume = 6e5; b.close = 1.07; b.open = undefined; } if (i === 58) b.close = 1.0; });
  const t = hourTell(bs2, 59);
  assert.equal(t.ratio, 6);
  assert.ok(Math.abs(t.move - 0.07) < 1e-12);
  assert.equal(tierOf(t), 'B');
  assert.equal(tierOf({ ratio: 5, move: 0.10 }), 'A');
  assert.equal(tierOf({ ratio: 5, move: -0.12 }), 'A');
  assert.equal(tierOf({ ratio: 5, move: 0.05 }), 'B');
  assert.equal(tierOf({ ratio: 4.99, move: 0.2 }), null);
  assert.equal(tierOf({ ratio: 50, move: 0.0499 }), null);
  assert.equal(bandOf(5e6), '5M+'); assert.equal(bandOf(4.9e6), '1-5M');
});

test('scan: closed hours in the catch-up window, oldest first; 24-hour cooldown; one tier B to tier A upgrade', () => {
  const spike = (b, mv) => { b.quoteVolume = 8e5; b.close = 1 + mv; };
  const bars = {
    UPB: flat(100, (i, b) => { if (i === 97) spike(b, 0.06); if (i === 98) { b.open = 1.06; b.close = 1.06 * 1.12; b.quoteVolume = 9e5; } }),
    UPA: flat(100, (i, b) => { if (i === 97) spike(b, 0.11); if (i === 98) { b.open = 1.11; b.close = 1.11 * 1.11; b.quoteVolume = 9e5; } }),
    DN: flat(100, (i, b) => { if (i === 99) spike(b, -0.08); }),
    QUIET: flat(100)
  };
  const now = T0 + 100 * HOUR + 3 * 60_000;                  // hours 97-99 are closed and inside the 3-hour window
  const lastFire = {};
  const f = scanMoves(bars, Object.keys(bars), { nowMs: now, volume: { UPB: 6e6, UPA: 2e6, DN: 9e6 }, lastFire });
  assert.deepEqual(f.map((x) => `${x.symbol}:${x.tier}${x.upgrade ? '^' : ''}`), ['UPA:A', 'UPB:B', 'UPB:A^', 'DN:B']);
  assert.equal(f.find((x) => x.symbol === 'UPA').band, '1-5M');
  assert.equal(lastFire.UPB.upgraded, true);
  // the same hours are not fired twice once logged; a still-open hour is not a bar yet
  const logged = Object.fromEntries(f.map((x) => [`${x.symbol}|${x.at}`, 1]));
  assert.deepEqual(scanMoves(bars, Object.keys(bars), { nowMs: now, lastFire, logged }), []);
  assert.deepEqual(scanMoves(bars, ['DN'], { nowMs: T0 + 99 * HOUR + 30 * 60_000, lastFire: {} }), []);
});

test('forward window: 48 contiguous hours with highs and lows, 12% either way', () => {
  const bs = flat(120, (i, b) => { if (i === 30) b.high = 1.13; if (i === 70) b.low = 0.87; });
  const w = forwardWindow(bs, 10);
  assert.deepEqual([w.up, w.down, w.big], [true, false, true]);
  assert.ok(Math.abs(w.maxGain - 0.13) < 1e-12);
  assert.deepEqual([forwardWindow(bs, 40).up, forwardWindow(bs, 40).down], [false, true]);
  assert.equal(forwardWindow(bs, 100), null);                // not 48 hours yet
  const gap = flat(120, (i, b) => { if (i === 20) b.high = undefined; });
  assert.equal(forwardWindow(gap, 10), null);                // old cached rows have no high: not scored
  const bars = { A: bs, B: flat(120), C: flat(120) };
  assert.deepEqual(baseRateAt(bars, ['A', 'B', 'C'], T0 + 10 * HOUR), { n: 3, rate: 1 / 3 });
  const up = { A: flat(60, (i, b) => { if (i >= 34) b.close = 1.1; }), B: flat(60), C: flat(60) };
  assert.ok(Math.abs(excess24(up, ['A', 'B', 'C'], 'A', T0 + 10 * HOUR) - (Math.log(1.1) * 2 / 3)) < 1e-12);
  const sc = scoreFire(bars, ['A', 'B', 'C'], { symbol: 'A', at: new Date(T0 + 10 * HOUR).toISOString() });
  assert.equal(sc.big, true); assert.equal(sc.baseN, 3);
});

test('the gate: history decides until 40 scored over 10 days, then the live lower bound must clear the live base rate', () => {
  assert.ok(Math.abs(wilsonLow(50, 100) - 0.4038) < 1e-3);
  assert.equal(gateState({ n: 39, days: 30, big: 0, baseSum: 39 * 0.3 }).on, true);
  assert.equal(gateState({ n: 100, days: 9, big: 0, baseSum: 30 }).on, true);
  const good = gateState({ n: 100, days: 20, big: 60, baseSum: 28 });
  assert.equal(good.on, true); assert.match(good.why, /clears the base rate 28%/);
  const bad = gateState({ n: 100, days: 20, big: 33, baseSum: 28 });
  assert.equal(bad.on, false); assert.match(bad.why, /^demoted: live 33 of 100/);
});

test('wording: size not direction, the tier evidence with both periods, the live record, ASCII, no em dash', () => {
  const f = { symbol: 'MET', at: '2026-12-06T11:00:00.000Z', close: 0.161, ratio: 49.5, move: 0.1157, tier: 'A', band: '5M+' };
  const a = moveAlert(f, null);
  assert.equal(a.title, 'MET: big move building (+11.6% hour on 50x volume)');
  assert.match(a.message, /closed the 11:00 UTC hour \+11\.6% at 0\.1610, on 49\.5x its usual hourly volume/);
  assert.match(a.message, /in 2025-26, 87% of 2,543 were followed by a 12%\+ move within 48 hours, against 28% for an ordinary hour \(2022-24: 74% of 800, ordinary 23%\)/);
  assert.match(a.message, /53% went 12%\+ higher from the close and 59% went 12%\+ lower/);
  assert.match(a.message, /trailed the market by 3\.6%/);
  assert.match(a.message, /none scored yet/);
  assert.match(a.message, /Size, not direction/);
  const dn = moveAlert({ ...f, move: -0.14, band: '1-5M' }, { A: { n: 10, big: 7, up: 3, down: 5, baseSum: 2, since: '2026-12-07T00:00:00Z' } });
  assert.match(dn.message, /trading \$1M to \$5M a day, hours down 10% or more/);
  assert.match(dn.message, /since 12-07\): 7 of 10 were followed by a 12%\+ move within 48 hours \(3 up, 5 down\); ordinary coin-hours at the same times: 20%/);
  const list = Array.from({ length: 14 }, (_, i) => ({ symbol: `C${i}`, at: '2026-12-06T07:00:00.000Z', close: 0.0272, ratio: 11.3, move: 0.05 + i / 1000, tier: 'B', band: i % 2 ? '5M+' : '1-5M' }));
  const d = digestAlert(list, null);
  assert.equal(d.title, 'Moves building: C13, C12, C11 +11 more (5x volume, 5-10% hours)');
  assert.match(d.message, /and 2 more in the log/);
  assert.match(d.message, /55%-63% of the time on coins trading \$5M\+ a day \(ordinary hour 28%\) and 44%-57% under \$5M/);
  for (const m of [a, dn, d]) { assert.ok(!/—/.test(m.title + m.message)); assert.ok(/^[\x20-\x7E]*$/.test(m.title)); }
  for (const [k, v] of Object.entries(MW_EVIDENCE)) assert.ok(v.big > v.base, k);
});

// ---- the step on a simulated market ---------------------------------------------------------------------------

function market() {
  // 40 coins, 400 hours; at hour 300 SPIKE does +12% on 8x volume then runs to +25%; LIST does +7% on 6x; DUD does +11% on 9x and nothing after.
  const coins = Array.from({ length: 37 }, (_, i) => `Q${i}`).concat(['SPIKE', 'LIST', 'DUD']);
  const bars = {};
  for (const s of coins) {
    let p = 1;
    bars[s] = flat(400, (i, b) => {
      b.open = p;
      if (s === 'SPIKE' && i === 300) { p *= 1.12; b.quoteVolume = 8e5; }
      else if (s === 'SPIKE' && i > 300 && i <= 310) p *= 1.012;
      else if (s === 'LIST' && i === 301) { p *= 1.07; b.quoteVolume = 6e5; }
      else if (s === 'DUD' && i === 300) { p *= 1.11; b.quoteVolume = 9e5; }
      b.close = p; b.high = Math.max(b.open, p) * 1.005; b.low = Math.min(b.open, p) * 0.995;
    });
  }
  return { coins, bars };
}

test('the step: tier A pushed at once, tier B in the 4-hourly digest, every fire logged, scored after 48 hours, scorecard at 00:03', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'move-')), sent = [], logs = [];
  try {
    const { coins, bars } = market();
    const volume = Object.fromEntries(coins.map((s) => [s, 8e6]));
    const st = {};
    const view = (h) => Object.fromEntries(Object.entries(bars).map(([s, b]) => [s, b.slice(0, h)]));   // hours closed by then
    const run = async (h) => runMoveStep({ bars: view(h), symbols: coins, volume, st, post: async (n) => { sent.push(n); }, dataDir: dir, now: T0 + h * HOUR + 3 * 60_000, log: (x) => logs.push(x) });
    const r1 = await run(301);                                 // 13:03 UTC on 12-13: hour 300 (12:00) has closed
    assert.deepEqual(r1.fires.map((f) => `${f.symbol}:${f.tier}`).sort(), ['DUD:A', 'SPIKE:A']);
    assert.equal(sent.length, 2);
    assert.match(sent[0].title, /^SPIKE: big move building \(\+12\.0% hour on 8\.0x volume\)$/);   // strongest first
    assert.equal(sent[0].tags, 'zap');
    const r2 = await run(302);                                 // LIST's +7% hour: queued, not pushed
    assert.deepEqual(r2.fires.map((f) => f.symbol), ['LIST']);
    assert.equal(sent.length, 2);
    assert.equal(st.move.digest.length, 1);
    const h16 = (Date.parse('2026-12-13T16:00:00Z') - T0) / HOUR;
    for (let h = 303; h <= h16; h++) await run(h);
    assert.equal(sent.length, 3);
    assert.match(sent[2].title, /^Moves building: LIST \(5x volume, 5-10% hours\)$/);
    const log = readFileSync(join(dir, 'moves-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((x) => `${x.symbol}:${x.pushed}`).sort(), ['DUD:true', 'LIST:false', 'SPIKE:true']);
    // 49 hours on: SPIKE scored big, DUD not
    for (let h = h16 + 1; h <= 351; h++) await run(h);
    const scored = readFileSync(join(dir, 'moves-scored-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const by = Object.fromEntries(scored.map((x) => [x.symbol, x]));
    assert.equal(by.SPIKE.big, true); assert.equal(by.SPIKE.up, true);
    assert.equal(by.DUD.big, false);
    assert.equal(st.move.record.A.n, 2); assert.equal(st.move.record.A.big, 1);
    assert.ok(st.move.record.A.baseSum > 0 && st.move.record.A.baseSum < 0.2);
    // the next 00:03 run sends the scorecard for 12-13
    const midnight = (Date.parse('2026-12-16T00:00:00Z') - T0) / HOUR;
    const n0 = sent.length;
    for (let h = 352; h <= midnight; h++) await run(h);
    const card = sent.slice(n0).find((x) => /^Early-move scorecard/.test(x.title));
    assert.ok(card, 'scorecard sent');
    assert.match(card.title, /^Early-move scorecard 2026-12-13: \d+ of 3 fires moved 12%\+$/);
    assert.match(card.message, /Tier A fires \(10%\+ hours\): 2 scored, 1 followed by a 12%\+ move/);
    assert.match(card.message, /Big moves that day \(12%\+ from the 48-hour low or high\): \d+; \d+ had a fire in the 48 hours before/);
    assert.ok(!/—/.test(card.message));
    assert.ok(existsSync(join(dir, 'moves-scorecard-2026-12.ndjson')));
    assert.ok(logs.some((x) => /^move-watch: 40 coins, fires 2 \(/.test(x)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the step: the daily cap sends the overflow to the digest; a failed push is retried, not lost; a demoted tier A goes to the digest', async () => {
  const { coins, bars } = market();
  const volume = Object.fromEntries(coins.map((s) => [s, 8e6]));
  const now = T0 + 301 * HOUR + 3 * 60_000;
  // cap: 9 already sent today, room for one
  {
    const dir = mkdtempSync(join(tmpdir(), 'move-cap-')), sent = [];
    const st = { move: { pushDay: new Date(now).toISOString().slice(0, 10), pushedToday: 9 } };
    try {
      const r = await runMoveStep({ bars, symbols: coins, volume, st, post: async (n) => { sent.push(n); }, dataDir: dir, now, log: () => {} });
      assert.equal(r.pushed.length, 1); assert.match(sent[0].title, /^SPIKE/);
      assert.deepEqual(st.move.digest.map((f) => f.symbol), ['DUD']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // retry
  {
    const dir = mkdtempSync(join(tmpdir(), 'move-retry-')); let calls = 0; const sent = [];
    const st = {};
    const post = async (n) => { calls++; if (calls === 1) throw new Error('HTTP 503'); sent.push(n); };
    try {
      await runMoveStep({ bars, symbols: coins, volume, st, post, dataDir: dir, now, log: () => {} });
      assert.equal(st.move.pending.length, 1);
      assert.equal(st.move.pushedToday, 1);
      await runMoveStep({ bars, symbols: coins, volume, st, post, dataDir: dir, now: now + HOUR, log: () => {} });
      assert.equal(st.move.pending.length, 0);
      assert.ok(st.move.open.filter(f => f.tier === 'A').every(f => f.pushed));
      assert.equal(st.move.pushedToday, 2);
      assert.deepEqual(sent.map((x) => x.title.split(':')[0]).sort(), ['DUD', 'SPIKE']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // demoted
  {
    const dir = mkdtempSync(join(tmpdir(), 'move-gate-')), sent = [];
    const st = { move: { record: { A: { n: 100, big: 20, up: 10, down: 10, baseSum: 28, days: 30, dayKeys: [] }, B: { n: 0, big: 0, up: 0, down: 0, baseSum: 0, days: 0, dayKeys: [] } } } };
    try {
      const r = await runMoveStep({ bars, symbols: coins, volume, st, post: async (n) => { sent.push(n); }, dataDir: dir, now, log: () => {} });
      assert.equal(r.gate.A.on, false);
      assert.equal(sent.length, 0);
      assert.deepEqual(st.move.digest.map((f) => f.symbol).sort(), ['DUD', 'SPIKE']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('the scorecard dates a big move to the hour it completed 12%; a fire counts only if it came before that hour', () => {
  const { coins, bars } = market();
  // QUIETJUMP: +20% at 12-13 10:00 with no volume burst. WARN: a fire at 12:00 then a climb that completes 12% at 20:00.
  bars.QUIETJUMP = flat(400, (i, b) => { if (i >= 298) { b.close = 1.2; b.open = i === 298 ? 1 : 1.2; b.high = 1.21; b.low = i === 298 ? 0.99 : 1.19; } });
  let p = 1;
  bars.WARN = flat(400, (i, b) => { b.open = p; if (i > 300 && i <= 310) p *= 1.0125; b.close = p; b.high = Math.max(b.open, p) * 1.001; b.low = Math.min(b.open, p) * 0.999; });
  const now = Date.parse('2026-12-16T00:03:00Z');
  const at = (h) => new Date(T0 + h * HOUR).toISOString();
  const fires = [{ symbol: 'SPIKE', at: at(300), tier: 'A' }, { symbol: 'WARN', at: at(300), tier: 'B' }];
  const r = dailyScorecard({ bars, symbols: [...coins, 'QUIETJUMP', 'WARN'], now, fireLog: fires });
  assert.equal(r.stats.day, '2026-12-13');
  assert.equal(r.stats.moves, 3);                            // SPIKE, QUIETJUMP, WARN; DUD's +11% and LIST's +7% fall short
  assert.equal(r.stats.warned, 1);                           // WARN; SPIKE's fire came on the hour of its move
  assert.deepEqual(r.stats.topMisses.map((x) => x.symbol).sort(), ['QUIETJUMP', 'SPIKE']);
  assert.ok(r.stats.topMisses.find((x) => x.symbol === 'QUIETJUMP').bestRatio < 2);
  assert.match(r.alert.message, /Largest without one: QUIETJUMP \+21% \(busiest hour in the 24 before it: 1\.0x volume\)/);
});

// ---- through the stand-out job ---------------------------------------------------------------------------------

test('runWatch: the move watch covers every perp from $1M a day, keeps OHLC in the cache, and pushes a tier A hour', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'move-job-')), sent = [];
  const now0 = Date.parse('2026-12-06T14:03:00Z'), spikeOpen = Date.parse('2026-12-06T13:00:00Z');
  const vols = { BTC: 9e9, MID: 6e6, SMALL: 2e6, TINY: 5e5 };
  const perp = (b) => ({ symbol: `${b}USDT`, baseAsset: b, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', underlyingType: 'COIN' });
  const fetchJson = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/exchangeInfo')) return { symbols: Object.keys(vols).map(perp) };
    const s = u.searchParams.get('symbol').replace(/USDT$/, '');
    if (u.searchParams.get('interval') === '1d') {
      const d0 = Math.floor(now0 / DAY) * DAY;
      return Array.from({ length: 31 }, (_, i) => { const o = d0 - (30 - i) * DAY; return [o, '0', '0', '0', '1', '0', o + DAY - 1, String(vols[s])]; });
    }
    const limit = Number(u.searchParams.get('limit')), endTime = u.searchParams.get('endTime');
    const rows = [];
    for (let t = Math.floor(now0 / HOUR) * HOUR - 1200 * HOUR; t < now0; t += HOUR) {
      if (endTime != null && t > Number(endTime)) break;
      const sp = s === 'SMALL' && t === spikeOpen;
      const o = 1, c = sp ? 1.13 : 1, qv = sp ? 1e6 : 1e5;
      rows.push([t, String(o), String(Math.max(o, c) * 1.002), String(Math.min(o, c) * 0.998), String(c), '0', t + HOUR - 1, String(qv)]);
    }
    return rows.slice(-limit);
  };
  try {
    const r = await runWatch({ fetchJson, post: async (n) => { sent.push(n); }, dataDir: dir, now: now0, log: () => {}, gapMs: 0, fillGapMs: 0 });
    assert.deepEqual(r.moveUniverse, ['BTC', 'MID', 'SMALL']);
    assert.ok(!r.universe.includes('SMALL'));                   // the stand-out watch keeps its $5M floor
    assert.deepEqual(r.move.fires.map((f) => `${f.symbol}:${f.tier}:${f.band}`), ['SMALL:A:1-5M']);
    assert.equal(sent.filter((x) => /^SMALL: big move building/.test(x.title)).length, 1);
    const cached = JSON.parse(readFileSync(join(dir, 'bars', 'SMALL.json'), 'utf8'));
    assert.equal(cached[cached.length - 1].length, 6);
    assert.ok(cached.length <= 1000);                           // move-only coins keep one page
    const st = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(st.universe.volume.SMALL, 2e6);
    // an old state without the volume map is refreshed on the next run
    delete st.universe.volume; writeFileSync(join(dir, 'state.json'), JSON.stringify(st));
    // a cache written before open/high/low were kept is refilled once, not patched hour by hour
    const midPath = join(dir, 'bars', 'MID.json');
    writeFileSync(midPath, JSON.stringify(JSON.parse(readFileSync(midPath, 'utf8')).map((b) => b.slice(0, 3))));
    const r2 = await runWatch({ fetchJson, post: async () => {}, dataDir: dir, now: now0 + HOUR, log: () => {}, gapMs: 0, fillGapMs: 0 });
    assert.deepEqual(r2.moveUniverse, ['BTC', 'MID', 'SMALL']);
    const mid = JSON.parse(readFileSync(midPath, 'utf8'));
    assert.ok(mid.length > 900 && mid.every((b) => b.length === 6));
    // switched off, nothing of it runs
    const r3 = await runWatch({ fetchJson, post: async () => {}, dataDir: dir, now: now0 + 2 * HOUR, log: () => {}, gapMs: 0, fillGapMs: 0, moveWatch: false });
    assert.equal(r3.move, null); assert.deepEqual(r3.moveUniverse, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a warning 47 hours earlier is counted when read from the previous month on disk', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'move-month-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = Date.parse('2026-11-26T00:00Z'), jump = Date.parse('2026-12-01T04:00Z');
  const bs = Array.from({ length: 216 }, (_, i) => {
    const openTime = start + i * HOUR;
    return { openTime, open: 100, close: 100, high: openTime === jump ? 115 : 101, low: 99, quoteVolume: 100 };
  });
  const fire = { at: new Date(jump - 47 * HOUR).toISOString(), symbol: 'X', tier: 'B' };
  writeFileSync(join(dir, 'moves-2026-11.ndjson'), JSON.stringify(fire) + '\n');
  const report = dailyScorecard({ dataDir: dir, bars: { X: bs }, symbols: ['X'], now: Date.parse('2026-12-04T02:03Z') });
  assert.equal(report.stats.day, '2026-12-01');
  assert.equal(report.stats.moves, 1);
  assert.equal(report.stats.warned, 1);
});

test('the volume ratio uses the middle pair and only preceding clock hours', () => {
  const bs = flat(49);
  for (let i = 0; i < 48; i++) bs[i].quoteVolume = i < 24 ? 100 : 300;
  bs[48].quoteVolume = 1000;
  assert.equal(hourTell(bs, 48).ratio, 5);
  bs[48].openTime += 30 * HOUR;
  assert.equal(hourTell(bs, 48), null);
});
