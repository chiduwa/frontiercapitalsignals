// Swing turns (L33): the JS port of E020's zigzag against the Python, the push decision and the wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { zigzag, evaluateSwing, swingCheck, formatSwings } from './scripts/swing-turns.mjs';

const DAY = 86_400_000;
const tuple = (turns) => turns.map((t) => [t.at, t.state, t.pivotAt, t.pivot]);
const days = (n, end = '2026-12-05') => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${end}T00:00:00Z`) - (n - 1 - i) * DAY).toISOString().slice(0, 10));

test('zigzag matches E020 zigzag_pivots: the documented fixture at 20%', () => {
  const { turns } = zigzag([100, 95, 85, 106.25, 85, 86, 106.25, 120, 96.0001, 96], { down: 80, base: 100 });
  assert.deepEqual(tuple(turns), [[3, 1, 2, 85], [4, 0, 3, 106.25], [6, 1, 4, 85], [9, 0, 7, 120]]);
});

test('zigzag matches the Python turn for turn on real daily histories (E037 closes)', () => {
  const fx = JSON.parse(readFileSync(new URL('./test-fixtures/swing-turns-e020.json', import.meta.url), 'utf8'));
  for (const [coin, s] of Object.entries(fx.series)) {
    assert.deepEqual(tuple(zigzag(s.closes).turns), s.turns, coin);
    assert.ok(s.turns.length > 30, coin);
  }
});

test('the 15% edge is exact: 85 after 100 confirms a fall, 85.01 does not; 100 after 85 confirms a rise', () => {
  assert.deepEqual(tuple(zigzag([100, 85]).turns), [[1, 0, 0, 100]]);
  assert.deepEqual(tuple(zigzag([0.01, 0.0085, 0.01]).turns), [[1, 0, 0, 0.01], [2, 1, 1, 0.0085]]);
  assert.deepEqual(zigzag([0.01, 0.00850001]).turns, []);
  assert.deepEqual(zigzag([100, 85.01]).turns, []);
  assert.deepEqual(tuple(zigzag([100, 85, 100]).turns), [[1, 0, 0, 100], [2, 1, 1, 85]]);
  assert.deepEqual(tuple(zigzag([100, 85, 99.99]).turns), [[1, 0, 0, 100]]);
});

// 70 quiet days around 100, a high of 120, then a slide that crosses 15% on the last day
function slide(lastClose) {
  const c = Array.from({ length: 60 }, (_, i) => 100 + (i % 3));
  c.push(110, 120, 118, 115, 112, 110, 108, 106, 104, lastClose);
  return { key: 'SOLUSDT', label: 'SOL', dates: days(c.length), closes: c };
}

test('a turn confirmed at the latest close is pushed once, with its pivot', () => {
  const s = slide(101.9);                       // 101.9 <= 120 * 0.85 = 102
  const r = evaluateSwing(s, undefined);
  assert.equal(r.turn.phase, 'falling');
  assert.equal(r.turn.pivot, 120);
  assert.equal(r.turn.pivotDate, s.dates[61]);
  assert.equal(r.turn.date, '2026-12-05');
  assert.equal(r.mem.state, 0);
  // the next run on the same close: nothing new
  const again = evaluateSwing(s, r.mem);
  assert.equal(again.turn, null);
  assert.deepEqual(again.mem, r.mem);
});

test('no turn at the latest close: no push on a first run', () => {
  const r = evaluateSwing(slide(103), undefined);
  assert.equal(r.turn, null);
  assert.equal(r.mem.state, 1);                 // still in the rise that started from the quiet range
});

test('a turn missed by an outage is still pushed; the same state as remembered is not', () => {
  const s = slide(101.9);
  s.closes.push(100); s.dates = days(s.closes.length, '2026-12-06');
  const prevRising = { date: s.dates.at(-3), state: 1 };
  const r = evaluateSwing(s, prevRising);
  assert.equal(r.turn.phase, 'falling');
  assert.equal(r.turn.date, s.dates.at(-2));
  assert.equal(r.turn.lastDate, s.dates.at(-1));
  const prevFalling = { date: s.dates.at(-3), state: 0 };
  assert.equal(evaluateSwing(s, prevFalling).turn, null);
});

test('short or broken series are refused; a gap keeps only the run after it', () => {
  assert.equal(evaluateSwing({ key: 'X', label: 'X', dates: days(10), closes: Array(10).fill(1) }, undefined), null);
  const s = slide(101.9);
  s.dates = [...s.dates.slice(0, 5).map((d) => d.replace('2026-', '2025-')), ...s.dates.slice(5)];
  const r = evaluateSwing(s, undefined);
  assert.equal(r.turn.phase, 'falling');       // 65 consecutive days still enough
});

test('wording: the L33 pattern, the tested record, no direction, no em dash', () => {
  const r = evaluateSwing(slide(101.9), undefined);
  const n = formatSwings([r.turn], { SOLUSDT: r.mem, XLMUSDT: { state: 1 } });
  assert.equal(n.title, 'SOL: falling phase confirmed (15% swing)');
  assert.match(n.message, /^SOL: falling phase confirmed\. Close 101\.90 on 12-05 is 15\.1% below the 11-27 high of 120\.00\./);
  assert.match(n.message, /median 59% of the fall already done/);
  assert.match(n.message, /0 of 9/);
  assert.match(n.message, /not a call on direction/);
  assert.match(n.message, /Now: falling SOL; rising XLM\./);
  assert.ok(!/—/.test(n.message + n.title));
  const up = formatSwings([{ ...r.turn, phase: 'rising', movePct: 17.8, pivot: 0.2390, pivotDate: '2026-11-21', close: 0.2815, label: 'XLM', sym: 'XLMUSDT', prior: null }]);
  assert.match(up.message, /XLM: rising phase confirmed\. Close 0\.2815 on 12-05 is 17\.8% above the 11-21 low of 0\.2390, now the cycle low\./);
  assert.ok(!/median 59%/.test(up.message));
  const two = formatSwings([r.turn, { ...r.turn, label: 'XLM', sym: 'XLMUSDT', phase: 'rising' }]);
  assert.equal(two.title, 'Swing turns: SOL falling, XLM rising');
});

test('swingCheck fetches only coins not yet checked for yesterday', async () => {
  const now = Date.parse('2026-12-06T00:14:00Z');
  const s = slide(101.9), urls = [];
  const kl = s.closes.map((c, i) => { const o = Date.parse(`${s.dates[i]}T00:00:00Z`); return [o, '0', '0', '0', String(c), '0', o + DAY - 1, '0']; });
  const fetchJson = async (u) => { urls.push(u); return kl; };
  const r = await swingCheck({ fetchJson, prev: { BTCUSDT: { date: '2026-12-05', state: 1 } }, now, syms: ['BTCUSDT', 'SOLUSDT'] });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /symbol=SOLUSDT&interval=1d/);
  assert.equal(r.events.length, 1);
  assert.equal(r.swing.SOLUSDT.state, 0);
  assert.equal(r.swing.BTCUSDT.state, 1);
  const bad = await swingCheck({ fetchJson: async () => { throw new Error('boom'); }, prev: {}, now, syms: ['SOLUSDT'] });
  assert.equal(bad.events.length, 0);
  assert.match(bad.errors[0], /SOLUSDT boom/);
});

test('typical phase (L46 b): the coin\'s own median completed phase, as a checkpoint with n', () => {
  // five 30% rises and five 20% falls, then a fresh 20% rise from the last low
  const closes = [];
  let p = 100;
  const walk = (to, steps) => { const r = Math.pow(to / p, 1 / steps); for (let i = 0; i < steps; i++) { p *= r; closes.push(p); } };
  closes.push(p);
  for (let k = 0; k < 5; k++) { walk(p * 1.3, 8); walk(p * 0.8, 8); }   // the first rise starts the series: cut off, not counted
  walk(p * 0.99, 10);              // drift sideways so the series is long enough
  walk(p * 1.2, 6);                // the new rise: +20% from the low, confirmed on its last close
  const s = { key: 'HBARUSDT', label: 'HBAR', dates: days(closes.length), closes };
  const r = evaluateSwing(s, undefined);
  assert.equal(r.turn.phase, 'rising');
  assert.ok(r.turn.typical, 'typical present');
  assert.ok(Math.abs(r.turn.typical.medianPct - 30) < 0.5, String(r.turn.typical.medianPct));
  assert.ok(r.turn.typical.n >= 4);
  const n = formatSwings([r.turn]);
  assert.match(n.message, /Typical rising phase on HBAR: \+30% from low to high \(median of 4 since \d{4}-\d{2}\), about [\d.]+ from this low\. This one is \+\d+\.\d% so far; 0 of 4 past rises ended no higher than that\./);
  assert.match(n.message, /a distance checkpoint, not resistance or support: about half of moves stop before it \(lab E062\)/);
  assert.ok(!/—/.test(n.message));
  // fewer than four completed phases: no line
  const short = evaluateSwing(slide(101.9), undefined);
  assert.equal(short.turn.typical, null);
  assert.ok(!/Typical/.test(formatSwings([short.turn]).message));
});
