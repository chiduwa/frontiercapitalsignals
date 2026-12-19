// Setups building (lab E063): stages one close at a time, the December 2026 readings Codex published, and the data step.
// Full-history parity with the lab detector was checked separately on 14 coins (1,245 firings, 0 differences).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SETUPS, SETUP_COINS, structureAt, endedToday, tightBase, readCoin, setupRecord, setupLines, setupSection, loadBars } from './scripts/setups.mjs';

const DAY = 86_400_000, T0 = Date.parse('2026-06-01T00:00:00Z');
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a / b - 1) < tol, `${a} vs ${b}`);
const fmt = (x) => String(+x.toPrecision(6));
const line = (a, b, n) => Array.from({ length: n }, (_, i) => a + (b - a) * (i + 1) / n);
// up to 150, down to 100 (first low), up to 120 (neckline), down to 101 (second low)
const STEM = [100, ...line(100, 150, 60), ...line(150, 100, 30), ...line(100, 120, 8), ...line(120, 101, 8)];
const bars = (c, t0 = T0, qv = 1e6) => c.map((x, i) => ({ t: t0 + i * DAY, c: x, qv: Array.isArray(qv) ? qv[i] : qv }));
const st = (...more) => structureAt([...STEM, ...more]);

test('a double bottom moves through shape, early, low confirmed and complete, one close at a time', () => {
  const s = st(); assert.deepEqual([s.kind, s.stage, s.first.p, s.second.p, s.neck, s.fail], ['double bottom', 'shape', 100, 101, 120, 100]);
  near(s.earlyAt, 106.05); near(s.confirmAt, 111.1); assert.equal(s.measured, 140);
  assert.equal(st(106).stage, 'shape');                       // 4.95% above the low
  assert.equal(st(106, 106.1).stage, 'early');
  assert.equal(st(106.1, 104).stage, 'early');                // stays early after a pullback that makes no new low
  assert.equal(st(106.1, 111).stage, 'early');
  assert.equal(st(106.1, 111.2).stage, 'low confirmed');
  assert.equal(st(106.1, 111.2, 120).stage, 'low confirmed'); // at the neckline is not above it
  assert.equal(st(106.1, 111.2, 120.01).stage, 'complete');
});

test('one big close can pass several stages: all carry the same date, so it is no early warning', () => {
  const s = st(121), n = STEM.length;
  assert.deepEqual([s.stage, s.early, s.confirmed, s.complete], ['complete', n, n, n]);
});

test('a completed setup is shown for 7 days, then dropped', () => {
  assert.equal(st(112, 121, ...Array(7).fill(122)).stage, 'complete');
  assert.equal(st(112, 121, ...Array(8).fill(122)), null);
});

test('endings: failed, replaced by a new swing, expired after 60 days; a second low that only moves does not end it', () => {
  const end = (...m) => endedToday([...STEM, ...m]);
  assert.equal(end(106.1, 99.9).why, 'failed');
  const again = st(106.1, 99.9); assert.deepEqual([again.stage, again.second.p, again.fail], ['shape', 99.9, 99.9]);   // levels reassessed
  assert.equal(end(106.1, 100.5), null); assert.equal(st(106.1, 100.5).second.p, 100.5); assert.equal(st(106.1, 100.5).stage, 'shape');
  assert.equal(end(112, 118, 106).why, 'replaced');
  const flat = Array(60).fill(115);
  assert.equal(st(112, ...flat).stage, 'low confirmed'); assert.equal(end(112, ...flat), null);
  assert.equal(st(112, ...flat, 115), null); assert.equal(end(112, ...flat, 115).why, 'expired');
  assert.equal(st(112, ...flat.slice(1), 121).stage, 'complete');       // day 60 still counts
  assert.equal(st(112, ...flat, 121), null);                            // day 61 does not
});

