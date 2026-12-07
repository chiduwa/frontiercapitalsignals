// Day zones (scripts/day-zones.mjs): the live forecast must be the study's
// forecast, to the digit, on real bars; nothing after today's open may move
// it; and a coin Binance spot lists too recently falls back to Hyperliquid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dayZoneForecast, buildDayZones, DAY_ZONE } from './scripts/day-zones.mjs';

const fixture = JSON.parse(readFileSync(new URL('./test-fixtures/day-zones-2026-09-30.json', import.meta.url), 'utf8'));
const toBars = (rows) => rows.map(([t, o, h, l, c, qv]) => ({ t, o, h, l, c, qv }));

test('the forecast reproduces the study (docs/research-2026-10-06-mean-median-sim, ablate.py + evidence.py) on real BTC and HBAR bars', () => {
  for (const [sym, f] of Object.entries(fixture)) {
    const z = dayZoneForecast(toBars(f.bars), f.now);
    assert.ok(z, `${sym}: a zone`);
    assert.equal(z.date, '2026-09-30');
    assert.equal(z.open, f.open);
    assert.ok(Math.abs(z.upLog - f.upLog) < 1e-12, `${sym} up ${z.upLog} vs ${f.upLog}`);
    assert.ok(Math.abs(z.downLog - f.downLog) < 1e-12, `${sym} down ${z.downLog} vs ${f.downLog}`);
    assert.ok(Math.abs(z.top - f.open * Math.exp(f.upLog)) < 1e-9 * f.open);
    assert.equal(z.windows, DAY_ZONE.windows);
    // the regression's adjustment and inputs; yesterday's activity; today's volume so far
    assert.ok(Math.abs(z.vsMedian.up - f.vsMedianUp) < 1e-12, `${sym} up vs median ${z.vsMedian.up} vs ${f.vsMedianUp}`);
    assert.ok(Math.abs(z.vsMedian.down - f.vsMedianDown) < 1e-12, `${sym} down vs median ${z.vsMedian.down} vs ${f.vsMedianDown}`);
    assert.ok(Math.abs(z.inputs.lastWeekUp - f.lastWeekUp) < 1e-12, `${sym} last week`);
    assert.ok(Math.abs(z.inputs.tailGapDown - f.tailGapDown) < 1e-12, `${sym} mean/median gap`);
    assert.ok(Math.abs(z.inputs.volRatio - f.volRatio) < 1e-9 * f.volRatio, `${sym} volatility ratio`);
    assert.equal(z.inputs.weekday, 2, '2026-09-30 is a Wednesday (Monday = 0)');
    assert.ok(Math.abs(z.activity.volume24Ratio - f.volume24Ratio) < 1e-9 * f.volume24Ratio, `${sym} volume ratio`);
    assert.ok(Math.abs(z.activity.yesterdayMoveTypical - f.yesterdayMoveTypical) < 1e-12, `${sym} yesterday's move`);
    assert.equal(z.volumeSoFar.throughHourUtc, f.throughHourUtc);
    assert.ok(Math.abs(z.volumeSoFar.ratio - f.volumeSoFarRatio) < 1e-9 * f.volumeSoFarRatio, `${sym} volume so far ${z.volumeSoFar.ratio} vs ${f.volumeSoFarRatio}`);
  }
  // HBAR on 2026-09-30 (10.8x volume after an 8.8-typical-move day, last week 3.1x its median):
  // a much wider band, and the downside held at the 4x extrapolation guard.
  const hb = dayZoneForecast(toBars(fixture.HBAR.bars), fixture.HBAR.now);
  assert.ok(hb.vsMedian.up > 3, 'HBAR gets a much wider band');
  assert.equal(hb.vsMedian.down, DAY_ZONE.maxVsMedian);
});

test('the weekday enters only through the day being forecast', () => {
  // Zeroing the weekday terms moves each level by exactly the coefficient of
  // the day being forecast (2026-09-30, a Wednesday) and by nothing else.
  const f = fixture.BTC;
  const bars = toBars(f.bars);
  const flat = { up: { ...DAY_ZONE.model.up, weekday: [0, 0, 0, 0, 0, 0, 0] }, down: { ...DAY_ZONE.model.down, weekday: [0, 0, 0, 0, 0, 0, 0] } };
  const z = dayZoneForecast(bars, f.now), z0 = dayZoneForecast(bars, f.now, { model: flat });
  assert.ok(Math.abs(Math.log(z.upLog / z0.upLog) - DAY_ZONE.model.up.weekday[2]) < 1e-12);
  assert.ok(Math.abs(Math.log(z.downLog / z0.downLog) - DAY_ZONE.model.down.weekday[2]) < 1e-12);
});

test('an unfinished hour never counts toward today\'s volume so far', () => {
  const f = fixture.BTC;
  const z = dayZoneForecast(toBars(f.bars), Date.parse('2026-09-30T02:59:00Z'));
  assert.equal(z.volumeSoFar.throughHourUtc, 1);
  assert.equal(dayZoneForecast(toBars(f.bars), Date.parse('2026-09-30T00:30:00Z')).volumeSoFar, null);
});

