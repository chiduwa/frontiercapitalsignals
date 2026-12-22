// How volume calls are scored and who they are for (scripts/surge-scoring.mjs),
// and the phone rule when the futures reading is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { surgeExitAt, scoreCast, scoreMatured, loadCoinSets, HELD_MAX_AGE_HOURS } from './scripts/surge-scoring.mjs';
import { deliverSurgeBatch } from './scripts/live-scan-delivery.mjs';
import { batchPushes, NTFY_BODY_LIMIT } from './scripts/push-batch.mjs';
import { warningToPhone } from './push-policy.js';

const HOUR = 3_600_000, T = Date.parse('2026-12-20T10:00:00.000Z'), iso = (ms) => new Date(ms).toISOString();
const db = () => { const d = new DatabaseSync(':memory:'); d.exec(readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8')); return d; };
const via = (d) => async (_env, sql, params = []) => (/^\s*SELECT/i.test(sql) ? d.prepare(sql).all(...params) : (d.prepare(sql).run(...params), []));

// ABC closes its alert hour at 100. Exactly 24 hours later it closes at 90; the
// hour before that it was still at 100 and two hours later it was at 130.
const path = new Map(Array.from({ length: 30 }, (_, h) => [iso(T + h * HOUR), h === 24 ? 90 : h >= 26 ? 130 : 100]));
const closes = { ABC: path };
for (let i = 0; i < 40; i++) closes[`M${i}`] = new Map([[iso(T), 100], [iso(T + 24 * HOUR), 102]]);
const row = { id: 1, config_id: 'exhaustion20', symbol: 'ABC', dir: -1, cast_at: iso(T), entry_price: 100, horizon_hours: 24 };

test('a 24-hour call is judged at the close 24 hours after its entry, not at whatever price a run finds', () => {
  assert.equal(surgeExitAt(row.cast_at, 24), iso(T + 24 * HOUR));
  assert.equal(scoreCast(row, closes, T + 24 * HOUR + 600_000), null, 'the closing hour is still open');
  for (const late of [25, 27, 29]) {
    const r = scoreCast(row, closes, T + late * HOUR + 60_000);
    assert.equal(r.exit, 90); assert.equal(r.outcome, 'correct'); assert.ok(Math.abs(r.pct + 10) < 1e-9);
    assert.ok(Math.abs(r.market.marketMovePct - (40 * 2 - 10) / 41) < 1e-9, 'the market over the same hours');
  }
  const gone = { ...closes, ABC: new Map([...path].filter(([t]) => t !== iso(T + 24 * HOUR))) };
  assert.equal(scoreCast(row, gone, T + 29 * HOUR), null, 'no candle for that hour: left open, never guessed');
  assert.equal(scoreCast(row, {}, T + 29 * HOUR), null, 'a coin no longer scanned stays open');
});

test('scoring writes each call once, only after its closing hour has ended', async () => {
  const d = db(), query = via(d);
  d.prepare(`INSERT INTO surge_signal_log (config_id, symbol, dir, cast_at, entry_price, horizon_hours, notified) VALUES ('exhaustion20','ABC',-1,?,100,24,1)`).run(iso(T));
  const go = (h) => scoreMatured({ nowIso: iso(T + h * HOUR + 60_000), closesBySymbol: closes, env: {}, query, log: () => {} });
  assert.equal(await go(24), 0); assert.equal(await go(25), 1); assert.equal(await go(28), 0);
  const r = d.prepare('SELECT outcome, exit_price, market_n FROM surge_signal_log').get();
  assert.deepEqual({ ...r }, { outcome: 'correct', exit_price: 90, market_n: 41 });
});

test('"you hold it" means an open long seen in the last hours, and it never reaches the public list', async () => {
  const now = T, rows = [
    { symbol: 'AAAUSDT', position_amt: 5, observed_at: iso(now - HOUR) },
    { symbol: '1000BBBUSDT', position_amt: 5, observed_at: iso(now - HOUR) },
    { symbol: 'CCCUSDT', position_amt: -5, observed_at: iso(now - HOUR) },
    { symbol: 'DDDUSDT', position_amt: 5, observed_at: iso(now - (HELD_MAX_AGE_HOURS + 1) * HOUR) }
  ], logs = [];
  const { watch, held } = await loadCoinSets({ env: {}, query: async () => rows, nowMs: now, log: (m) => logs.push(m) });
  assert.deepEqual([...held].sort(), ['AAA', 'BBB'], 'a short is not a holding to sell, an old snapshot is not a holding');
  assert.ok(watch.has('NEAR') && watch.has('XLM'));
  assert.ok(![...held].some((s) => watch.has(s)), 'the page lists followed coins only');
  assert.deepEqual(logs, []);
  const down = await loadCoinSets({ env: {}, query: async () => { throw new Error('D1 down'); }, log: (m) => logs.push(m) });
  assert.equal(down.held.size, 0); assert.ok(down.watch.size >= 9); assert.match(logs[0], /unavailable/);
});

test('a missing futures reading never silences a warning that could be in the strongest class', () => {
  const g = (score, futuresGap = null) => ({ score, futuresGap });
  assert.equal(warningToPhone({ symbol: 'ZZZ', strength: g(3), futuresUnread: true }), true);
  assert.equal(warningToPhone({ symbol: 'ZZZ', strength: g(2), futuresUnread: true }), false);
  assert.equal(warningToPhone({ symbol: 'ZZZ', strength: undefined, futuresUnread: true }), true, 'the grade itself failed');
  assert.equal(warningToPhone({ symbol: 'ZZZ', strength: g(4), futuresUnread: false }), false, 'read, and the coin has no futures');
  assert.equal(warningToPhone({ symbol: 'ZZZ', strength: g(4, -0.01) }), true);
});

test('when a burst needs two pushes, only the coins of an accepted push are marked sent', async () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ symbol: `C${i}`, line: `C${i} ${'x'.repeat(150)}`, cfg: { id: 'exhaustion20' },
    h: { symbol: `C${i}`, features: { at: iso(T) } }, push: { title: 't', message: 'm', priority: 'high', tags: [] } }));
  const batches = batchPushes(items, { noun: 'Volume exhaustion', footer: 'f' }), marked = [], seen = [];
  assert.ok(batches.length > 1);
  let sent = 0;
  for (const { push, items: part } of batches) {
    sent += await deliverSurgeBatch(part, push, { env: {}, query: async (_e, _s, p) => { marked.push(p[1]); }, notify: async (p) => { seen.push(p); return seen.length !== 2; } });
  }
  assert.equal(sent, items.length - batches[1].items.length);
  assert.ok(batches[1].items.every((i) => !marked.includes(i.symbol)), 'the refused ones can go out on the next scan');
  assert.ok(seen.every((p) => Buffer.byteLength(p.message) <= NTFY_BODY_LIMIT));
});

