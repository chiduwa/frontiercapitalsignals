// Burst watch (L43, lab E057): the burst rule, the frozen score, the daily cap, retries, scoring, and the wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BW, MODEL, HISTORY, toBars, burstAt, weekVol, sizeFrom, burstScore, snapshotBefore, risers, outcome, addOutcome, gateOn, burstAlert, runBurstWatch } from './scripts/burst-watch.mjs';

const MIN5 = 300_000, DAY = 86_400_000;
const T = Date.parse('2026-12-11T05:40:00Z');                 // the 05:35 candle has just closed
const FAPI = 'https://fapi.binance.com';

// A coin flat at 100 with $10,000 of trading per candle; `last` overrides the final candle.
function flat(n, endOpen, last = {}, wide = 0.002) {
  return Array.from({ length: n }, (_, k) => {
    const t = endOpen - (n - 1 - k) * MIN5, b = { t, o: 100, hi: 100 * (1 + wide), lo: 100, c: 100, qv: 10_000 };
    return k === n - 1 ? { ...b, ...last } : b;
  });
}
const raw = (b) => [b.t, String(b.o), String(b.hi), String(b.lo), String(b.c), '0', b.t + MIN5 - 1, String(b.qv)];
const BURST = { hi: 105.5, c: 105, qv: 400_000 };

test('a burst needs 20 times normal volume, 3% in 15 minutes and a quiet day', () => {
  const ok = burstAt(flat(320, T - MIN5, BURST));
  assert.ok(ok);
  assert.equal(ok.t, T - MIN5);
  assert.ok(Math.abs(ok.rise - 0.05) < 1e-9 && Math.abs(ok.times - 40) < 1e-9 && Math.abs(ok.range24 - 0.002) < 1e-9);
  assert.equal(burstAt(flat(320, T - MIN5, { ...BURST, qv: 199_000 })), null, '19.9 times');
  assert.equal(burstAt(flat(320, T - MIN5, { ...BURST, c: 102.9 })), null, '2.9%');
  const wild = flat(320, T - MIN5, BURST); wild[100].hi = 121;
  assert.equal(burstAt(wild), null, 'a 21% day');
  const before = flat(320, T - MIN5, BURST); before[318].hi = 130;
  assert.ok(burstAt(before), 'the last 15 minutes are not part of the quiet day');
  const thin = flat(320, T - MIN5, { ...BURST, qv: 49_000 }); for (const b of thin.slice(0, -1)) b.qv = 100;
  assert.equal(burstAt(thin), null, 'under $50,000');
  assert.equal(burstAt(flat(200, T - MIN5, BURST)), null, 'too little history');
  const hole = flat(320, T - MIN5, BURST); hole.splice(300, 1);
  assert.equal(burstAt(hole), null, 'a missing candle');
});

test('the score is the frozen one, clipped, and AT on 2026-12-11 passes it', () => {
  const at = { rise: 0.0523868, oicap: Math.exp(-1.5143), cap: Math.exp(16.3955), vol7: 0.0085, range24: 0.0963117 };
  assert.ok(Math.abs(burstScore(at) - 0.0401) < 0.0002);
  assert.ok(burstScore(at) >= MODEL.threshold);
  assert.equal(burstScore({ ...at, rise: 0.4 }), burstScore({ ...at, rise: 0.25 }), 'clipped');
  assert.ok(burstScore({ ...at, cap: 1e9 }) < burstScore(at), 'a bigger coin scores lower');
  assert.equal(burstScore({ ...at, cap: null }), null, 'no market value, no score');
});

test('week volatility stops 15 minutes before the burst and needs a full week', () => {
  const bars = flat(2019, T - MIN5, { hi: 200, lo: 50 });
  assert.ok(Math.abs(weekVol(bars) - Math.log(1.002)) < 1e-9);
  assert.equal(weekVol(flat(2016, T - MIN5)), null);
});

test('market value: the last open-interest row 10 minutes before the burst, price before the rise', () => {
  const rows = [[-15, 2e6], [-10, 3e6], [-5, 9e6], [0, 9e6]].map(([m, oi]) => ({ timestamp: T - MIN5 + m * 60_000, sumOpenInterest: String(oi), CMCCirculatingSupply: '10000000' }));
  assert.deepEqual(sizeFrom(rows, T - MIN5, 2), { oicap: 0.3, cap: 2e7 });
  assert.equal(sizeFrom([], T, 2), null);
  assert.equal(sizeFrom([{ timestamp: 1, sumOpenInterest: '5', CMCCirculatingSupply: '0' }], T, 2), null);
});

