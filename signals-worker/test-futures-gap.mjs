// The futures gap (host reader, D1 row, live-scan lookup) and the exhaustion strength grade built on it, without network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { HOUR, MIN_COINS, perpBases, closedGap, futuresGapFor, collectGaps, storeGaps, loadGaps } from './scripts/futures-gap.mjs';
import { STRENGTH_EVIDENCE, STRENGTH_RULES, marketMedian24, exhaustionStrength, strengthLines, strengthShort, exhaustionAlertBody } from './scripts/exhaustion-gauge.mjs';
import { fallReading, FALL_EVIDENCE } from './scripts/notify.mjs';
import { summarise } from './scripts/price-change.mjs';

const NOW = Date.parse('2026-12-11T10:00:21Z');
const CLOSED = Date.parse('2026-12-11T09:00:00Z');
const perp = (symbol, over = {}) => ({ symbol, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', underlyingType: 'COIN', ...over });
const noSleep = async () => {};

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8'));
  const query = async (_env, sql, params = []) => (/^\s*SELECT/i.test(sql) ? db.prepare(sql).all(...params) : (db.prepare(sql).run(...params), []));
  return { db, query };
}

test('only live crypto USDT perpetuals are read', () => {
  assert.deepEqual(perpBases({ symbols: [perp('CKBUSDT'), perp('1000PEPEUSDT'), perp('TSLAUSDT', { underlyingType: 'EQUITY' }), perp('BTCUSDT_270326', { contractType: 'CURRENT_QUARTER' }),
    perp('OLDUSDT', { status: 'SETTLING' }), perp('HYPEUSDC', { quoteAsset: 'USDC' })] }), ['CKB', '1000PEPE']);
  assert.deepEqual(perpBases(null), []);
});

test('the gap is the close of the hour asked for, or nothing', () => {
  assert.equal(closedGap([[CLOSED, '0', '0', '-0.05', '-0.0434']], CLOSED), -0.0434);
  assert.equal(closedGap([[CLOSED + HOUR, '0', '0', '0', '-0.0434']], CLOSED), null, 'the forming hour is never read as the closed one');
  for (const bad of ['', null, 'abc', '-3']) assert.equal(closedGap([[CLOSED, 0, 0, 0, bad]], CLOSED), null);
  assert.equal(closedGap({ code: -1121 }, CLOSED), null);
});

test('a spot coin finds its perpetual under the 1,000x name, and a gap of exactly zero is a reading', () => {
  assert.equal(futuresGapFor({ '1000PEPE': -0.01 }, 'PEPE'), -0.01);
  assert.equal(futuresGapFor({ LPT: 0 }, 'LPT'), 0);
  assert.equal(futuresGapFor({ LPT: 0 }, 'CKB'), null);
  assert.equal(futuresGapFor(undefined, 'CKB'), null);
});

test('the reader asks for the hour just closed, survives single failures and stops at a rate limit', async () => {
  const asked = [];
  const names = Array.from({ length: 120 }, (_, i) => `C${i}USDT`);
  const fetchJson = async (path, params) => {
    if (path.endsWith('exchangeInfo')) return { symbols: names.map((n) => perp(n)) };
    asked.push(params);
    if (params.symbol === 'C5USDT') throw Object.assign(new Error('HTTP 500'), { status: 500 });
    return [[params.startTime, '0', '0', '0', '-0.0071234567']];
  };
  const r = await collectGaps({ fetchJson, nowMs: NOW, sleep: noSleep });
  assert.deepEqual([r.hour, r.n, r.failed], ['2026-12-11T09:00:00.000Z', 119, 1]);
  assert.ok(asked.every((p) => p.startTime === CLOSED && p.endTime === CLOSED + HOUR - 1 && p.interval === '1h'));
  assert.equal(r.gaps.C7, -0.007123);
  let calls = 0;
  await assert.rejects(collectGaps({ nowMs: NOW, sleep: noSleep, fetchJson: async (path) => {
    if (path.endsWith('exchangeInfo')) return { symbols: names.map((n) => perp(n)) };
    if (++calls > 3) throw Object.assign(new Error('HTTP 429'), { status: 429 });
    return [[CLOSED, '0', '0', '0', '0']];
  } }), /stopped by Binance/);
  assert.ok(calls < 12, `kept asking after a rate limit (${calls})`);
});

test('the row is stored once an hour, old rows go, and a thin read is refused', async () => {
  const { db, query } = database();
  db.prepare("INSERT INTO futures_gap_hourly VALUES ('2026-11-20T00:00:00.000Z', 500, '{}', 'x')").run();
  const gaps = Object.fromEntries(Array.from({ length: MIN_COINS }, (_, i) => [`C${i}`, -0.01]));
  const r = { hour: new Date(CLOSED).toISOString(), gaps, n: MIN_COINS };
  await storeGaps(r, { env: {}, query, nowMs: NOW });
  await storeGaps({ ...r, gaps: { ...gaps, C0: 0.002 } }, { env: {}, query, nowMs: NOW });
  const rows = db.prepare('SELECT * FROM futures_gap_hourly').all();
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].gaps_json).C0, 0.002);
  await assert.rejects(storeGaps({ ...r, n: MIN_COINS - 1 }, { env: {}, query, nowMs: NOW }), /nothing stored/);
});

