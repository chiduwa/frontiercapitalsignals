// Consolidation and calm-creep watch (lab E052, DECISIONS L41 b and c): squeeze boxes, breaks, the creep rule, scoring,
// wording, the paper record, and the job step on a simulated market. Parity with the lab's research code on 8 years of
// hourly data was checked separately (1,925 squeezes and breaks, 446 creeps, 0 mismatches; lab E052 README).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CW, quantileSorted, boxWidths, squeezeThresholds, logReturns, creepAt, creepOutcome, stepCoin, creepAlert, paperResult,
  runConsolidationStep
} from './scripts/consolidation-watch.mjs';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const SMALL = Object.freeze({ ...CW, coins: ['AAA'], K: 200, cacheHours: 900, walkHours: 600, REF: 100, MINREF: 80, fillGapMs: 0 });

// Deterministic market: close path from per-bar log returns; each bar spans its open/close plus `pad` either side.
function series(rets, { pad = () => 0.004, start = T0, p0 = 100 } = {}) {
  const out = []; let c = p0;
  rets.forEach((r, i) => {
    const o = c; c = o * Math.exp(r);
    const w = pad(i);
    out.push({ openTime: start + i * HOUR, open: o, close: c, high: Math.max(o, c) * (1 + w), low: Math.min(o, c) * (1 - w) });
  });
  return out;
}
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };

test('quantile: linear interpolation as pandas; sliding thresholds equal a fresh sort', () => {
  assert.equal(quantileSorted([1, 2, 3, 4, 5], 0.1), 1.4);
  assert.equal(quantileSorted([7], 0.1), 7);
  assert.ok(Number.isNaN(quantileSorted([], 0.1)));
  seed = 7;
  const bars = series(Array.from({ length: 500 }, () => 0.01 * rnd()), { pad: () => 0.002 + 0.006 * (rnd() + 0.5) });
  const W = boxWidths(bars, 24);
  assert.ok(Number.isNaN(W[22]) && W[23] > 0);
  const q = squeezeThresholds(W, 300, 499, SMALL);
  for (const i of [300, 377, 499]) {
    const ref = Array.from(W.slice(i - 200, i)).filter(Number.isFinite).sort((a, b) => a - b);
    assert.ok(Math.abs(q.get(i) - quantileSorted(ref, 0.1)) < 1e-15);
  }
});

test('squeeze: a tight box after wide hours is an event; the first close outside is the break; no new event until it ends', () => {
  seed = 11;
  const rets = [...Array.from({ length: 300 }, () => 0.012 * rnd()), ...Array(40).fill(0), 0.02, ...Array(30).fill(0)];
  const bars = series(rets, { pad: (i) => (i >= 300 && i < 340 ? 0.0003 : 0.006) });
  const ev = stepCoin(bars, 230, {}, SMALL);
  // (random hours make their own 10th-percentile boxes too; the tight stretch is the one under test)
  const sq = ev.filter((e) => e.kind === 'squeeze' && e.index >= 300 && e.index < 340);
  assert.equal(sq.length, 1);
  assert.ok(sq[0].index > 300 && sq[0].index < 340);
  const i = sq[0].index;
  assert.equal(sq[0].event.top, Math.max(...bars.slice(i - 23, i + 1).map((b) => b.high)));
  const br = ev.filter((e) => e.kind === 'break' && e.event.at === sq[0].at);
  assert.equal(br.length, 1);
  assert.equal(br[0].index, 340);
  assert.equal(br[0].dir, 1);
  // every event before it ended (break or no-break) before the next one began
  const ends = ev.filter((e) => e.kind !== 'creep');
  for (let k = 1; k < ends.length; k++) if (ends[k].kind === 'squeeze') assert.notEqual(ends[k - 1].kind, 'squeeze');
  // replaying hour by hour gives the same events as one pass
  const m = {}; const step = [];
  step.push(...stepCoin(bars.slice(0, 320), 230, m, SMALL));
  for (let k = 320; k < bars.length; k++) step.push(...stepCoin(bars.slice(0, k + 1), k, m, SMALL));
  assert.deepEqual(step.filter((e) => e.kind !== 'creep').map((e) => `${e.kind}@${e.at}`), ev.filter((e) => e.kind !== 'creep').map((e) => `${e.kind}@${e.at}`));
});

