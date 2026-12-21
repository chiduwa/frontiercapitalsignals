// Setups building (lab E063): stages one close at a time, the December 2026 readings Codex published, and the data step.
// Full-history parity with the lab detector was checked separately on 14 coins (1,245 firings, 0 differences).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SETUPS, SETUP_COINS, structureAt, endedToday, tightBase, readCoin, setupRecord, setupRows, setupLines, setupSection, loadBars, buildSetups, STAGES, SETUPS_BLOCK } from './scripts/setups.mjs';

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

test('rows: each stage lists the closes still to come, in order, and what ends it', () => {
  const rows = (extra) => setupRows([readCoin('BTC', bars([...STEM, ...extra]))]);
  assert.deepEqual(rows([]).map((r) => [r.stage, r.kind, r.isNew, r.steps.map((x) => [x.name, +x.price.toFixed(2)]), r.ends]),
    [['shape', 'double bottom', true, [['early', 106.05], ['low confirmed', 111.1], ['complete', 120]], 100]]);
  const early = rows([106.1])[0];
  assert.deepEqual([early.stage, early.isNew, early.steps.map((x) => x.name), early.ends], ['early', true, ['low confirmed', 'complete'], 100]);
  assert.equal(rows([106.1, 106.2])[0].isNew, false);
  const ok = rows([106.1, 112])[0]; assert.deepEqual([ok.stage, ok.isNew, ok.steps], ['low confirmed', true, [{ name: 'complete', price: 120 }]]);
  const done = rows([112, 121])[0];                                              // the nearer of the past high (150) and the measured move (140)
  assert.deepEqual([done.stage, done.isNew, done.steps, done.ends], ['complete', true, [{ name: 'measured move', price: 140 }], null]);
  assert.deepEqual(rows([106.1, 99.9]).filter((r) => r.stage === 'ended').map((r) => [r.why, r.ends, r.steps.length]), [['failed', 100, 0]]);
  // a high between the lows that sits under the 10% price is passed by the same close: one step, not two in the wrong order
  const low = { coin: 'X', lastClose: '2026-12-20', close: 107, base: null, ended: null, structure: { stage: 'early', kind: 'higher low', earlyAt: 105, confirmAt: 110, neck: 109, fail: 100, early: '2026-12-19', measured: 118, next: null } };
  assert.deepEqual(setupRows([low])[0].steps, [{ name: 'complete', price: 110 }]);
  assert.deepEqual(setupRows([{ ...low, structure: { ...low.structure, stage: 'shape' } }])[0].steps.map((x) => x.name), ['early', 'low confirmed']);
});

test('wording: stage, next step, end; the chance only when the caller has one, and never a promise', () => {
  const reads = [readCoin('BTC', bars(STEM)), readCoin('XRP', bars([...STEM, 106.1])), readCoin('SOL', bars([...STEM, 112, 121])), readCoin('ETH', bars([...STEM, 106.1, 99.9]))];
  const rows = setupRows(reads), text = setupLines(rows, fmt, (coin, price) => (coin === 'BTC' ? NaN : price > 115 ? 0.004 : 0.256)).join('\n');
  assert.equal(text.split('\n')[0], 'SOL complete (new). Next measured move 140.');
  assert.match(text, /^XRP early \(new\)\. Low confirmed at 111\.1 \(26%\), completes above 120 \(under 1%\)\. Ends below 100\.$/m);
  assert.match(text, /^BTC shape \(new\)\. Early at 106\.05, low confirmed at 111\.1, completes above 120\. Ends below 100\.$/m);
  assert.match(text, /^ETH ended: closed below 100\.$/m);
  assert.doesNotMatch(text, /bullish|buy|sell|will |target|—|undefined|null|NaN/i);
  const base = { coin: 'ARB', stage: 'base', kind: 'tight base', isNew: false, day: null, steps: [{ name: 'complete', price: 0.12 }], ends: null, turnover: 7.9e6 };
  assert.deepEqual(setupLines([base, { ...base, stage: 'complete', day: '2026-12-19', steps: [] }], fmt), ['ARB tight base. Completes above 0.12 with $7.9M+ traded that day.', 'ARB tight base complete since Dec 19.']);
  assert.deepEqual(setupLines([], fmt), []);
  assert.deepEqual(STAGES.map((x) => x[0]), ['Shape', 'Early', 'Low confirmed', 'Complete', 'Tight base', 'Ends']);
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
  assert.deepEqual(x.missing, ['ETH', 'SOL']); assert.equal(x.reads.length, SETUP_COINS.length - 2); assert.equal(x.lines.length, x.rows.length);
  const seen = [], y = await setupSection({ now, fmt, coins: ['BTC'], fetchJson: good, chanceFrom: (closes) => { seen.push(closes.length); throw new Error('no scale'); } });
  assert.deepEqual(y.missing, []); assert.ok(y.lines.every((l) => !/%|NaN/.test(l)));           // a chance that cannot be worked out is left out
});

test('site block: one read a day per coin, missing coins are retried, HYPE falls back to Hyperliquid over the same dates', async () => {
  const now = Date.parse('2026-12-21T00:50:00Z'), day0 = Date.parse('2026-12-21T00:00:00Z'); let asked = [];
  const bar = (t) => [t, 1, 1, 1, 100 + (t / DAY) % 5, 1, t + DAY - 1, 1e6];
  const good = async (url) => { const u = new URL(url), coin = u.searchParams.get('symbol'); asked.push(coin); if (coin === 'HYPEUSDT') throw new Error('HTTP 451'); return Array.from({ length: 400 }, (_, i) => bar(day0 - (399 - i) * DAY)); };
  const hl = async (coin, from) => { asked.push(`hl:${coin}:${new Date(from).toISOString().slice(0, 10)}`); return Array.from({ length: 300 }, (_, i) => day0 - (299 - i) * DAY).map((t) => ({ t, c: 100 + (t / DAY) % 5, qv: 1e6, T: t + DAY - 1 })); };
  const coins = ['BTC', 'ETH', 'HYPE'], opt = { fetchJson: good, hyperliquid: hl, coins, log: () => {} };
  const one = await buildSetups(now, { ...opt, fetchJson: (u) => (u.includes('ETH') ? Promise.reject(new Error('HTTP 500')) : good(u)) });
  assert.deepEqual([one.version, one.asOf, one.coins, one.missing], [SETUPS_BLOCK, '2026-12-20', ['BTC', 'HYPE'], ['ETH']]);
  assert.ok(asked.includes('hl:HYPE:2025-05-30'));
  asked = []; const two = await buildSetups(now + 36e5, { ...opt, previous: one });
  assert.deepEqual([asked, two.coins, two.missing], [['ETHUSDT'], coins, []]);
  asked = []; const three = await buildSetups(now + 72e5, { ...opt, previous: two });
  assert.deepEqual([asked, three], [[], two]);
  asked = []; await buildSetups(now + DAY, { ...opt, previous: two, log: () => {} }); assert.ok(asked.includes('BTCUSDT'));     // a new close: read again
  const kept = { ...one, rows: [{ coin: 'BTC', stage: 'early', steps: [] }, { coin: 'ETH', stage: 'early', steps: [] }] };       // ETH was missing, so its old row must not survive
  assert.equal((await buildSetups(now, { ...opt, previous: kept })).rows.filter((r) => r.coin === 'ETH' && r.steps.length === 0 && r.stage === 'early').length, 0);
});