test('live-scan waits for a fresh hour, not for a dead one, and never fails because of it', async () => {
  const { db, query } = database();
  const at = new Date(CLOSED).toISOString();
  let waits = 0;
  const arrives = async () => { if (++waits === 1) db.prepare('INSERT INTO futures_gap_hourly VALUES (?,?,?,?)').run(at, 1, '{"CKB":-0.04}', 'x'); };
  assert.deepEqual(await loadGaps([at, at], { env: {}, query, nowMs: NOW, sleep: arrives, log: () => {} }), { [at]: { CKB: -0.04 } });
  assert.equal(waits, 1);
  assert.deepEqual(await loadGaps(['2026-12-01T00:00:00.000Z'], { env: {}, query, nowMs: NOW, sleep: async () => assert.fail('waited for an old hour'), log: () => {} }), {});
  assert.deepEqual(await loadGaps([], { env: {}, query: async () => assert.fail('asked for nothing'), log: () => {} }), {});
  assert.deepEqual(await loadGaps([at], { env: {}, nowMs: NOW, query: async () => { throw new Error('no such table'); }, log: () => {} }), {});
});

// ---- the grade ----
const base = { ratio: 24, barPct: 6, liquidity30d: 100_000, marketCap: null };
test('one point per sign, the futures gap both ways, and 4 when there is no futures reading', () => {
  const s = (f, o) => { const r = exhaustionStrength({ ...base, ...f }, o); return r && [r.score, r.max]; };
  assert.deepEqual(s({}, { marketMove24: 0.05, futuresGap: -0.001 }), [0, 5]);
  assert.deepEqual(s({ ratio: 100 }, { marketMove24: 0.05, futuresGap: 0 }), [1, 5]);
  assert.deepEqual(s({ barPct: 10 }, { marketMove24: 0.05, futuresGap: 0 }), [1, 5]);
  assert.deepEqual(s({ liquidity30d: 32_999 }, { marketMove24: 0.05, futuresGap: 0 }), [1, 5]);
  assert.deepEqual(s({}, { marketMove24: 0.025, futuresGap: 0 }), [1, 5]);
  assert.deepEqual(s({}, { marketMove24: 0.05, futuresGap: STRENGTH_RULES.gapBelow }), [1, 5]);
  assert.deepEqual(s({ ratio: 100 }, { marketMove24: 0.05, futuresGap: STRENGTH_RULES.gapAbove }), [0, 5]);
  assert.deepEqual(s({}, { marketMove24: 0.05, futuresGap: 0.01 }), [0, 5], 'never below zero');
  assert.deepEqual(s({ ratio: 150, barPct: 20, liquidity30d: 8_000 }, { marketMove24: -0.02, futuresGap: -0.04 }), [5, 5]);
  assert.deepEqual(s({ ratio: 150, barPct: 20, liquidity30d: 8_000 }, { marketMove24: -0.02 }), [4, 4]);
  assert.deepEqual(s({ ratio: 150 }, {}), [1, 4], 'an unknown market gives no point');
  assert.equal(s({ liquidity30d: 5e6 }, { futuresGap: -0.04 }), null, 'the deepest books were never graded');
  assert.equal(s({ marketCap: 9e8 }, {}), null);
  assert.equal(exhaustionStrength(null), null);
});