test('squeeze: no close outside within 120 hours ends the event as a no-break', () => {
  seed = 13;
  const rets = [...Array.from({ length: 300 }, () => 0.012 * rnd()), ...Array(200).fill(0)];
  const bars = series(rets, { pad: (i) => (i >= 300 ? 0.0003 : 0.006) });
  const ev = stepCoin(bars, 230, {}, SMALL);
  const sq = ev.find((e) => e.kind === 'squeeze' && e.index >= 300), nb = ev.find((e) => e.kind === 'nobreak' && e.event.at === sq?.at);
  assert.ok(sq && nb);
  assert.equal(Date.parse(nb.at) - Date.parse(sq.at), 120 * HOUR);
  assert.equal(ev.filter((e) => e.kind === 'squeeze' && e.index >= 300).length, 1);   // still tight, but never after a non-squeeze bar
});

// A calm day, then a steady rise: 24 hours of +0.3% after 24 calm hours, on a market swinging 0.5% an hour.
function creepRets() {
  const swing = Array.from({ length: 150 }, (_, i) => (i % 2 ? 0.005 : -0.005));
  const calm = Array.from({ length: 24 }, (_, i) => (i % 2 ? 0.001 : -0.001));
  return [...swing, ...calm, ...Array(24).fill(0.003)];
}

test('creep: calm day, steady move of 1.5+ normal days, no hour above a third; declustered 48 hours', () => {
  const bars = series([...creepRets(), ...Array(30).fill(0)]);
  const r = logReturns(bars);
  const i = 150 + 24 + 24 - 1;
  const c = creepAt(r, i, SMALL);
  assert.equal(c.calm, true);
  assert.equal(c.dir, 1);
  assert.ok(Math.abs(c.R - 24 * 0.003) < 1e-12);
  // 23 rising hours already qualify (one calm hour in the window): the first qualifying hour is the event
  // the rule already holds part-way up (half the window rising after a calm stretch): the first qualifying hour is the event
  const first = Array.from({ length: bars.length }, (_, k) => k).find((k) => creepAt(r, k, SMALL)?.calm);
  assert.ok(first > 174 && first < i);
  assert.equal(creepAt(r, 176, SMALL).calm, false);             // 3 rising hours are not 1.5 normal days
  // one hour carrying the move fails the "no hour above a third" test
  const lumpy = creepRets(); lumpy[lumpy.length - 1] = 0.04;
  assert.equal(creepAt(logReturns(series(lumpy)), i, SMALL).calm, false);
  // a choppy day before it fails the calm prefix
  const choppy = creepRets(); for (let k = 150; k < 174; k++) choppy[k] = k % 2 ? 0.006 : -0.006;
  assert.equal(creepAt(logReturns(series(choppy)), i, SMALL).calm, false);
  const ev = stepCoin(bars, 140, {}, SMALL).filter((e) => e.kind === 'creep');
  assert.deepEqual(ev.map((e) => e.index), [first]);            // the next hours also qualify; 48-hour declustering keeps one
});

test('creep outcome: a 3-sigma hour with the creep, against it, and which came first', () => {
  const rets = [...creepRets(), ...Array(30).fill(0)];
  const i = 197;
  const bars = series(rets, { pad: (k) => (k > i ? 0.0005 : 0.004) });
  const sigma = creepAt(logReturns(bars), i, SMALL).sigma;
  assert.deepEqual(creepOutcome(bars, i, sigma, 1, SMALL), { withHit: false, againstHit: false, first: null });
  bars[i + 5].high = bars[i + 5].open * Math.exp(3.2 * sigma);
  bars[i + 9].low = bars[i + 9].open * Math.exp(-3.5 * sigma);
  assert.deepEqual(creepOutcome(bars, i, sigma, 1, SMALL), { withHit: true, againstHit: true, first: 'with' });
  assert.deepEqual(creepOutcome(bars, i, sigma, -1, SMALL), { withHit: true, againstHit: true, first: 'against' });
  assert.equal(creepOutcome(bars.slice(0, i + 10), i, sigma, 1, SMALL), null);   // not 24 hours on yet
});