test('price snapshots: 15 minutes back, one run either way, and the 24 hour silence', () => {
  const snaps = [30, 20, 10].map((m) => ({ t: T - m * 60_000, p: {} }));
  assert.equal(snapshotBefore(snaps, T).t, T - 20 * 60_000);
  assert.equal(snapshotBefore([{ t: T - 30 * 60_000 }], T), null);
  const prices = { A: 103, B: 101, C: 110, D: 104 }, ref = { A: 100, B: 100, C: 100 };
  assert.deepEqual(risers(prices, ref, {}, T), ['C', 'A']);
  assert.deepEqual(risers(prices, ref, { C: T - MIN5 - DAY + MIN5 }, T), ['A']);
  assert.deepEqual(risers(prices, ref, { C: T - MIN5 - DAY }, T), ['C', 'A']);
});

test('outcome runs from the next candle, and the gate closes only on a clearly poor record', () => {
  const bars = flat(288, T + 287 * MIN5); bars[0].o = 100; bars[9].hi = 160; bars[200].lo = 79; bars[287].c = 95;
  const o = outcome(bars);
  assert.ok(Math.abs(o.up - 0.6) < 1e-9 && Math.abs(o.down + 0.21) < 1e-9 && Math.abs(o.day + 0.05) < 1e-9);
  assert.equal(outcome(bars.slice(0, 200)), null);
  const rec = { n: 0, up50: 0, up30: 0, down20: 0, higher: 0, days: [] };
  addOutcome(rec, o, T);
  assert.deepEqual({ ...rec, days: rec.days.length }, { n: 1, up50: 1, up30: 1, down20: 1, higher: 0, days: 1 });
  const days = Array.from({ length: 20 }, (_, i) => `d${i}`);
  assert.equal(gateOn({ n: 149, up30: 0, days }), true);
  assert.equal(gateOn({ n: 150, up30: 1, days }), false);
  assert.equal(gateOn({ n: 150, up30: 1, days: days.slice(1) }), true);
  assert.equal(gateOn({ n: 150, up30: 11, days }), true);
});

test('the message is plain, carries the odds both ways, and never reads as a buy signal', () => {
  const a = burstAlert({ symbol: 'ATUSDT', t: T - MIN5, close: 0.04299, rise: 0.0524, times: 46.9, range24: 0.0963 });
  assert.equal(a.title, 'AT: sudden burst, up 5% in 15 minutes');
  for (const s of ['$0.04299', '05:40 UTC', '47 times', '1 in 14 rose 50%', '1 in 7 rose 30%', '1 in 15 fell 20%', '65% were lower', 'not a buy signal', 'no record of its own']) assert.ok(a.message.includes(s), s);
  assert.ok(!/[—–]/.test(a.title + a.message) && !/NaN|undefined|Infinity/.test(a.message));
  const b = burstAlert({ symbol: '龙虾USDT', t: T, close: 0.0000001234, rise: 0.08, times: 30, range24: 0.05 }, { n: 12, up50: 1, up30: 2, down20: 1 }, { last: true });
  assert.equal(b.title, 'A coin: sudden burst, up 8% in 15 minutes');
  for (const s of ['龙虾 is at $0.0000001234', '12 scored, 1 rose 50%', 'number 7 today']) assert.ok(b.message.includes(s), s);
  assert.equal(HISTORY.n, 1771);
});

// ---- the job on a simulated market ------------------------------------------------------------------