test("CKB's December 3 alert grades as the lab graded it: 3 of 4 before the futures, 4 of 5 with them", () => {
  const f = { ratio: 236.4, barPct: 8.996, liquidity30d: 8_119, marketCap: null };
  assert.equal(exhaustionStrength(f, { marketMove24: -0.069 }).score, 3);
  assert.equal(exhaustionStrength(f, { marketMove24: -0.069, futuresGap: -0.043369 }).score, 4);
});

test('the record behind every grade rises with it and every grade has one', () => {
  for (const k of ['withFutures', 'spotOnly']) {
    const t = STRENGTH_EVIDENCE[k];
    for (let i = 0; i < t.length; i++) assert.ok(t[i].n > 300 && t[i].lower72 > STRENGTH_EVIDENCE.ordinaryLower72 && (!i || t[i].lower72 >= t[i - 1].lower72), `${k} ${i}`);
  }
  assert.equal(STRENGTH_EVIDENCE.withFutures.length, 6);
  assert.equal(STRENGTH_EVIDENCE.spotOnly.length, 5);
});

test('the typical coin over the day to the alert close', () => {
  const at = new Date(CLOSED).toISOString(), from = new Date(CLOSED - 24 * HOUR).toISOString();
  const coin = (pct, quoteVolume = 50_000) => [{ openTime: from, close: 100, quoteVolume }, { openTime: at, close: 100 * (1 + pct), quoteVolume }, { openTime: new Date(CLOSED + HOUR).toISOString(), close: 1, quoteVolume }];
  const set = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`C${i}`, coin((i - 10) / 100)]));
  assert.ok(Math.abs(marketMedian24(set, at)) < 1e-12, 'the forming bar is not read');
  assert.equal(marketMedian24(Object.fromEntries(Object.entries(set).slice(0, 19)), at), null, 'too few coins is no reading');
  assert.equal(marketMedian24(Object.fromEntries(Object.entries(set).map(([k]) => [k, coin(0.1, 100)])), at), null, 'coins that barely trade do not count');
});

test('the alert says the grade, its record, the signs and the runaway risk in plain words', () => {
  const s = exhaustionStrength({ ...base, ratio: 150, liquidity30d: 9_000 }, { marketMove24: 0.01, futuresGap: -0.0211 });
  const t = strengthLines(s).join('\n');
  assert.match(t, /^Strength 4 of 5\. Past alerts like it were lower three days later 83% of the time \(988 since 2023; an ordinary hour: 55%\)\. About 4 in 10 still traded 20% higher/);
  assert.match(t, /volume 100x normal \(yes\), hour up 10% \(no\), thinly traded \(yes\), market not up 2\.5% on the day \(yes\), futures well below spot \(yes: 2\.11% below\)\./);
  assert.match(strengthLines(exhaustionStrength(base, { marketMove24: 0.01, futuresGap: 0.002 })).join(' '), /no, above it, which takes one off/);
  assert.match(strengthLines(exhaustionStrength(base, { marketMove24: 0.01 })).join(' '), /no futures reading/);
  assert.match(strengthLines(exhaustionStrength(base, {})).join(' '), /on the day \(not known\)/);
  assert.equal(strengthShort(s), 'strength 4/5 (past alerts like it: lower in 3 days 83% of the time)');
  const bars = Array.from({ length: 900 }, (_, i) => ({ openTime: new Date(CLOSED - (898 - i) * HOUR).toISOString(), open: 1, high: 1, low: 1, close: 1, quoteVolume: 9_000, trades: 50 }));
  const h = { symbol: 'CKB', features: { ...base, at: new Date(CLOSED).toISOString(), close: 1, volZ: 5, barZ: 5, run24Z: 3, liquidity30d: 9_000 } };
  const body = exhaustionAlertBody(h, bars, 'proven', { nowTs: NOW, rulesFired: ['exhaustion20'], strength: s });
  assert.match(body, /^CKB 1\.0000 now\.\nStrength 4 of 5\./);
  assert.match(body, /not a short entry/);
  assert.doesNotMatch(body, /—/);
  assert.doesNotMatch(exhaustionAlertBody(h, bars, 'proven', { nowTs: NOW, rulesFired: ['exhaustion20'] }), /Strength/, 'no grade, no line');
  assert.doesNotMatch(exhaustionAlertBody({ ...h, features: { ...h.features, liquidity30d: 5e6 } }, bars, 'proven', { nowTs: NOW, strength: s }), /Strength/, 'never on a large coin');
});