test('lows need to be within 3% and 10 days apart; a higher low is only listed once it has bounced 5%', () => {
  const up = [100, ...line(100, 150, 60), ...line(150, 100, 30), ...line(100, 120, 8)];
  assert.equal(structureAt([...up, ...line(120, 96.9, 8)]), null);      // 3.1% lower
  assert.equal(structureAt([...up, ...line(120, 97.1, 8)]).kind, 'double bottom');
  assert.equal(structureAt([100, ...line(100, 150, 60), ...line(150, 100, 30), 112, 120, 107, 102, 101, 100.5]), null);   // 6 days apart and not 1% higher
  const hl = [...up, ...line(120, 104, 8)];
  assert.equal(structureAt(hl), null);
  const s = structureAt([...hl, 109.3]); assert.deepEqual([s.kind, s.stage, s.fail, s.measured], ['higher low', 'early', 104, 136]);
});

test('December 18, 2026: the readings Codex published, from real closes', () => {
  const F = JSON.parse(readFileSync(new URL('./test-fixtures/setups-2026-12-18.json', import.meta.url), 'utf8')).coins;
  const want = {                                                        // stage, early, confirm, complete, fail, measured, early since
    BTC: ['shape', 46239.9315, 48441.833, 50433.05, 43078.71, 57787.39, null], XRP: ['early', 0.77028, 0.80696, 0.8153, 0.7336, 0.897, '2026-12-18'],
    HBAR: ['early', 0.0466935, 0.048917, 0.05329, 0.04404, 0.06254, '2026-12-17'], DOGE: ['early', 0.0462735, 0.048477, 0.04937, 0.04407, 0.05467, '2026-12-18']
  };
  for (const [coin, w] of Object.entries(want)) {
    const r = readCoin(coin, bars(F[coin].c, F[coin].t0)), s = r.structure;
    assert.deepEqual([r.lastClose, s.kind, s.stage, s.early], ['2026-12-18', 'double bottom', w[0], w[6]], coin);
    [s.earlyAt, s.confirmAt, s.neck, s.fail, s.measured].forEach((x, i) => near(x, w[i + 1]));
  }
  // near misses stay off the list: ETH fell 9.9% and XLM 8.2% (rule 10%), SOL's second low was 4.3% lower (rule 3%)
  for (const coin of ['ETH', 'XLM', 'SOL']) assert.equal(readCoin(coin, bars(F[coin].c, F[coin].t0)).structure, null, coin);
});

test('tight base: completes only on a close above the range AND 1.5x turnover, and needs the coin\'s own quiet range', () => {
  const wild = Array.from({ length: 200 }, (_, i) => 100 + 20 * Math.sin(i / 5)), quiet = Array.from({ length: 30 }, (_, i) => 100 + (i % 3));
  const c = [...wild, ...quiet], q = c.map(() => 1e6), b = tightBase(c, q);
  assert.deepEqual([b.hi, b.lo, b.turnover, b.broke], [102, 100, 1.5e6, null]);
  assert.equal(tightBase([...c, 103], [...q, 1.6e6]).broke, c.length);
  assert.equal(tightBase([...c, 103], [...q, 1.4e6])?.broke ?? null, null);
  assert.equal(tightBase([...c, 102], [...q, 9e6])?.broke ?? null, null);
  assert.equal(tightBase(wild, wild.map(() => 1e6)), null);
  assert.equal(tightBase(quiet, quiet.map(() => 1e6)), null);           // no history to judge against
});

test('record counts confirmed double bottoms from the start date on, and prices 7 days after completion', () => {
  const t0 = Date.parse(SETUPS.since + 'T00:00:00Z') - STEM.length * DAY;             // first close after the stem falls on the start date
  const done = bars([...STEM, 112, 121, 122, 122, 122, 122, 122, 122, 123], t0), open = bars([...STEM, 112], t0);
  const gone = bars([...STEM, 112, 118, 106], t0), old = bars([...STEM, 112, 121], t0 - DAY);
  const r = setupRecord({ A: done, B: open, C: gone, D: old });
  assert.deepEqual([r.confirmed, r.complete, r.ended, r.open, r.scored7, r.up7], [3, 1, 1, 1, 1, 1]);
});