function market({ burst = ['AAAUSDT'], supply = '100000', now = T } = {}) {
  const names = Array.from({ length: 120 }, (_, i) => `Q${i}`).concat(burst.map((s) => s.replace('USDT', '')));
  const m = { now, up: 1.05, calls: [], oiFails: false, limitAt: null };
  m.fetchJson = async (url) => {
    m.calls.push(url);
    const u = new URL(url), s = u.searchParams.get('symbol'), hot = burst.includes(s);
    if (m.limitAt && url.includes(m.limitAt)) throw new Error('RATE LIMITED: HTTP 429');
    if (u.pathname.endsWith('exchangeInfo')) return { symbols: names.map((b) => ({ symbol: `${b}USDT`, baseAsset: b, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', underlyingType: 'COIN' })) };
    if (u.pathname.endsWith('ticker/price')) return names.map((b) => ({ symbol: `${b}USDT`, price: String(burst.includes(`${b}USDT`) ? 100 * m.up : 100) }));
    if (u.pathname.endsWith('bookTicker')) return { bidPrice: '104.9', askPrice: '105.1' };
    if (u.pathname.endsWith('openInterestHist')) return m.oiFails ? [] : [{ timestamp: m.now - 20 * 60_000, sumOpenInterest: '30000', CMCCirculatingSupply: supply }];
    if (u.pathname.endsWith('klines')) {
      const open = Math.floor(m.now / MIN5) * MIN5 - MIN5;
      if (u.searchParams.get('startTime')) {
        const a = Number(u.searchParams.get('startTime'));
        return flat(288, a + 287 * MIN5, {}, 0.6).map(raw);
      }
      const n = Number(u.searchParams.get('limit')), e = Number(u.searchParams.get('endTime') || m.now);
      const lastOpen = Math.floor((e + 1) / MIN5) * MIN5 - MIN5;
      return flat(n, lastOpen, hot && lastOpen === open ? BURST : {}, 0.05).map(raw);
    }
    throw new Error(`unexpected ${url}`);
  };
  return m;
}

async function withDir(fn) { const d = mkdtempSync(join(tmpdir(), 'burst-')); try { return await fn(d); } finally { rmSync(d, { recursive: true, force: true }); } }
const lines = (d, kind) => readdirSync(d).filter((f) => f.startsWith(`${kind}-`)).flatMap((f) => readFileSync(join(d, f), 'utf8').trim().split('\n').map((x) => JSON.parse(x)));
// Three quiet runs fill the snapshots, then the burst candle.
async function warm(m, d, post, at = T) { const up = m.up; m.up = 1; for (const k of [3, 2, 1]) { m.now = at - k * MIN5 + 20_000; await runBurstWatch({ ...m, post, dataDir: d, log: () => {} }); } m.up = up; m.now = at + 20_000; }

test('one burst, one push, then 24 hours of silence; scored after a day and quoted after that', () => withDir(async (d) => {
  const m = market(), sent = []; const post = async (x) => { sent.push(x); };
  await warm(m, d, post);
  const r = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(r.fires.length, 1); assert.equal(sent.length, 1); assert.equal(sent[0].title, 'AAA: sudden burst, up 5% in 15 minutes');
  m.now += MIN5;
  await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(sent.length, 1);
  const [f] = lines(d, 'fires');
  assert.ok(f.pushed && f.strong && f.p >= MODEL.threshold && f.why === null && Math.abs(f.oicap - 0.3) < 1e-9 && Math.abs(f.cap - 1e7) < 1e-6);
  m.up = 1; m.now = T + (288 + 2) * MIN5 + 20_000;
  const later = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(later.scored, 1);
  assert.deepEqual([later.state.record.pushed.n, later.state.record.pushed.up50, later.state.record.strong.n, later.state.record.other.n, later.state.open.length], [1, 1, 1, 0, 0]);
  const [sc] = lines(d, 'scored');
  assert.ok(Math.abs(sc.entry - 100) < 1e-9 && Math.abs(sc.delivered.entry - 105.1) < 1e-9, 'research from the next candle, the push from the ask when it went out');
  const [dv] = lines(d, 'deliveries'); assert.deepEqual([dv.bid, dv.ask, dv.retry], [104.9, 105.1, false]);
}));

test('the gate also closes when pushes do no better than the weaker bursts over the same days', () => {
  const days = Array.from({ length: 20 }, (_, i) => `d${i}`);
  assert.equal(gateOn({ n: 150, up30: 20, days }, { n: 600, up30: 90 }), false, '13% against 15%');
  assert.equal(gateOn({ n: 150, up30: 20, days }, { n: 600, up30: 40 }), true, '13% against 7%');
  assert.equal(gateOn({ n: 150, up30: 20, days }, { n: 100, up30: 90 }), true, 'too few weaker bursts to compare');
  assert.equal(gateOn({ n: 150, up30: 6, days }, { n: 600, up30: 18 }), true, '4% against 3%: the floor still decides that one');
  const a = burstAlert({ symbol: 'ATUSDT', t: T - MIN5, close: 0.043, rise: 0.05, times: 30, range24: 0.1 }, { n: 10, up50: 1, up30: 2, down20: 1 }, { other: { n: 40, up30: 2 } });
  assert.ok(a.message.includes('Weaker bursts over the same days: 40 scored, 2 rose 30% or more.'));
});

test('seven a day, strongest first; the rest are logged, not pushed', () => withDir(async (d) => {
  const m = market({ burst: Array.from({ length: 10 }, (_, i) => `B${i}USDT`) }), sent = []; const post = async (x) => { sent.push(x); };
  await warm(m, d, post);
  const r = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(r.fires.length, 10); assert.equal(sent.length, BW.perDay);
  assert.ok(sent.at(-1).message.includes('daily limit') && !sent[5].message.includes('daily limit'));
  assert.equal(lines(d, 'fires').filter((f) => f.pushed).length, 7);
  assert.equal(r.state.open.length, 10);
}));

test('a weak burst and one with no market value are logged and scored, never pushed', () => withDir(async (d) => {
  const m = market({ supply: '900000000' }), sent = []; const post = async (x) => { sent.push(x); };
  await warm(m, d, post);
  const r = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.ok(r.fires[0].p < MODEL.threshold); assert.equal(sent.length, 0); assert.equal(r.state.open.length, 1);
  await withDir(async (e) => {
    const n = market(); n.oiFails = true; await warm(n, e, post);
    const q = await runBurstWatch({ ...n, post, dataDir: e, log: () => {} });
    assert.equal(q.fires[0].why, 'no market value'); assert.equal(q.fires[0].p, null); assert.equal(sent.length, 0); assert.equal(q.state.open.length, 1);
  });
}));

test('a failed push is retried within 15 minutes, not later', () => withDir(async (d) => {
  const m = market(), sent = []; let ok = false; const post = async (x) => { if (!ok) throw new Error('ntfy HTTP 503'); sent.push(x); };
  await warm(m, d, post);
  const r = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(r.state.pending.length, 1); assert.equal(r.state.sentToday, 0);
  ok = true; m.up = 1; m.now += MIN5;
  const r2 = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(sent.length, 1); assert.equal(r2.state.pending.length, 0); assert.ok(r2.state.open[0].pushed); assert.equal(lines(d, 'deliveries').length, 1);
  await withDir(async (e) => {
    ok = false; const n = market(); await warm(n, e, post); await runBurstWatch({ ...n, post, dataDir: e, log: () => {} });
    ok = true; n.up = 1; n.now += 4 * MIN5; const before = sent.length;
    const z = await runBurstWatch({ ...n, post, dataDir: e, log: () => {} });
    assert.equal(sent.length, before); assert.equal(z.state.pending.length, 0);
  });
}));

test('stops at a rate limit; a failed extra read still logs the burst; a clearly poor record stops pushes with one message', () => withDir(async (d) => {
  const m = market({ burst: ['B0USDT', 'B1USDT', 'B2USDT'] }), sent = []; const post = async (x) => { sent.push(x); };
  await warm(m, d, post);
  m.limitAt = '/klines'; m.calls.length = 0;
  const r = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.equal(m.calls.filter((u) => u.includes('/klines')).length, 1); assert.equal(r.fires.length, 0);
  m.limitAt = 'openInterestHist'; m.now += 40_000;
  const q = await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.deepEqual([q.fires.length, q.fires[0].why, sent.length], [1, 'reads failed', 0]);
  m.limitAt = null; m.now += 40_000;
  const st = JSON.parse(readFileSync(join(d, 'state.json'))); st.record.pushed = { n: 150, up50: 0, up30: 1, down20: 20, higher: 40, days: Array.from({ length: 20 }, (_, i) => `d${i}`) };
  (await import('node:fs')).writeFileSync(join(d, 'state.json'), JSON.stringify(st));
  await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  m.now += 40_000; await runBurstWatch({ ...m, post, dataDir: d, log: () => {} });
  assert.deepEqual(sent.map((x) => x.title), ['Burst alerts switched off']);
}));

test('a cold start pushes nothing, and a short price list is an error', () => withDir(async (d) => {
  const m = market(), sent = [];
  const r = await runBurstWatch({ ...m, now: T + 20_000, post: async (x) => { sent.push(x); }, dataDir: d, log: () => {} });
  assert.equal(r.looks.length, 0); assert.equal(sent.length, 0);
  await assert.rejects(runBurstWatch({ fetchJson: async (u) => u.includes('exchangeInfo') ? m.fetchJson(u) : [], post: null, dataDir: d, now: T + 20_000, log: () => {} }), /prices read/);
  assert.equal(toBars([raw({ t: T, o: 1, hi: 1, lo: 1, c: 1, qv: 1 })], T + 1).length, 0, 'an open candle is not a candle');
}));