// ---- the post-move wording (L42 a) ----
const path = (pts) => summarise(pts.map(([h, price]) => ({ ts: NOW - h * HOUR, price })), { nowTs: NOW, horizonsMin: [60, 180, 360, 1440], rangeWindowMin: 360 });
test('a fall says whether it is a pump being given back and how often the low held, never that it is reversing', () => {
  const pump = fallReading(path([[24, 70], [6, 100], [3, 84], [1, 85], [0, 86]]));
  assert.equal(pump.pump, true);
  assert.equal(pump.line, 'giving back a pump, still +22.9% on the day');
  assert.match(pump.text, /^Giving back a pump: it is still \+22\.9% on the day\. Past falls like this were higher three days later 38% of the time \(5,170 since late 2022\), against 57%/);
  assert.match(pump.text, /13% of the way back from its 6h low to its 6h high\. From there, the price traded below that low \(the lowest hourly reading\) within three days 93% of the time \(only 490 cases\)\./);
  const day = fallReading(path([[24, 100], [6, 98], [3, 88], [1, 86], [0, 85]]));
  assert.equal(day.pump, false);
  assert.equal(day.line, '');
  assert.match(day.text, /down on the day too.*57% of the time \(16,998 since late 2022\), but only 48% in 2026, so treat it as a coin flip\..*0% of the way back.*99% of the time\./);
  assert.equal(fallReading(path([[6, 100], [3, 90], [0, 85]])), null, 'no 24-hour price, no reading');
  assert.equal(fallReading(null), null);
  assert.equal(fallReading(path([[24, 100], [7, 100], [6, 93], [3, 88], [0, 85]])), null, 'a 15% fall over 7 hours that is only 8.6% over six: no six-hour odds');
  assert.ok(fallReading(path([[24, 100], [6, 95], [3, 88], [0, 85.4]])), 'a 10% fall over six hours qualifies');
  for (const r of [pump, day]) assert.doesNotMatch(r.text, /revers|—/i);
  assert.ok(FALL_EVIDENCE.pump.higher72 < 0.5 && FALL_EVIDENCE.day.higher72 > FALL_EVIDENCE.pump.higher72);
});

test("live-scan's log row matches the table, grade columns included", () => {
  const { db } = database();
  const src = readFileSync(new URL('./scripts/live-scan.mjs', import.meta.url), 'utf8');
  const sql = src.match(/INSERT INTO surge_signal_log[\s\S]*?notified = 0/)[0];
  const cols = sql.match(/\(([^)]*)\)/)[1].split(',').map((c) => c.trim());
  assert.equal(sql.match(/VALUES \(([?,]*)\)/)[1].split(',').length, cols.length);
  const save = (o = {}) => db.prepare(sql).run(...cols.map((c) => (c in o ? o[c] : c === 'dir' ? -1 : c === 'cast_at' ? 'x' : c === 'notified' ? 0 : /id|symbol/.test(c) ? c : 1)));
  save({ strength: 3, futures_gap: null });
  save({ strength: 4, futures_gap: null }); assert.equal(db.prepare('SELECT strength FROM surge_signal_log').get().strength, 3, 'nothing new was read');
  save();   // a second scan of the same hour, now with the futures reading: the grade is filled in
  for (const c of ['strength', 'futures_gap', 'market_median24']) assert.ok(cols.includes(c), c);
  assert.deepEqual({ ...db.prepare('SELECT strength, futures_gap FROM surge_signal_log').get() }, { strength: 1, futures_gap: 1 });
  db.exec('UPDATE surge_signal_log SET futures_gap = NULL, strength = 3, notified = 1'); save();
  assert.equal(db.prepare('SELECT strength FROM surge_signal_log').get().strength, 3, 'a grade already sent is never rewritten');
});