test('the scan itself uses these: no price-now scoring, no fill history, no silent insert', () => {
  const src = readFileSync(new URL('./scripts/live-scan.mjs', import.meta.url), 'utf8');
  assert.match(src, /scoreMatured\(\{ nowIso, closesBySymbol/); assert.match(src, /loadCoinSets\(/);
  assert.doesNotMatch(src, /spot_bot_fills|combinePushes/);
  assert.match(src, /futuresUnread: h\.futuresUnread/);
});

test('invalid input stays ungraded and nonfinite peers cannot pollute the benchmark',async()=>{
  for (const bad of [{cast_at:'bad'},{cast_at:iso(T+1)},{entry_price:Infinity},{entry_price:true},
                     {dir:0},{horizon_hours:0},{horizon_hours:1.5}]) {
    assert.equal(scoreCast({...row,...bad},closes,T+26*HOUR),null);
  }
  const broken=new Map([[iso(T),100],[iso(T+24*HOUR),Infinity]]);
  assert.equal(scoreCast(row,{...closes,ABC:broken},T+26*HOUR),null);
  const r=scoreCast(row,{...closes,BROKEN:broken},T+26*HOUR);
  assert.equal(r.market.n,41);
  assert.ok(Number.isFinite(r.market.marketMovePct));
  const {held}=await loadCoinSets({nowMs:T,query:async()=>[
    {symbol:'FAKEUSDT',observed_at:iso(T+HOUR),position_amt:1},
    {symbol:'BADUSDT',observed_at:iso(T),position_amt:Infinity},
    {symbol:'BOOLUSDT',observed_at:iso(T),position_amt:true}
  ]});
  assert.equal(held.size,0);
});

import {currentSurgeBars} from './scripts/surge-scoring.mjs';
test('the volume scanner cannot mistake an older or broken series for the current hour',()=>{
  const bars=Array.from({length:60},(_,i)=>({openTime:iso(T+(i-59)*HOUR),open:2,close:2,high:3,low:1,trades:55,quoteVolume:700}));
  const read=b=>currentSurgeBars(b,T+300000);
  assert.equal(read(bars).length,60);
  assert.equal(read(bars.slice(0,-1)).length,0);
  assert.equal(read([...bars,{...bars.at(-1),openTime:iso(T+HOUR)}]).length,0);
  assert.equal(read(bars.toSpliced(40,1)).length,19);
  assert.equal(read(bars.toSpliced(40,0,bars[40])).length,19);
  for(const patch of [{trades:-1},{quoteVolume:NaN},{high:1},{low:4},{trades:0,quoteVolume:0,high:2,low:2}]){
    assert.equal(read(bars.with(58,{...bars[58],...patch})).length,1);
  }
  assert.equal(read(bars.with(59,{...bars[59],trades:0,quoteVolume:0,high:2,low:2})).length,60);
});
