// Long-cycle watch (scripts/cycle-watch.mjs): markers against past cycles, pushed once each; a Monday card.
// node test-cycle-watch.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { btcThirdHourly, CW, EVIDENCE, CYCLE_KEYS, depthLevels, timingMarks, cycleState, cycleEvents, cycleCheck, formatCycleEvents, formatCard, contextLines } from './scripts/cycle-watch.mjs';
import { runWatch } from './scripts/positioning-watch.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T02:20:00Z');           // a Sunday
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** n daily closes ending the day before `now`: geometric rise to `top` at index topIdx, then geometric fall to end. */
function path(n, topIdx, start, top, end) {
  return Array.from({ length: n }, (_, i) => (i <= topIdx
    ? start * (top / start) ** (i / topIdx)
    : top * (end / top) ** ((i - topIdx) / (n - 1 - topIdx))));
}
function series(key, closes, now = NOW) {
  const today = Math.floor(now / DAY) * DAY;
  return { key, dates: closes.map((_, i) => isoDay(today - (closes.length - i) * DAY)), closes };
}

test('markers come from the pinned E049 history', () => {
  assert.deepEqual(CYCLE_KEYS, ['BTCUSDT', 'ETHUSDT', 'XLMUSDT', 'TOTAL']);
  assert.deepEqual(depthLevels('BTCUSDT'), [0.5, 0.6, 0.7, 0.7663, 0.8319, 0.8486]);
  assert.deepEqual(timingMarks('BTCUSDT'), [364, 406]);
  assert.deepEqual(timingMarks('TOTAL'), [342, 406]);
  for (const k of CYCLE_KEYS) {
    assert.equal(EVIDENCE.assets[k].past.length, 3);
    for (const p of EVIDENCE.assets[k].past) assert.ok(Math.abs((1 - p.lowPrice / p.topPrice) - p.fall) < 0.001, `${k} ${p.top} fall matches its prices`);
  }
  assert.deepEqual(EVIDENCE.halvings, ['2012-11-28', '2016-07-09', '2020-05-11', '2024-04-20']);
});

test('state: cycle high, fall, days, low so far, 200-week average, halving clock; short series give nothing', () => {
  const c = path(1500, 1074, 20000, 124659, 43079);
  const st = cycleState('BTCUSDT', series('BTCUSDT', c));
  assert.equal(st.date, '2026-12-05');
  assert.equal(st.topDate, '2025-10-06');
  assert.equal(st.days, 425);
  assert.ok(Math.abs(st.fall - (1 - 43079 / 124659)) < 1e-9);
  assert.equal(st.maxFall, st.fall); assert.equal(st.daysSinceLow, 0);
  const w = c.slice(-1400).reduce((a, b) => a + b, 0) / 1400;
  assert.ok(Math.abs(st.w200 - w) < 1e-6 && Math.abs(st.x200w - 43079 / w) < 1e-9);
  assert.equal(st.halving, '2024-04-20'); assert.equal(st.halvingDay, 959); assert.equal(st.inTopWindow, false);
  assert.equal(cycleState('BTCUSDT', series('BTCUSDT', c.slice(-1399))), null, 'the 200-week average needs 1,400 closes');
  const gap = series('BTCUSDT', c); gap.dates = gap.dates.slice(); gap.dates.splice(1000, 1); gap.closes = c.slice(0, 1000).concat(c.slice(1001));
  assert.equal(cycleState('BTCUSDT', gap), null, 'only the contiguous tail counts');
});

const st = (o) => ({ key: 'BTCUSDT', date: '2026-12-05', price: 43079, top: 124659, topDate: '2025-10-06', fall: 0.65, maxFall: 0.65,
  lowDate: '2026-12-05', low: 43079, days: 399, daysSinceLow: 0, w200: 68000, x200w: 0.63, halving: '2024-04-20', halvingDay: 959, inTopWindow: false, ...o });