test('creep push: plain, size not direction, the 2026 figure and the live record; ASCII title', () => {
  const a = creepAlert('XLM', { at: '2026-12-09T13:00:00.000Z', dir: -1, creepPct: 6.12, sigma: 0.009 }, { n: 7, withHits: 3, againstHits: 2 });
  assert.equal(a.title, 'XLM calm creep: -6.1% in 24h');
  assert.match(a.message, /XLM fell 6\.1% in the 24 hours to 14:00 UTC/);
  assert.match(a.message, /39% of the time, against 28%/);
  assert.match(a.message, /In 2026 the gap has nearly closed: 30% against 30%/);
  assert.match(a.message, /about 2\.7% from an hour's open/);
  assert.match(a.message, /3 of 7 creeps/);
  assert.match(a.message, /Size, not direction/);
  assert.doesNotMatch(a.message, /—|–/);
  assert.match(creepAlert('BTC', { at: '2026-12-09T13:00:00.000Z', dir: 1, creepPct: 5, sigma: 0.005 }, null).message, /no creeps scored yet/);
});

test('paper result: signal-close net after 0.13%, quoted net after two taker fees; short side signed', () => {
  const r = paperResult({ dir: 1, signalClose: 100, exitClose: 101, entryPx: 100.02, exitPx: 100.98 });
  assert.ok(Math.abs(r.research - (Math.log(1.01) - 0.0013)) < 1e-12);
  assert.ok(Math.abs(r.quoted - (Math.log(100.98 / 100.02) - 0.001)) < 1e-12);
  assert.equal(r.quotedFunded, null, 'no funding read, no funded figure');
  assert.ok(Math.abs(paperResult({ dir: 1, signalClose: 100, exitClose: 101, entryPx: 100.02, exitPx: 100.98, funding: -0.0003 }).quotedFunded - (r.quoted - 0.0003)) < 1e-12);
  const s = paperResult({ dir: -1, signalClose: 100, exitClose: 99, entryPx: null, exitPx: 99 });
  assert.ok(Math.abs(s.research - (Math.log(100 / 99) - 0.0013)) < 1e-12);
  assert.equal(s.quoted, null);
});

// The job step against a fake Binance: klines served up to `now`, book quotes on request.
function fakeVenue(bars, quotes) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/bookTicker')) {
      quotes.push(url);
      const c = bars.filter((b) => b.openTime + HOUR <= fakeVenue.now).at(-1).close;
      return { bidPrice: String(c * 0.9999), askPrice: String(c * 1.0001), time: fakeVenue.now };
    }
    if (u.pathname.endsWith('/fundingRate')) {
      const a = Number(u.searchParams.get('startTime')), b = Number(u.searchParams.get('endTime')), out = [];
      for (let t = Math.ceil(a / (8 * HOUR)) * 8 * HOUR; t <= b; t += 8 * HOUR) out.push({ fundingTime: t, fundingRate: '0.0001' });
      return out;
    }
    const limit = Number(u.searchParams.get('limit')), end = u.searchParams.get('endTime');
    const upto = bars.filter((b) => (end == null || b.openTime <= Number(end)) && b.openTime + HOUR <= fakeVenue.now);
    return upto.slice(-limit).map((b) => [b.openTime, String(b.open), String(b.high), String(b.low), String(b.close), '0', b.openTime + HOUR - 1, '0']);
  };
}

