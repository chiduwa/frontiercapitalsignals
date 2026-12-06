// 50/200-day crosses: detection against a brute-force check, the once-per-close memory, the wording, and the hourly
// positioning run pushing a cross once (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crossHistory, flipIfFlat, evaluateSeries, formatCrosses, maCrossCheck, smaAt } from './scripts/ma-cross.mjs';
import { runWatch, TRACKED, SWING_SYMS } from './scripts/positioning-watch.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-03T00:14:00Z');
const day = (i, end) => new Date(end - (i * DAY)).toISOString().slice(0, 10);
const naiveSma = (c, n, i) => c.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n;
// a slow wave with drift: several golden and death crosses over 1,200 days
const wave = (n) => Array.from({ length: n }, (_, i) => 100 * Math.exp(0.6 * Math.sin(i / 70) + 0.0004 * i + 0.03 * Math.sin(i * 1.7)));
const series = (closes, key = 'SOLUSDT', lastDate = '2026-12-02') => {
  const end = Date.parse(`${lastDate}T00:00:00Z`);
  return { key, label: key.replace(/USDT$/, ''), closes, dates: closes.map((_, i) => day(closes.length - 1 - i, end)), source: 'Binance futures' };
};

test('cross history matches a brute-force scan', () => {
  const c = wave(1200), dates = c.map((_, i) => `d${i}`);
  const want = [];
  for (let i = 200; i < c.length; i++) {
    const a = naiveSma(c, 50, i) > naiveSma(c, 200, i), b = naiveSma(c, 50, i - 1) > naiveSma(c, 200, i - 1);
    if (a !== b) want.push({ i, date: dates[i], type: a ? 'golden' : 'death' });
  }
  assert.ok(want.length >= 4, 'the wave crosses several times');
  assert.deepEqual(crossHistory(dates, c), want);
  assert.ok(Math.abs(smaAt(c, 200, 999) - naiveSma(c, 200, 999)) < 1e-9);
});

test('flip-back days: the first day a flat price would undo the state', () => {
  const c = wave(1200), h = crossHistory(c.map((_, i) => i), c);
  const x = h.find((e) => e.type === 'death');
  const upto = c.slice(0, x.i + 1), k = flipIfFlat(upto);
  const ext = upto.slice(); let want = null;
  for (let j = 1; j <= 120 && want === null; j++) { ext.push(upto[upto.length - 1]); if (naiveSma(ext, 50, ext.length - 1) > naiveSma(ext, 200, ext.length - 1)) want = j; }
  assert.equal(k, want);
});

test('a cross is reported once per close, from memory when there is one', () => {
  const c = wave(1200), h = crossHistory(c.map((_, i) => i), c), x = h.filter((e) => e.type === 'death').at(-1);
  const s = series(c.slice(0, x.i + 1));
  const first = evaluateSeries(s, undefined);
  assert.equal(first.cross.type, 'death');
  assert.equal(first.cross.date, '2026-12-02');
  assert.ok(first.cross.earlier.every((e) => e.after90Pct === null || Number.isFinite(e.after90Pct)));
  assert.ok(first.cross.earlier.length >= 1, 'earlier death crosses are listed');
  assert.equal(evaluateSeries(s, first.mem).cross, null, 'same close again: nothing');
  assert.equal(evaluateSeries(s, { date: '2026-11-30', state: 'death', gapPct: -1 }).cross, null, 'memory says death already');
  const late = evaluateSeries(series(c.slice(0, x.i + 4), 'SOLUSDT', '2026-12-05'), { date: '2026-12-01', state: 'golden', gapPct: 0.4 });
  assert.equal(late.cross.date, '2026-12-02', 'a cross found after missed days carries its own date');
  assert.equal(late.cross.closeDate, '2026-12-05');
  const unknown = evaluateSeries(s, { checkedAt: NOW - DAY });
  assert.equal(unknown.cross.type, 'death', 'a stored fetch time alone is not a known state');
  assert.equal(evaluateSeries(series(c.slice(0, 150)), undefined), null, 'too short for a 200-day average');
});

test('the message is brief, factual and carries the tested record', () => {
  const c = wave(1200), x = crossHistory(c.map((_, i) => i), c).filter((e) => e.type === 'death').at(-1);
  const r = evaluateSeries(series(c.slice(0, x.i + 1)), undefined);
  const n = formatCrosses([r.cross], { SOLUSDT: r.mem, BTCUSDT: { date: '2026-12-02', state: 'golden' }, TOTAL: { checkedAt: 1 } });
  assert.match(n.title, /^SOL death cross: 50-day average fell below the 200-day$/);
  assert.match(n.message, /It is not a forecast\./);
  assert.match(n.message, /90 days later: .*\. Too few to rely on\./);
  assert.match(n.message, /until 2018, 90 days in a golden-cross state had a median \+30% against -11% otherwise; since 2019, \+5% against \+13%/);
  assert.match(n.message, /Now: golden BTC; death SOL\./);
  assert.doesNotMatch(n.message + n.title, /—|\bwill\b|\bexpect/i, 'no em dashes and no calls');
  assert.ok(n.message.split('\n').length <= 7);
  const two = formatCrosses([r.cross, { ...r.cross, sym: 'TOTAL', label: 'Total crypto market', type: 'golden', price: 2.1e12, s50: 2.4e12, s200: 2.3e12, pctFrom200: -8, source: 'CoinMarketCap' }], {});
  assert.equal(two.title, 'Moving averages: SOL death cross, total market golden cross');
  assert.match(two.message, /\$2\.10T/);
});