test('wording: stages, next levels and the E063 result; no chances, no advice, no promise', () => {
  const reads = [readCoin('BTC', bars(STEM)), readCoin('XRP', bars([...STEM, 106.1])), readCoin('SOL', bars([...STEM, 112, 121])), readCoin('ETH', bars([...STEM, 106.1, 99.9]))];
  const text = setupLines(reads, setupRecord({}), fmt, ['ZEC']).join('\n');
  assert.match(text, /^BTC double bottom: SHAPE ONLY, lows 100 \(\d\d-\d\d\), 101 \(\d\d-\d\d\)\. Next: early 106\.05, low confirmed 111\.1, complete above 120, ends below 100\. Then 140 \(measured\), 150 \(\d\d-\d\d high\)\.$/m);
  assert.match(text, /^XRP double bottom: EARLY, .* Next: low confirmed 111\.1, complete above 120, ends below 100\./m);
  assert.match(text, /^SOL double bottom: COMPLETE \d\d-\d\d above 120\. Checkpoints 140 \(measured\), 150/m);
  assert.match(text, /^ETH double bottom ended: closed below 100\.$/m);
  assert.match(text, /No reading for ZEC\./); assert.match(text, /a map, not a forecast: 0 of 11/);
  assert.doesNotMatch(text, /%|chance|probab|odds|bullish|buy|sell|will |resistance|—|undefined|null/i);
  assert.doesNotMatch(text, /NaN/);
  assert.match(setupLines([readCoin('BTC', bars(Array.from({ length: 200 }, (_, i) => 100 * Math.exp((i / 200) ** 2))))], null, fmt).join('\n'), /None building\./);
  assert.match(setupLines([], null, fmt, SETUP_COINS).join('\n'), /No reading today\./);
});

test('data: pages back to listing, rejects gaps and stale bars, and a slow or broken coin never blocks the section', async () => {
  const now = Date.parse('2026-12-20T00:08:00Z'), last = Date.parse('2026-12-20T00:00:00Z'), calls = [];
  const N = 1500, bar = (t) => [t, 1, 1, 1, 100 + (t / DAY) % 5, 1, t + DAY - 1, 1e6];
  const good = async (url) => { calls.push(url); const u = new URL(url), end = +(u.searchParams.get('endTime') || last), e = Math.floor(end / DAY) * DAY, first = last - N * DAY;
    const out = []; for (let t = e; t >= first && out.length < 1000; t -= DAY) out.unshift(bar(t)); return out; };
  const b = await loadBars('BTC', good, now);
  assert.equal(b.length, N); assert.equal(new Date(b.at(-1).t).toISOString().slice(0, 10), '2026-12-19'); assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('https://data-api.binance.vision/')); await loadBars('HYPE', good, now); assert.ok(calls.at(-1).startsWith('https://fapi.binance.com/'));
  await assert.rejects(loadBars('BTC', async (u) => (await good(u)).filter((x) => x[0] !== last - 9 * DAY), now), /incomplete daily history/);
  await assert.rejects(loadBars('BTC', async (u) => (await good(u)).filter((x) => x[0] < last - DAY), now), /not up to the close/);
  const x = await setupSection({ now, fmt, budgetMs: 80, fetchJson: (u) => (u.includes('=SOL') ? new Promise(() => {}) : u.includes('=ETH') ? Promise.reject(new Error('HTTP 451')) : good(u)) });
  assert.deepEqual(x.missing, ['ETH', 'SOL']); assert.equal(x.reads.length, SETUP_COINS.length - 2); assert.match(x.lines.join('\n'), /No reading for ETH, SOL\./);
});