test('the last completed hour\'s volume is read against the same UTC hour over the 30 days before (low-side busy gate)', () => {
  const f = fixture.BTC;
  const bars = toBars(f.bars);
  const now = Date.parse('2026-09-30T02:59:00Z'), open = Date.parse('2026-09-30T00:00:00Z');
  const z = dayZoneForecast(bars, now);
  assert.equal(z.lastHour.throughHourUtc, 1);
  assert.equal(z.volumeNorms.length, 24);
  const atOpen = dayZoneForecast(bars.filter(b => b.t <= open), open);
  assert.deepEqual(z.volumeNorms, atOpen.volumeNorms, 'all 24 volume baselines are known at midnight');
  // By hand: hour 01:00's quote volume today over the median of hour 01:00 on the 30 complete days before.
  const byT = new Map(bars.map(b => [b.t, b]));
  const prior = [];
  for (let d = 1; prior.length < 30; d++) {
    const day = open - d * 86400e3;
    if ([...Array(24).keys()].every(h => byT.has(day + h * 3600e3))) prior.push(byT.get(day + 3600e3).qv);
  }
  prior.sort((a, b) => a - b);
  const med = (prior[14] + prior[15]) / 2;
  assert.ok(Math.abs(z.volumeNorms[1].hour / med - 1) < 1e-12);
  assert.ok(Math.abs(z.lastHour.ratio - byT.get(open + 3600e3).qv / med) < 1e-9 * z.lastHour.ratio, `${z.lastHour.ratio}`);
  assert.equal(dayZoneForecast(bars, Date.parse('2026-09-30T00:30:00Z')).lastHour, null, 'no completed hour yet today');
});

test('nothing after today\'s open changes the zone', () => {
  const f = fixture.BTC;
  const bars = toBars(f.bars);
  const base = dayZoneForecast(bars, f.now);
  const open = Date.parse('2026-09-30T00:00:00Z');
  const later = bars.filter(b => b.t <= open).concat(
    [1, 2, 3].map(k => ({ t: open + k * 3600e3, o: 1, h: 1e9, l: 1e-9, c: 1 })));
  const z = dayZoneForecast(later, f.now);
  assert.equal(z.upLog, base.upLog);
  assert.equal(z.downLog, base.downLog);
});

test('no zone without today\'s 00:00 bar or without 60 complete days', () => {
  const f = fixture.BTC;
  const bars = toBars(f.bars);
  assert.equal(dayZoneForecast(bars.filter(b => b.t !== Date.parse('2026-09-30T00:00:00Z')), f.now), null);
  assert.equal(dayZoneForecast(bars.filter(b => b.t >= Date.parse('2026-08-15T00:00:00Z')), f.now), null);
});

test('a coin Binance spot cannot cover falls back to Hyperliquid; a coin neither covers is reported missing', async () => {
  const f = fixture.HBAR;
  const bars = toBars(f.bars);
  const calls = [];
  const out = await buildDayZones(f.now, {
    symbols: ['BTC', 'HYPE', 'ARB'],
    binance: async (s) => { calls.push(['binance', s]); return s === 'BTC' ? bars : bars.slice(-200); },
    hyperliquid: async (s) => { calls.push(['hyperliquid', s]); if (s === 'ARB') throw new Error('HTTP 500'); return bars; }
  });
  assert.equal(out.bySymbol.BTC.source, 'binance-spot');
  assert.equal(out.bySymbol.HYPE.source, 'hyperliquid-perp');
  assert.deepEqual(out.missing, ['ARB']);
  assert.ok(!calls.some(c => c[0] === 'hyperliquid' && c[1] === 'BTC'), 'Hyperliquid is only the fallback');
  assert.equal(out.date, '2026-09-30');
  assert.equal(out.refHourUtc, 0);
});

test('phone entry-distance counts match the five-minute replay for both UTC periods', async () => {
  const { dayZoneNotification } = await import('./worker.js');
  const results = JSON.parse(readFileSync(new URL('./docs/research-2026-12-07-near-low/results/five-minute-2025.json', import.meta.url)));
  for (const stage of ['near', 'at', 'lower']) {
    for (const [period, minutesLeft] of [['before18', 365], ['after18', 360]]) {
      const row = results.byStage[stage][period];
      const event = { symbol: 'BTC', side: 'bottom', price: 99, level: 99, dayLow: 98.9, source: 'binance-spot',
        stage, minutesLeft, checkedAt: '2026-10-02T18:00:00Z', movePct: -2, dayRatio: 2, hourRatio: 1 };
      assert.ok(dayZoneNotification([event]).message.includes(`(${row.within1Count}/${row.n})`));
      assert.ok(!dayZoneNotification([{ ...event, symbol: 'HYPE' }]).message.includes('2025'));
      assert.ok(!dayZoneNotification([{ ...event, source: 'hyperliquid-perp' }]).message.includes('2025'));
    }
  }
});

test('NEAR is built by default with the eight favorites (Kwame 2026-12-07: "add NEAR to the alerts too")', async () => {
  const f = fixture.BTC;
  const bars = toBars(f.bars);
  const asked = [];
  const out = await buildDayZones(f.now, { binance: async (s) => { asked.push(s); return bars; }, hyperliquid: async () => bars });
  assert.deepEqual(asked.sort(), ['ARB', 'BTC', 'ETH', 'HBAR', 'HYPE', 'NEAR', 'SOL', 'XLM', 'XRP']);
  assert.equal(out.bySymbol.NEAR.source, 'binance-spot');
});