// ---------------------------------------------------------------- the hourly run ----------
function dailyKlines(closes, now) {
  const today = Math.floor(now / DAY) * DAY, out = [];
  closes.forEach((c, i) => { const open = today - (closes.length - i) * DAY; out.push([open, String(c), String(c), String(c), String(c), '1', open + DAY - 1, '1']); });
  out.push([today, '1', '1', '1', '1', '0', today + DAY - 1, '0']);   // today's bar is unfinished: ignored
  return out;
}
function fakeFetch(now, solCloses, calls) {
  const rising = Array.from({ length: 400 }, (_, i) => 50 + i);
  return async (url) => {
    calls.push(url);
    if (url.includes('fapi.binance.com') && url.includes('interval=1d')) return dailyKlines(url.includes('symbol=SOLUSDT') ? solCloses : rising, now);
    if (url.includes('coinmarketcap')) {
      const quotes = rising.map((v, i) => ({ timestamp: new Date(Math.floor(now / DAY) * DAY - (rising.length - i - 1) * DAY + 13 * 3_600_000).toISOString(), quote: [{ totalMarketCap: v * 1e10 }] }));
      return { data: { quotes } };
    }
    return [];
  };
}

test('hourly run: a death cross at the latest close is pushed once, with the others as context', async () => {
  const c = wave(1200), x = crossHistory(c.map((_, i) => i), c).filter((e) => e.type === 'death').at(-1);
  const sol = c.slice(0, x.i + 1), dir = mkdtempSync(join(tmpdir(), 'ma-cross-'));
  try {
    const sent = [], calls = [], post = async (n) => { sent.push(n); };
    const r1 = await runWatch({ fetchJson: fakeFetch(NOW, sol, calls), post, dataDir: dir, now: NOW, cfg: { coins: {} }, log: () => {}, story: false });
    assert.equal(r1.crosses.length, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /^SOL death cross/);
    assert.match(sent[0].message, /Now: golden BTC, ETH, XLM, XRP, HYPE, HBAR, ARB, total market; death SOL\./);
    // one daily request per coin, shared by the cross check and the swing check (the tracked coins plus NEAR)
    assert.equal(calls.filter((u) => u.includes('fapi.binance.com') && u.includes('interval=1d')).length, SWING_SYMS.length);
    assert.equal(new Set(calls.filter((u) => u.includes('fapi.binance.com') && u.includes('interval=1d'))).size, SWING_SYMS.length);
    assert.equal(calls.filter((u) => u.includes('coinmarketcap')).length, 1);
    const ledger = readdirSync(dir).filter((f) => f.startsWith('events-'));
    const rows = readFileSync(join(dir, ledger[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => [r.kind, r.sym, r.type, r.pushed]), [['ma_cross', 'SOLUSDT', 'death', true]]);

    calls.length = 0;
    const r2 = await runWatch({ fetchJson: fakeFetch(NOW + 3_600_000, sol, calls), post, dataDir: dir, now: NOW + 3_600_000, cfg: { coins: {} }, log: () => {}, story: false });
    assert.equal(r2.crosses.length, 0, 'the same close is not checked twice');
    assert.equal(sent.length, 1);
    assert.equal(calls.filter((u) => u.includes('interval=1d') || u.includes('coinmarketcap')).length, 0, 'no daily fetches until the next close');

    const quiet = mkdtempSync(join(tmpdir(), 'ma-cross-off-'));
    const r3 = await runWatch({ fetchJson: fakeFetch(NOW, sol, []), post, dataDir: quiet, now: NOW, cfg: { coins: {} }, pushMode: 'off', log: () => {}, story: false });
    assert.equal(r3.crosses.length, 1, 'shadow mode still records the cross');
    assert.equal(sent.length, 1, 'but pushes nothing');
    rmSync(quiet, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failing source does not stop the watch and is retried', async () => {
  const calls = [];
  const r = await maCrossCheck({ fetchJson: async (u) => { calls.push(u); throw new Error('HTTP 503'); }, prev: {}, now: NOW, syms: ['BTCUSDT'] });
  assert.deepEqual(r.events, []);
  assert.equal(r.errors.length, 2);
  assert.equal(r.ma.BTCUSDT, undefined, 'BTC is due again next hour');
  assert.ok(r.ma.TOTAL.checkedAt === NOW, 'the total market waits 6 hours before the next attempt');
});