test('events: first sight is silent; each marker crossed later is reported once; a new cycle high starts over', () => {
  const a = cycleEvents(st({}), undefined);
  assert.equal(a.fresh, true); assert.deepEqual(a.events, []);
  assert.deepEqual(a.mem.levels, [0.5, 0.6]); assert.deepEqual(a.mem.marks, [364]); assert.equal(a.mem.below200w, true);

  const b = cycleEvents(st({ date: '2026-12-15', days: 409, fall: 0.72, maxFall: 0.72 }), a.mem);
  assert.deepEqual(b.events.map((e) => [e.type, e.level ?? e.mark]), [['depth', 0.7], ['timing', 406]]);
  assert.ok(b.events.every((e) => e.kind === 'cycle' && e.sym === 'BTCUSDT' && e.t === Date.parse('2026-12-15T00:00:00Z')));
  assert.deepEqual(cycleEvents(st({ date: '2026-12-16', days: 410, fall: 0.71, maxFall: 0.72 }), b.mem).events, [], 'nothing twice');

  const c = cycleEvents(st({ date: '2026-12-20', days: 414, fall: 0.78, maxFall: 0.78 }), b.mem);
  assert.deepEqual(c.events.map((e) => [e.type, e.level]), [['depth', 0.7663]]);
  assert.match(formatCycleEvents(c.events).title, /^Long cycle: BTC reached the 76\.63% drawdown marker, as deep as the 2022 low$/);

  const d = cycleEvents(st({ date: '2027-01-20', days: 445, fall: 0.40, maxFall: 0.78, x200w: 1.05 }), c.mem);
  assert.deepEqual(d.events.map((e) => [e.type, e.below]), [['w200', false]]);
  assert.match(formatCycleEvents(d.events).title, /BTC closed back above its 200-week average/);

  const e = cycleEvents(st({ date: '2029-04-27', topDate: '2029-04-20', days: 7, fall: 0.02, maxFall: 0.02, x200w: 2.1, halvingDay: 371, inTopWindow: true }), d.mem);
  assert.equal(e.fresh, true); assert.deepEqual(e.events, [], 'a new cycle high is recorded silently');
  const f = cycleEvents(st({ date: '2029-11-20', topDate: '2029-04-20', days: 214, fall: 0.3, maxFall: 0.3, x200w: 1.4, halvingDay: 547, inTopWindow: false }), e.mem);
  assert.deepEqual(f.events.map((x) => [x.type, x.inside]), [['halving', false]]);
});