test('job step: history rebuilt silently; a break after the first run is paper-traded with quotes; a fresh creep is pushed and scored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-'));
  try {
    seed = 17;
    // 300 wide hours, a 40-hour squeeze, a break up at 340, flat after, then a calm creep down completing at 452.
    const rets = [...Array.from({ length: 300 }, () => 0.012 * rnd()), ...Array(40).fill(0), 0.02, ...Array(37).fill(0)];
    const swing = Array.from({ length: 50 }, (_, k) => (k % 2 ? 0.005 : -0.005));
    const calm = Array.from({ length: 24 }, (_, k) => (k % 2 ? 0.001 : -0.001));
    const all = [...rets, ...swing, ...calm, ...Array(24).fill(-0.003), ...Array(30).fill(0)];
    const bars = series(all, { pad: (k) => (k >= 300 && k < 340 ? 0.0003 : k > 340 && k < 378 ? 0.001 : 0.004) });
    const creepIdx = 378 + 50 + 24 + 24 - 1;
    const quotes = [], posts = [], logs = [];
    const fetchJson = fakeVenue(bars, quotes);
    const st = {};
    const at = (i, min = 3) => bars[i].openTime + HOUR + min * 60_000;     // the job runs 3 minutes after bar i closes
    const run = (i) => { fakeVenue.now = at(i); return runConsolidationStep({ fetchJson, st, post: async (x) => posts.push(x), dataDir: dir, now: at(i), log: (l) => logs.push(l), P: SMALL }); };

    await run(330);                                   // first run: inside the squeeze, nothing logged or pushed yet
    assert.equal(st.consolidation.m.AAA.open?.top > 0, true);
    assert.equal(posts.length, 0);
    await run(340);                                   // the break closes: paper entry at the ask
    assert.equal(st.consolidation.paperOpen.length, 1);
    const entry = st.consolidation.paperOpen[0];
    assert.equal(entry.dir, 1);
    assert.equal(entry.entryPx, Number((bars[340].close * 1.0001).toString()));
    assert.equal(quotes.length, 1);
    await run(340);                                   // a rerun in the same hour adds nothing
    assert.equal(st.consolidation.paperOpen.length, 1);
    for (let k = 341; k <= 364; k++) await run(k);    // 24 hours later: closed at the bid
    assert.equal(st.consolidation.paperOpen.length, 0);
    assert.equal(st.consolidation.paperRecord.n, 1);
    assert.equal(st.consolidation.paperRecord.quotedN, 1);
    assert.equal(st.consolidation.paperRecord.fundedN, 1);
    const paid = st.consolidation.paperRecord.quotedSum - st.consolidation.paperRecord.fundedSum;
    assert.ok(Math.abs(paid - 0.0003) < 1e-12, 'a long held 24 hours pays three 0.01% fundings');
    for (let k = 365; k <= creepIdx; k++) await run(k);
    assert.equal(posts.length, 1);
    const expected = stepCoin(bars, 400, {}, SMALL).find((e) => e.kind === 'creep');
    assert.equal(posts[0].title, `AAA calm creep: -${expected.creepPct.toFixed(1)}% in 24h`);
    assert.ok(expected.index <= creepIdx);
    for (let k = creepIdx + 1; k <= creepIdx + 24; k++) await run(k);
    assert.equal(st.consolidation.creepRecord.n, 1);
    const ledger = readdirSync(dir).filter((f) => f.startsWith('consolidation-')).flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n').map(JSON.parse));
    const breakAt = new Date(bars[340].openTime).toISOString();
    assert.deepEqual(ledger.filter((x) => x.breakAt === breakAt).map((x) => x.kind), ['paper-entry', 'paper-exit']);
    // the box that broke at 340 formed before the first run: it is traded but its formation is not logged
    assert.ok(ledger.filter((x) => x.kind === 'squeeze').every((x) => Date.parse(x.at) > bars[330].openTime));
    assert.deepEqual(ledger.filter((x) => x.at === expected.at && x.kind.startsWith('creep')).map((x) => x.kind), ['creep', 'creep-pushed', 'creep-scored']);
    const exit = ledger.find((x) => x.kind === 'paper-exit' && x.breakAt === breakAt);
    assert.ok(Math.abs(exit.netResearch - (Math.log(bars[364].close / bars[340].close) - 0.0013)) < 1e-12);
    assert.equal(exit.reentry, null);
    assert.ok(Number.isFinite(exit.netQuoted));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('job step: a late job logs the break without a quote (a missed fill), never a backdated one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-'));
  try {
    seed = 19;
    const rets = [...Array.from({ length: 300 }, () => 0.012 * rnd()), ...Array(40).fill(0), 0.02, ...Array(10).fill(0)];
    const bars = series(rets, { pad: (k) => (k >= 300 && k < 340 ? 0.0003 : 0.004) });
    const quotes = [];
    const fetchJson = fakeVenue(bars, quotes);
    const st = {};
    fakeVenue.now = bars[330].openTime + HOUR + 180_000;
    await runConsolidationStep({ fetchJson, st, post: null, dataDir: dir, now: fakeVenue.now, log: () => {}, P: SMALL });
    fakeVenue.now = bars[345].openTime + HOUR + 180_000;     // the host was down from 331 to 345
    await runConsolidationStep({ fetchJson, st, post: null, dataDir: dir, now: fakeVenue.now, log: () => {}, P: SMALL });
    assert.equal(quotes.length, 0);
    assert.equal(st.consolidation.paperOpen[0].missed, 'job late at entry');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// (a) The tournament's squeeze inputs (scripts/tracked-research-data.mjs, tournament rows only).
import { squeezeFeatures, researchRows } from './scripts/tracked-research-data.mjs';

test('tournament squeeze inputs: ranks against the previous year, the 10th-percentile flag, a date hole leaves the week undefined', () => {
  const day = (i) => new Date(Date.parse('2025-01-01T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10);
  const mk = (i, w) => ({ date: day(i), open: 100, close: 100, high: 100 * (1 + w), low: 100 * (1 - w) });
  const bs = Array.from({ length: 420 }, (_, i) => mk(i, i >= 410 ? 0.001 : 0.01 + 0.0001 * (i % 50)));
  const f = squeezeFeatures(bs);
  assert.equal(f[100].squeezeRank7, null);                      // under half a year of weekly boxes before it
  assert.equal(f[419].squeezeRank1, 0);                          // tightest day of the year
  assert.equal(f[419].squeezeRank7, 0);
  assert.equal(f[419].squeezeFlag7, 1);
  assert.ok(f[419].squeezeVsNormal7 < -1);
  assert.equal(f[400].squeezeFlag7, 0);
  const holed = bs.filter((_, i) => i !== 417);                  // a missing day inside the last week
  assert.equal(squeezeFeatures(holed).at(-1).squeezeRank7, null);
  assert.equal(squeezeFeatures(holed).at(-1).squeezeRank1, 0);   // the day's own range needs no neighbours
  // stocks: a 5-session box, gaps between sessions allowed
  const st = squeezeFeatures(bs, { isStock: true });
  assert.ok(st[419].squeezeRank7 === 0 && st[419].squeezeFlag7 === 1);
});

test('tournament squeeze inputs are added to tournament rows only; research rows stay byte-stable', () => {
  const bars = Array.from({ length: 450 }, (_, i) => {
    const c = 100 * Math.exp(0.01 * Math.sin(i / 3)), w = i >= 430 ? 0.002 : 0.02;
    return { date: new Date(Date.parse('2025-01-01T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10), open: c, high: c * (1 + w), low: c * (1 - w), close: c, volume: 1e6, source: 'binance' };
  });
  const panel = { asOf: `${bars.at(-1).date}T23:59:59Z`, assets: [{ symbol: 'BTC', assetClass: 'crypto', bars }] };
  const t = researchRows(panel, { symbols: ['BTC'], tournament: true }).rows.filter((r) => r.horizon === 1).at(-1);
  const r = researchRows(panel, { symbols: ['BTC'] }).rows.at(-1);
  assert.equal(t.values.squeezeFlag7, 1);
  assert.ok(t.values.squeezeRank1 < 0.05);
  assert.ok(!('squeezeRank1' in r.values));
});