test('the post-move push for a pump being given back, end to end', async () => {
  const { db } = database();
  const pushes = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://ntfy.sh/')) { pushes.push({ title: init.headers.Title, body: init.body }); return { ok: true, status: 200 }; }
    const { sql, params = [] } = JSON.parse(init.body);
    const rows = /^\s*(SELECT|WITH)/i.test(sql) ? db.prepare(sql).all(...params) : (db.prepare(sql).run(...params), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  try {
    const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
    const ins = db.prepare('INSERT INTO asset_price_log (run_at, asset_class, symbol, price) VALUES (?,?,?,?)');
    // CKB pumped and is giving it back; SOL only fell; GOOG is a stock; UP rose and slipped in the last hour.
    const at = (sym, cls, f) => { for (let h = 24; h >= 0; h--) ins.run(new Date(NOW - h * HOUR).toISOString(), cls, sym, f(h)); };
    at('CKB', 'crypto', (h) => (h > 12 ? 60 : h > 6 ? 100 : 100 - (6 - h) * 2.5));
    at('SOL', 'crypto', (h) => (h > 6 ? 100 : 100 - (6 - h) * 2.5));
    at('GOOG', 'stock', (h) => (h > 6 ? (h > 12 ? 60 : 100) : 100 - (6 - h) * 2));
    at('UP', 'crypto', (h) => (h > 6 ? 100 : h === 0 ? 118 : 100 + (6 - h) * 4));
    const env = { NTFY_TOPIC: 't', CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd' };
    assert.equal(await checkAndNotifySuddenMoves(env, new Date(NOW).toISOString()), 4);
    const log = Object.fromEntries(db.prepare("SELECT symbol, title, message FROM notification_log WHERE kind = 'suddenmove'").all().map((r) => [r.symbol, r]));
    assert.match(log.CKB.title, /^CKB: -15\.0% over 6h, giving back a pump$/);
    assert.match(log.CKB.message, /higher three days later 38% of the time/);
    assert.equal(log.SOL.title, 'SOL: post-move drop detected');
    assert.match(log.SOL.message, /57% of the time/);
    assert.doesNotMatch(log.GOOG.message + log.GOOG.title, /pump|three days later/, 'the record is crypto only');
    assert.equal(log.UP.title, 'UP: +18.0% over 6h');
    assert.doesNotMatch(log.UP.message, /three days later/);
    assert.equal(pushes.length, 1);
    assert.match(pushes[0].body, /^CKB -15\.0% over 6h, giving back a pump, still \+41\.7% on the day; 85\.0000 now/m);
    assert.match(pushes[0].body, /higher three days later 38% of the time when giving back a pump, 57% when down on the day too, and the price traded below the lowest hourly reading of those six hours within three days 97% of the time/);
    for (const t of [pushes[0].body, pushes[0].title, ...Object.values(log).flatMap((r) => [r.title, r.message])]) assert.doesNotMatch(t, /now reversing|move reversed|—/);
  } finally { globalThis.fetch = real; }
});

test('historical fall odds require matching six-hour and day observations', () => {
  for (const [day, six] of [[24, 7], [24, 5], [20, 6]]) {
    assert.equal(fallReading(path([[day, 105], [six, 100], [3, 92], [0, 85]])), null);
  }
  assert.equal(fallReading(path([[24, 105], [6, 100], [3, 92], [0, 85]]), 3), null);
});