test('wording: history with n, no calls, no em dash, ASCII, under the ntfy size limit', () => {
  const snaps = {
    BTCUSDT: st({ days: 425 }),
    ETHUSDT: { ...st({}), key: 'ETHUSDT', price: 1329, top: 4830, topDate: '2025-08-22', fall: 0.725, maxFall: 0.725, days: 470, w200: 2557, x200w: 0.52, halvingDay: null },
    XLMUSDT: { ...st({}), key: 'XLMUSDT', price: 0.118, top: 0.562, topDate: '2024-12-01', fall: 0.79, maxFall: 0.82, lowDate: '2026-12-04', daysSinceLow: 1, days: 734, w200: 0.19, x200w: 0.62, halvingDay: null },
    TOTAL: { ...st({}), key: 'TOTAL', date: '2026-12-04', price: 1.59e12, top: 4.27e12, topDate: '2025-10-05', fall: 0.63, maxFall: 0.63, days: 425, w200: 2.38e12, x200w: 0.67, halvingDay: null }
  };
  const card = formatCard(snaps, NOW);
  assert.equal(card.title, 'Long cycle, week of 2026-12-06: BTC -65%, ETH -73%, XLM -79%, market -63%');
  const all = card.title + card.message;
  assert.doesNotMatch(all, /—|\bwill\b|\bexpect|\bbuy now|\bsell now/i);
  assert.ok(!/[^\x00-\x7F]/.test(all), 'ASCII only');
  assert.ok(Buffer.byteLength(card.message) < 4000, `ntfy keeps it as text (${Buffer.byteLength(card.message)} bytes)`);
  assert.match(card.message, /Past falls of 70%\+ \(n=3\): 85% \(2015, low on day 406\), 83% \(2018, low on day 364\), 77% \(2022, low on day 378\)\. Those lows were 15%, 17%, 23% of the high\./);
  assert.match(card.message, /All 3 went deeper than this fall has so far/);
  assert.match(card.message, /this is day 425, later than all 3, and this close is the lowest since the high\./);
  assert.match(card.message, /200-week average \$68,000; price 0\.63x of it\. Past lows: 1\.01x \(2018\), 0\.66x \(2022\)\./);
  assert.match(card.message, /Halving clock: day 959 after the 2024-04-20 halving\. Past tops came on days 371-546/);
  assert.match(card.message, /historical all-time closing high was \$0\.896 on 2018-01-03/);
  assert.match(card.message, /XLM[^\n]*\n[^\n]*\n[^\n]*\n2 of 3 went deeper than this fall has so far \(deepest close 82% down/);
  assert.match(card.message, /Total crypto market \$1\.59T \(2026-12-04\)/);
  assert.match(card.message, /History, not tested odds: three past cycles each, and it does not say when\./);
  const deep = contextLines('BTCUSDT', st({ fall: 0.86, maxFall: 0.87 }));
  assert.ok(deep.includes('This fall (deepest close 87% down) is now deeper than all 3.'));
});

// ---------------------------------------------------------------- the daily step ----------
function dailyKlines(closes, now) {
  const today = Math.floor(now / DAY) * DAY, out = [];
  closes.forEach((c, i) => { const open = today - (closes.length - i) * DAY; out.push([open, String(c), String(c), String(c), String(c), '1', open + DAY - 1, '1']); });
  out.push([today, '1', '1', '1', '1', '0', today + DAY - 1, '0']);   // today's bar is unfinished: ignored
  return out;
}
const BTC = path(1500, 1074, 20000, 124659, 43079), ALT = path(1500, 1030, 0.2, 1, 0.3), TOT = path(1500, 1074, 1e12, 4.27e12, 1.59e12);
function fakeFetch(now, calls, fail = () => false) {
  return async (url) => {
    calls.push(url);
    if (fail(url)) throw new Error('HTTP 503');
    if (url.includes('fapi.binance.com') && url.includes('interval=1d')) return dailyKlines(url.includes('symbol=BTCUSDT') ? BTC : ALT, now);
    if (url.includes('coinmarketcap')) {
      const today = Math.floor(now / DAY) * DAY;
      return { data: { quotes: TOT.map((v, i) => ({ timestamp: new Date(today - (TOT.length - i) * DAY + DAY + 3_600_000).toISOString(), quote: [{ totalMarketCap: v }] })) } };
    }
    return [];
  };
}

test('check: first run records and sends the card; the same close is not read twice; Monday sends the card again', async () => {
  const calls = [];
  const r1 = await cycleCheck({ fetchJson: fakeFetch(NOW, calls), prev: {}, now: NOW });
  assert.deepEqual(r1.errors, []); assert.deepEqual(r1.events, []);
  assert.match(r1.card.title, /^Long cycle, week of 2026-12-06: BTC -65%, ETH -70%, XLM -70%, market -63%$/);
  assert.equal(r1.cycle.cardDate, '2026-12-06');
  for (const k of CYCLE_KEYS) assert.equal(r1.cycle[k].date, '2026-12-05');

  calls.length = 0;
  const r2 = await cycleCheck({ fetchJson: fakeFetch(NOW + 3_600_000, calls), prev: r1.cycle, now: NOW + 3_600_000 });
  assert.equal(calls.length, 0, 'nothing due until the next close'); assert.equal(r2.card, null);

  const mon = NOW + DAY;
  const r3 = await cycleCheck({ fetchJson: fakeFetch(mon, calls), prev: r2.cycle, now: mon });
  assert.match(r3.card.title, /^Long cycle, week of 2026-12-07/); assert.equal(r3.cycle.cardDate, '2026-12-07');
  const r4 = await cycleCheck({ fetchJson: fakeFetch(mon + DAY, calls), prev: r3.cycle, now: mon + DAY });
  assert.equal(r4.card, null, 'Tuesday: no card');

  const bad = [];
  const r5 = await cycleCheck({ fetchJson: fakeFetch(NOW, bad, (u) => u.includes('coinmarketcap') || u.includes('ETHUSDT')), prev: {}, now: NOW });
  assert.equal(r5.errors.length, 2); assert.equal(r5.cycle.ETHUSDT, undefined); assert.equal(r5.cycle.TOTAL.checkedAt, NOW);
  assert.ok(r5.card && !/ETH|market/.test(r5.card.title), 'the card carries what it has');
  bad.length = 0;
  await cycleCheck({ fetchJson: fakeFetch(NOW + 3_600_000, bad), prev: r5.cycle, now: NOW + 3_600_000 });
  assert.deepEqual(bad.map((u) => (u.includes('coinmarketcap') ? 'CMC' : u.match(/symbol=(\w+)/)[1])), ['ETHUSDT'], 'ETH retried next hour; the total market waits 6 hours');
});

test('positioning watch: the card is its own push, once; nothing is fetched again before the next close; off pushes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cycle-'));
  try {
    const sent = [], calls = [], post = async (n) => { sent.push(n); };
    const r1 = await runWatch({ fetchJson: fakeFetch(NOW, calls), post, dataDir: dir, now: NOW, cfg: { coins: {} }, log: () => {} });
    assert.equal(r1.cycles.length, 0);
    assert.equal(sent.filter((n) => /^Long cycle, week of 2026-12-06/.test(n.title)).length, 1);
    assert.equal(new Set(calls.filter((u) => u.includes('symbol=BTCUSDT') && u.includes('interval=1d'))).size, calls.filter((u) => u.includes('symbol=BTCUSDT') && u.includes('interval=1d')).length, 'one daily request per coin, shared with the cross and swing checks');
    const st = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(st.cycle.BTCUSDT.topDate, '2025-10-06');
    const n1 = sent.length; calls.length = 0;
    await runWatch({ fetchJson: fakeFetch(NOW + 3_600_000, calls), post, dataDir: dir, now: NOW + 3_600_000, cfg: { coins: {} }, log: () => {} });
    assert.equal(sent.length, n1);
    assert.equal(calls.filter((u) => u.includes('interval=1d') || u.includes('coinmarketcap')).length, 0);
    const quiet = mkdtempSync(join(tmpdir(), 'cycle-off-'));
    const before = sent.length;
    const r3 = await runWatch({ fetchJson: fakeFetch(NOW, []), post, dataDir: quiet, now: NOW, cfg: { coins: {} }, pushMode: 'off', log: () => {} });
    assert.ok(r3.cycleCard, 'shadow mode still builds it'); assert.equal(sent.length, before, 'but pushes nothing');
    rmSync(quiet, { recursive: true, force: true });
    assert.ok(readdirSync(dir).includes('state.json'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a series too short for the 200-week average is checked once per close, not refetched every hour', async () => {
  const calls = [];
  const short = async (url) => { calls.push(url); return url.includes('coinmarketcap') ? { data: { quotes: [] } } : dailyKlines(BTC.slice(-400), NOW); };
  const r1 = await cycleCheck({ fetchJson: short, prev: {}, now: NOW });
  assert.equal(r1.card, null); assert.equal(r1.errors.length, 4);
  assert.equal(r1.cycle.BTCUSDT.date, '2026-12-05'); assert.equal(r1.cycle.BTCUSDT.snap, undefined);
  calls.length = 0;
  await cycleCheck({ fetchJson: short, prev: r1.cycle, now: NOW + 3_600_000 });
  assert.equal(calls.length, 0);
});

test('rolling history and an equal retest preserve the observed high and deepest close', () => {
  const values = Array(1500).fill(60); values[0] = 100; values[1] = 30;
  const first = cycleState('XLMUSDT', series('XLMUSDT', values));
  const later = [...values.slice(2), 100, 80];
  const next = cycleState('XLMUSDT', series('XLMUSDT', later, NOW + 2 * DAY), CW, cycleEvents(first).mem.snap);
  assert.equal(next.topDate, first.topDate);
  assert.equal(next.lowDate, first.lowDate);
  assert.equal(next.low, 30);
  later[1499] = 101;
  const higher = cycleState('XLMUSDT', series('XLMUSDT', later, NOW + 2 * DAY), CW, next);
  assert.equal(higher.top, 101);
  assert.equal(higher.days, 0);
});

test('one-third watch distinguishes approach, intraday touch, closing break and recovery exactly once', () => {
  const start = Date.UTC(2020, 0, 1);
  const quotes = n => {
    const closes = [300, 180, 104, 103, 99, 101, 98, 102].slice(0, n);
    return { dates: closes.map((_, i) => isoDay(start + i * DAY)), closes, lows: [295, 175, 102, 98, 95, 98, 96, 96].slice(0,n) };
  };
  let prev;
  const stages = [];
  for (let n = 2; n <= 8; n++) {
    const state = cycleState('BTCUSDT', quotes(n), { window: 2 }, prev?.snap);
    const r = cycleEvents(state, prev);
    stages.push(...r.events.filter(e => e.type === 'oneThird').map(e => e.stage));
    if (n === 4) {
      assert.equal(state.third.level, 100);
      assert.ok(state.third.touch && !state.third.closeBelow);
      assert.match(formatCard({ BTCUSDT: r.mem.snap }, start + n * DAY).message, /First touched: .*No daily close at or below it yet/);
    }
    prev = r.mem;
  }
  assert.deepEqual(stages, ['approach','touch','closeBelow','reclaim']);
  const restarted = cycleEvents(cycleState('BTCUSDT', quotes(8), { window: 2 }, prev.snap), prev);
  assert.deepEqual(restarted.events, []);
});

test('hourly lows warn during the day; a live candle and a repeated poll cannot issue a warning', () => {
  const hour = 3600000, start = Date.UTC(2026, 11, 5);
  const snap = { ...st({ date: '2026-12-04' }), third: { level: 100 } };
  const row = (i, low) => [start+i*hour, 110, 115, low, 109, 0, start+(i+1)*hour-1];
  const bars = [row(0,104),row(1,99)];
  const first = btcThirdHourly(bars, snap, null, start+hour);
  assert.deepEqual(first.events.map(e => e.stage), ['approach']);
  const next = btcThirdHourly(bars, snap, first.mem, start+2*hour);
  assert.deepEqual(next.events.map(e => e.stage), ['touch']);
  assert.deepEqual(btcThirdHourly(bars, snap, next.mem, start+3*hour).events, []);
  assert.equal(snap.third.closeBelow, undefined);
});

test('positioning delivers the hourly touch once even if BTC open interest is down', async (t) => {
  const hour = 3600000, now = Date.parse('2026-12-06T08:14:00Z'), dir = mkdtempSync(join(tmpdir(), 'btc-third-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFetch = fakeFetch(now, []);
  const fetchJson = async url => {
    if (url.includes('openInterestHist')) throw Error('HTTP 503');
    if (url.includes('interval=1h')) {
      const o = Date.parse('2026-12-06T07:00Z');
      return [[o, 43500, 43600, 40500, 43200, 0, o+hour-1]];
    }
    return baseFetch(url);
  };
  const notices = [], args = { now, cfg: { coins: { BTCUSDT: {} } }, dataDir: dir, fetchJson,
    post: async n => notices.push(n), log: () => {} };
  const first = await runWatch(args);
  assert.ok(first.cycles.some(e => e.stage === 'touch' && e.hourlyLow === 40500));
  assert.ok(notices.some(n => n.title.includes('touched one-third')));
  const again = await runWatch({ ...args, now: now + hour });
  assert.equal(again.cycles.length, 0);
});
