import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RELAY_COINS, RELAY_MIN_TRADES_24H, deliverPushes, packQuotes, runRelay } from './scripts/quote-relay.mjs';
import { BINANCE_LIVE_MIN_TRADES_24H, DAY_ZONE_SYMBOLS, buildLivePrices, fetchDayZoneLowQuotes, loadDayLowRecord, relayed, relayedDayZoneQuotes, attachDayRange, mergeLivePrices, updateSessionExtremes, carryForwardCollapsedClasses, dispatchDayZoneAlerts, notifyBestHours, scoreDayLowAlerts, sendPush } from './worker.js';

const MIN = 60_000, DAY = 86_400_000;
// D1 as the Worker sees it, over real SQLite with the production migrations.
function d1() {
  const db = new DatabaseSync(':memory:');
  for (const f of ['0065_day_low_alerts', '0067_live_quotes', '0068_push_outbox', '0069_push_dedupe_record']) db.exec(readFileSync(new URL(`./migrations/${f}.sql`, import.meta.url), 'utf8'));
  const prepare = (sql) => { const bound = (args) => ({ bind: (...a) => bound(a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) }); return bound([]); };
  const query = async (sql, params = []) => (/^\s*SELECT/.test(sql) ? db.prepare(sql).all(...params) : (db.prepare(sql).run(...params), []));
  return { db, query, env: { FCS_DB: { prepare, batch: async (xs) => Promise.all(xs.map((x) => x.run())) } }, write: async (st) => { for (const s of st) db.prepare(s.sql).run(...s.params); } };
}
const ticker = (s, price, at, over = {}) => ({ symbol: `${s}USDT`, lastPrice: String(price), openPrice: String(price / 1.02), closeTime: at, count: 5000, ...over });
// Today down 6% with a busy tape, so a Buy watch coin is in its band.
const exchange = (now, { fail = () => false, price = 94 } = {}) => async (url) => {
  if (fail(url)) throw new Error('HTTP 503');
  if (url.includes('ticker/24hr')) return RELAY_COINS.map((c) => ticker(c, price, now - 2000));
  const start = Math.floor(now / DAY) * DAY;
  if (url.includes('interval=1d')) return [2, 1, 0].map((d) => [start - d * DAY, '100', '101', String(90 - d), '95', '1', 0, '1', 9]);
  const bars = []; for (let t = start; t <= now; t += 5 * MIN) bars.push([t, '100', '100', String(price - 0.1), String(price), '10', 0, '1000000.7', 50]);
  return bars;
};
const quiet = { log: () => {} };

test('the relay covers exactly the coins and the trade floor the Worker uses', () => {
  assert.deepEqual([...RELAY_COINS].sort(), [...DAY_ZONE_SYMBOLS].sort());
  assert.equal(RELAY_MIN_TRADES_24H, BINANCE_LIVE_MIN_TRADES_24H);
});

test('thin pairs, zero prices, odd names and quotes without a time are left out', () => {
  const q = packQuotes([ticker('BTC', 100, 5), ticker('THIN', 1, 5, { count: 40 }), ticker('ORCA', 0, 5), ticker('X', 1, undefined), { symbol: 'BTCEUR', lastPrice: '1', closeTime: 5, count: 9e9 }, null].filter(Boolean));
  assert.deepEqual(q, { BTC: [100, 2, 5] }); assert.deepEqual(packQuotes({ code: -1 }), {});
});

test('live prices come from the stored feed, without asking Binance from Cloudflare', async () => {
  const { env, write } = d1(), now = Date.now();
  await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  const payload = { generated_at: new Date(now - 30 * MIN).toISOString(), binanceSpotSymbols: ['BTC', 'XLM'], crypto: { favorites: [{ symbol: 'BTC', id: 'bitcoin', price: 95 }, { symbol: 'XLM', id: 'stellar', price: 95 }] } };
  const real = globalThis.fetch, asked = []; globalThis.fetch = async (u) => { asked.push(String(u)); throw new Error('HTTP 403'); };
  try {
    const p = await buildLivePrices(env, payload);
    assert.deepEqual([p.feed.live, p.feed.binance, p.crypto.XLM.price, p.crypto.XLM.at], [2, 2, 94, now - 2000]); assert.deepEqual(asked, []);
    // A stopped relay is refused by its time: the sources are asked, and the prices become honest copies.
    const { env: old, write: w2 } = d1(); await runRelay({ fetchJson: exchange(now - 20 * MIN), write: w2, now: now - 20 * MIN, ...quiet });
    const s = await buildLivePrices(old, payload);
    assert.equal(s.feed.live, 0); assert.equal(s.crypto.BTC.copied_from, payload.generated_at); assert.ok(asked.length >= 1);
  } finally { globalThis.fetch = real; }
});

test('the Buy watch reads the stored bars and reaches the same answer as asking Binance directly', async () => {
  const now = Date.parse('2026-12-20T18:05:05Z'), at = now - 20_000, iso = new Date(now).toISOString(), { env, write } = d1();
  await runRelay({ fetchJson: exchange(at), write, now: at, ...quiet });
  const norms = Array.from({ length: 24 }, () => ({ day: 1e6, hour: 1e5 }));
  const zones = { date: '2026-12-20', bySymbol: Object.fromEntries(['XLM', 'NEAR'].map((s) => [s, { open: 100, top: 106, bottom: 95, medianDownPct: 3, downLog: 0.05, source: 'binance-spot', volumeNorms: norms }])) };
  const relayedQuotes = await relayedDayZoneQuotes(env, zones, iso);
  const direct = await fetchDayZoneLowQuotes(zones, iso, async (url) => (url.includes('ticker/price') ? ['XLM', 'NEAR'].map((s) => ({ symbol: `${s}USDT`, price: '94' })) : exchange(at)(url)));
  assert.equal(relayedQuotes.XLM.price, 94); assert.ok(relayedQuotes.XLM.dayLow > 93.8 && relayedQuotes.XLM.dayRatio > 1.5);
  assert.deepEqual(Object.keys(relayedQuotes), ['XLM', 'NEAR']);
  for (const s of ['XLM', 'NEAR']) assert.ok(Math.abs(relayedQuotes[s].dayRatio / direct[s].dayRatio - 1) < 1e-5 && relayedQuotes[s].dayLow === direct[s].dayLow && relayedQuotes[s].price === direct[s].price);
  const midnight = '2026-12-21T00:00:05.000Z';
  const { env: e2, write: w2 } = d1(); await runRelay({ fetchJson: exchange(Date.parse(midnight) - 23_000), write: w2, now: Date.parse(midnight) - 23_000, ...quiet });
  assert.deepEqual(await relayedDayZoneQuotes(e2, { ...zones, date: '2026-12-21' }, midnight), {}, "yesterday's bars never stand in for today's");
  // Quotes failed this minute: the candles alone still carry the Buy watch (Codex review, 2026-12-21).
  const { db: d3, env: e3, write: w3 } = d1(); await runRelay({ fetchJson: exchange(at), write: w3, now: at, ...quiet }); d3.exec("DELETE FROM live_quotes WHERE name = 'spot-quotes'");
  const barsOnly = await relayedDayZoneQuotes(e3, zones, iso);
  assert.deepEqual(Object.keys(barsOnly), ['XLM', 'NEAR']); assert.equal(barsOnly.XLM.price, 94); assert.equal(barsOnly.XLM.dayLow, relayedQuotes.XLM.dayLow);
});

test('an overloaded database does not turn good prices back an hour', async () => {
  const { env, write } = d1(), now = Date.now();
  await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  const built = new Date(now - 50 * MIN).toISOString();
  const payload = { generated_at: built, binanceSpotSymbols: ['BTC', 'XLM'], crypto: { favorites: [{ symbol: 'BTC', id: 'bitcoin', price: 95 }, { symbol: 'XLM', id: 'stellar', price: 95 }] } };
  const good = await buildLivePrices(env, payload);
  let reads = 0; const failing = (times) => ({ FCS_DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => {
    if (reads++ < times) throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
    return env.FCS_DB.prepare(sql).bind(...a).first(); } }) }) } });
  // The cron waits the window out.
  const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...x) => real(f, ms >= 1000 && ms <= 8000 ? 1 : ms, ...x);
  let waited; try { waited = await withFetch(refused, () => buildLivePrices(failing(2), payload, { retryUntil: now + 20_000 }));
  } finally { globalThis.setTimeout = real; }
  assert.equal(waited.feed.live, 2); assert.equal(waited.feed.kept, undefined); assert.equal(reads, 3);
  // Still refused: the last good quotes stay, with their own time.
  const previous = { ...good, crypto: { BTC: { ...good.crypto.BTC, at: now - 7 * MIN }, XLM: { ...good.crypto.XLM, at: now - 6 * MIN } } };
  const kept = await withFetch(refused, () => buildLivePrices(failing(99), payload, { previous }));
  assert.deepEqual([kept.feed.live, kept.feed.kept, kept.feed.copied], [2, ['BTC', 'XLM'], []]);
  assert.equal(kept.crypto.BTC.at, now - 7 * MIN); assert.equal(kept.generated_at, new Date(now - 7 * MIN).toISOString(), 'the layer says how old it is');
  // A quote past 15 minutes, a copy, or one far from the build's price is not kept.
  for (const bad of [{ ...good.crypto.BTC, at: now - 16 * MIN }, { ...good.crypto.BTC, copied_from: built }, { ...good.crypto.BTC, price: 200 }, { ...good.crypto.BTC, id: 'another-coin' }]) {
    const p = await withFetch(refused, () => buildLivePrices(failing(99), payload, { previous: { crypto: { BTC: bad } } }));
    assert.deepEqual([p.feed.live, p.crypto.BTC.copied_from, p.generated_at], [0, built, built]);
  }
  // Any other database error is not waited for.
  reads = 0; const broken = { FCS_DB: { prepare: () => ({ bind: () => ({ first: async () => { reads++; throw new Error('no such table'); } }) }) } };
  await withFetch(refused, () => relayed(broken, 'spot-quotes', now, 5 * MIN, now + 60_000)); assert.equal(reads, 1);
});

test('waiting for the database has one limit for all reads, and the wait counts as age', async () => {
  const { env, write } = d1(), now = Date.now(); await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  let reads = 0; const busy = { FCS_DB: { prepare: () => ({ bind: () => ({ first: async () => { reads++; throw new Error('D1 DB is overloaded.'); } }) }) } };
  await withFetch(refused, () => relayed(busy, 'spot-quotes', now, 5 * MIN, Date.now() + 500)); assert.equal(reads, 1, 'no wait past the shared deadline');
  await withFetch(refused, () => relayed(busy, 'spot-quotes', now)); assert.equal(reads, 2, 'a page request never waits');
  // Stored 4:59.5 ago by the caller's clock; the answer takes a second.
  const slow = { FCS_DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { await new Promise((r) => setTimeout(r, 1000)); return env.FCS_DB.prepare(sql).bind(...a).first(); } }) }) } };
  const asked = now + 5 * MIN - 500;
  assert.ok(await relayed(env, 'spot-quotes', asked)); assert.equal(await withFetch(refused, () => relayed(slow, 'spot-quotes', asked)), null);
});

test("another coin's price never lands on a row with the same ticker", () => {
  const now = Date.now(), built = new Date(now - 60_000).toISOString();
  const board = (id) => ({ generated_at: built, crypto: { breakout: [{ symbol: 'AERO', id, price: 10 }] } });
  const live = { generated_at: new Date(now).toISOString(), crypto: { AERO: { price: 11, at: now, id: 'aerodrome-finance' } } };
  assert.equal(mergeLivePrices(board('aerodrome-finance'), live).crypto.breakout[0].price, 11);
  assert.equal(mergeLivePrices(board('another-aero'), live).crypto.breakout[0].price, 10);
  const range = (id) => attachDayRange({ ...board(id), dailyRange: {} }, live, { date: built.slice(0, 10), bySymbol: {} });
  assert.equal(range('another-aero').dayRange, undefined);
  // A coin that is not on the board, with a day still stored for the ticker's last owner.
  const btc = (id) => attachDayRange({ generated_at: built, crypto: {}, dailyRange: { BTC: { medianPct: 3, samples: 500 } } },
    { crypto: { BTC: { price: 100, at: now, id: 'bitcoin' } } }, { date: new Date(now).toISOString().slice(0, 10), bySymbol: { 'crypto|BTC': { id, open: 99, high: 101, low: 98, last: 100 } } });
  assert.ok(btc('bitcoin').dayRange); assert.equal(btc('old').dayRange, undefined);
});

test('a new coin under an old ticker starts its own day', () => {
  const iso = '2026-12-23T12:00:00Z', at = Date.parse(iso), tick = (id, price) => ({ crypto: { AERO: { id, price, at } } });
  const first = updateSessionExtremes(null, tick('old-aero', 10), iso);
  assert.deepEqual(updateSessionExtremes(first, tick('old-aero', 11), iso).bySymbol['crypto|AERO'], { id: 'old-aero', open: 10, high: 11, low: 10, last: 11 });
  assert.deepEqual(updateSessionExtremes(first, tick('new-aero', 11), iso).bySymbol['crypto|AERO'], { id: 'new-aero', open: 11, high: 11, low: 11, last: 11 });
});

test('a carried board keeps the Binance matches it was built with', () => {
  const now = Date.now(), old = { generated_at: new Date(now - 3600_000).toISOString(), binanceSpotSymbols: ['BTC'], crypto: { universe: 200, breakout: [] } };
  const next = { generated_at: new Date(now).toISOString(), binanceSpotSymbols: ['BTC', 'AERO'], crypto: { universe: 70, breakout: [] } };
  assert.deepEqual(carryForwardCollapsedClasses(next, old, now).binanceSpotSymbols, ['BTC']);
  assert.deepEqual(carryForwardCollapsedClasses({ ...next, crypto: { universe: 190 } }, old, now).binanceSpotSymbols, ['BTC', 'AERO']);
});

test('day-zone data that expires while the other half is awaited is not used', async () => {
  const day = '2026-12-23', now = `${day}T00:07:39.000Z`, ms = Date.parse(now), start = Date.parse(`${day}T00:00:00Z`);
  const zones = { date: day, bySymbol: { XLM: { source: 'binance-spot', open: 100, bottom: 95, medianDownPct: 3 } } };
  const read = (slow, age) => relayedDayZoneQuotes({ FCS_DB: { prepare: () => ({ bind: (name) => ({ first: async () => {
    if (name === slow) await new Promise((r) => setTimeout(r, 1000));
    return { observed_at: new Date(ms - (name === slow ? 0 : age)).toISOString(), body: name === 'spot-quotes' ? '{"quotes":{"XLM":[94]}}' : JSON.stringify({ bars: { XLM: [[start, 94, 94, 1, 1], [start + 300_000, 94, 94, 1, 1]] } }) };
  } }) }) } }, zones, now);
  const asked = []; const none = async (u) => { asked.push(u); return refused(u); };
  await withFetch(none, () => read('spot-quotes', 4 * MIN)); assert.equal(asked.length, 0, 'fresh bars are used');
  await withFetch(none, () => read('spot-quotes', 5 * MIN - 500)); assert.ok(asked.length > 0, 'expired bars are not');
});

test('an older quote does not hide a newer candle in the buy band', async () => {
  const day = '2026-12-23', start = Date.parse(`${day}T00:00:00Z`), nowIso = `${day}T00:06:00.000Z`;
  const z = { source: 'binance-spot', open: 100, bottom: 95, medianDownPct: 3 }, zones = { date: day, bySymbol: { XLM: z } };
  const bars = { XLM: [[start, 93, 94, 1e6, 5], [start + 300_000, 93, 94, 1e6, 5]] };
  const direct = await fetchDayZoneLowQuotes(zones, nowIso, null, { quotes: {}, bars });
  const hidden = await fetchDayZoneLowQuotes(zones, nowIso, null, { quotes: { XLM: [100] }, bars });
  assert.equal(direct.XLM?.price, 94); assert.deepEqual(hidden, direct);
});

test('past Buy watch pushes are scored from the stored days', async () => {
  const now = Date.parse('2026-12-20T18:03:42Z'), { db, env, write } = d1();
  await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  db.prepare("INSERT INTO day_low_alerts (alert_date, symbol, stage, sent_at, price, source, minutes_left) VALUES ('2026-12-19', 'XLM', 'near', '2026-12-19T18:00:00Z', 90, 'binance-spot', 100)").run();
  const days = (await relayed(env, 'spot-days', now)).days;
  await scoreDayLowAlerts(env.FCS_DB, new Date(now).toISOString(), async () => { throw new Error('HTTP 403'); }, days);
  assert.equal(db.prepare('SELECT final_low FROM day_low_alerts').get().final_low, 89);
  assert.equal(days.XLM.length, 2, 'the day still running is not a completed one');
});

test('a bad answer never replaces a good row, a late one never replaces a newer, and one coin or supplier failing does not stop the rest', async () => {
  const now = Date.parse('2026-12-20T18:10:42Z'), { db, write } = d1(), stored = () => db.prepare('SELECT name, observed_at FROM live_quotes ORDER BY name').all().map((r) => `${r.name} ${r.observed_at.slice(11, 19)}`);
  await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  assert.deepEqual(stored(), ['spot-bars 18:10:42', 'spot-quotes 18:10:42'], 'days only twice an hour');
  await assert.rejects(runRelay({ fetchJson: async (u) => (u.includes('ticker') ? [] : exchange(now)(u)), write, now: now + MIN, ...quiet }), /usable quotes/);
  assert.deepEqual(stored(), ['spot-bars 18:11:42', 'spot-quotes 18:10:42'], 'good candles are kept when the quotes are bad, and the job still fails');
  await assert.rejects(runRelay({ fetchJson: exchange(now, { fail: (u) => u.includes('ticker') }), write, now: now + MIN, ...quiet }), /503/);
  await runRelay({ fetchJson: exchange(now), write, now: now - MIN, ...quiet });
  assert.deepEqual(stored(), ['spot-bars 18:11:42', 'spot-quotes 18:10:42']);
  const r = await runRelay({ fetchJson: exchange(now, { fail: (u) => u.includes('symbol=XLMUSDT') }), write, now: now + 2 * MIN, ...quiet });
  assert.equal(Object.keys(r.bars).length, RELAY_COINS.length - 1); assert.match(r.failed[0], /XLM: HTTP 503/);
});

test('a missing table, an unreadable row or a future time is no feed, not an error', async () => {
  const { db, env } = d1(), now = Date.now(); const real = console.error; console.error = () => {};
  try {
    assert.equal(await relayed(env, 'spot-quotes', now), null);
    db.prepare("INSERT INTO live_quotes VALUES ('spot-quotes', ?, '{}')").run(new Date(now + DAY).toISOString());
    assert.equal(await relayed(env, 'spot-quotes', now), null);
    db.exec('DROP TABLE live_quotes'); assert.equal(await relayed(env, 'spot-quotes', now), null); assert.equal(await relayed({}, 'spot-quotes'), null);
  } finally { console.error = real; }
});

const withFetch = async (fake, f) => { const real = [globalThis.fetch, console.warn, console.error]; globalThis.fetch = fake; console.warn = console.error = () => {}; try { return await f(); } finally { [globalThis.fetch, console.warn, console.error] = real; } };
const refused = async () => new Response('limit', { status: 429 });

test('a push the phone service refuses is left for the host, which sends it once', async () => {
  const { db, query, env } = d1(), now = Date.parse('2026-12-20T18:00:05Z'), iso = new Date(now).toISOString(); env.NTFY_TOPIC = 't';
  const note = { title: 'Buy watch: XLM', message: 'near the low', priority: 'high', tags: ['a', 'b'], click: 'https://x' };
  assert.equal((await withFetch(async () => new Response('ok'), () => sendPush(env, note, iso)))?.how, 'sent');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_outbox').get().n, 0);
  for (const bad of [refused, async () => { throw new Error('The operation was aborted'); }]) assert.equal((await withFetch(bad, () => sendPush(env, note, iso)))?.how, 'queued');
  const got = [], post = async (x) => { got.push(x); };
  assert.equal(await deliverPushes({ query, post, now: now + 37_000, ...quiet }), 2); assert.deepEqual(got, [note, note]);
  assert.equal(await deliverPushes({ query, post, now: now + 97_000, ...quiet }), 0);
  assert.equal(await withFetch(refused, () => sendPush({ NTFY_TOPIC: 't' }, note, iso)), null, 'no database: the caller must try again');
});

test('a failed send is tried again, a late one is never sent, and one bad push does not hold up the next', async () => {
  const { db, query, env } = d1(), now = Date.parse('2026-12-20T18:00:05Z'); env.NTFY_TOPIC = 't';
  for (const title of ['first', 'second']) await withFetch(refused, () => sendPush(env, { title, message: 'm' }, new Date(now).toISOString()));
  const got = [], post = async (x) => { if (x.title === 'first' && !got.includes('second')) throw new Error('ntfy HTTP 429'); got.push(x.title); };
  await assert.rejects(deliverPushes({ query, post, now: now + 37_000, ...quiet }), /ntfy HTTP 429/); assert.deepEqual(got, ['second']);
  await deliverPushes({ query, post, now: now + 97_000, ...quiet }); assert.deepEqual(got, ['second', 'first']);
  await withFetch(refused, () => sendPush(env, { title: 'old', message: 'm' }, new Date(now).toISOString()));
  assert.equal(await deliverPushes({ query, post, now: now + 11 * MIN, ...quiet }), 0); assert.deepEqual(got, ['second', 'first']);
  // A lost "sent" note repeats a push a few times, not for ever.
  await withFetch(refused, () => sendPush(env, { title: 'again', message: 'm' }, new Date(now).toISOString()));
  const forgetful = async (sql, p) => { if (/SET sent_at/.test(sql)) throw new Error('database busy'); return query(sql, p); };
  for (let i = 1; i < 9; i++) await deliverPushes({ query: forgetful, post, now: now + i * MIN, ...quiet }).catch(() => {});
  assert.equal(got.filter((t) => t === 'again').length, 5);
  assert.equal(db.prepare("SELECT attempts FROM push_outbox WHERE json_extract(body, '$.title') = 'again'").get().attempts, 5);
});

test('a refused Buy watch push is queued once and not raised again, and a lost best-hour push is not counted as sent', async () => {
  const { db, env } = d1(), iso = '2026-12-20T18:05:05.000Z', kv = new Map(); env.NTFY_TOPIC = 't';
  env.FCS_CACHE = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } };
  const zones = { date: '2026-12-20', bySymbol: { XLM: { open: 100, top: 106, bottom: 95, medianUpPct: 3, upLog: 0.05, medianDownPct: 3, downLog: 0.05, source: 'binance-spot' } } };
  const quote = async () => ({ XLM: { price: 94, dayLow: 93.9, dayRatio: 3, hourRatio: 3, source: 'binance-spot' } });
  const run = () => withFetch(refused, () => dispatchDayZoneAlerts(env, { dayZones: zones }, { crypto: {} }, iso, quote));
  assert.equal(await run(), 1); assert.equal(await run(), 0);
  const rows = db.prepare('SELECT body FROM push_outbox').all().map((r) => JSON.parse(r.body));
  assert.equal(rows.length, 1); assert.match(rows[0].title, /XLM/);
  const due = () => [{ symbol: 'XLM', assetClass: 'crypto', kind: 'buy', minutesUntil: 9, stateKey: 'k', window: { label: 'x', meanPct: 1, n: 9, t: 3, winRate: 60, beatsCosts: true } }];
  const lost = due(); assert.equal(await withFetch(refused, () => notifyBestHours({ NTFY_TOPIC: 't' }, lost, iso)), 0); assert.equal(lost[0].delivered, false);
  const kept = due(); assert.equal(await withFetch(refused, () => notifyBestHours(env, kept, iso)), 1); assert.equal(kept[0].delivered, true);
});

test('one alert is queued once, an unsent one stays out of the record, and nothing goes out after its time (Codex review, 2026-12-21)', async () => {
  const { db, query, env } = d1(), now = Date.parse('2026-12-20T18:50:05Z'), iso = new Date(now).toISOString(); env.NTFY_TOPIC = 't';
  const note = { title: 'Buy watch: XLM', message: 'm' }, n = () => db.prepare('SELECT COUNT(*) n FROM push_outbox').get().n;
  const ids = []; for (let i = 0; i < 8; i++) ids.push((await withFetch(refused, () => sendPush(env, note, new Date(now + i * MIN).toISOString(), { key: 'day-zone|x' })))?.id);
  assert.equal(n(), 1, 'eight ticks, one queued push'); assert.ok(ids.every((id) => id === ids[0] && id > 0));
  const renewed = await withFetch(refused, () => sendPush(env, note, new Date(now + 11 * MIN).toISOString(), { key: 'day-zone|x' }));
  assert.equal(n(), 1); assert.equal(renewed.id, ids[0]); assert.equal(db.prepare('SELECT queued_at FROM push_outbox').get().queued_at, new Date(now + 11 * MIN).toISOString(), 'an expired unsent copy is renewed, not doubled');
  assert.equal(await withFetch(refused, () => sendPush(env, note, iso, { expiresAt: new Date(now - 1).toISOString() })), null, 'a push already past its time is not queued');
  // A Buy watch alert that never reached the phone stays out of the live record; once sent, it counts.
  const zones = { date: '2026-12-20', bySymbol: { XLM: { open: 100, top: 106, bottom: 95, medianUpPct: 3, upLog: 0.05, medianDownPct: 3, downLog: 0.05, source: 'binance-spot' } } };
  env.FCS_CACHE = { get: async () => null, put: async () => {} };
  db.exec('DELETE FROM push_outbox');
  await withFetch(refused, () => dispatchDayZoneAlerts(env, { dayZones: zones }, { crypto: {} }, iso, async () => ({ XLM: { price: 94, dayLow: 93.9, dayRatio: 3, hourRatio: 3, source: 'binance-spot' } })));
  const alert = db.prepare('SELECT outbox_id FROM day_low_alerts').get(); assert.ok(alert.outbox_id > 0);
  db.prepare("UPDATE day_low_alerts SET alert_date = '2026-12-20', final_low = 93").run();
  assert.equal((await loadDayLowRecord(env.FCS_DB)).n, 0, 'queued, not delivered: not in the record');
  db.prepare('UPDATE push_outbox SET sent_at = ?').run(iso); assert.equal((await loadDayLowRecord(env.FCS_DB)).n, 1);
  // An up-hour push names the clock time and is dropped once the hour has started, even while the host is mid-delivery.
  db.exec('DELETE FROM push_outbox');
  await withFetch(refused, () => sendPush(env, { title: 'first', message: 'm' }, iso));
  const due = [{ symbol: 'XLM', assetClass: 'crypto', kind: 'buy', minutesUntil: 10, stateKey: 'k', window: { label: 'x', meanPct: 1, n: 9, t: 3, winRate: 60, beatsCosts: true } }];
  await withFetch(refused, () => notifyBestHours(env, due, iso));
  const q = db.prepare("SELECT expires_at, body FROM push_outbox WHERE dedupe_key = 'best-hour|k'").get();
  assert.equal(JSON.parse(q.body).title, 'XLM up hour starts 19:00 UTC'); assert.match(JSON.parse(q.body).message, /strongest up hour at 19:00 UTC/); assert.equal(q.expires_at, '2026-12-20T19:00:00.000Z');
  const got = []; let t = Date.parse('2026-12-20T18:59:58Z');
  const slow = async (x) => { got.push(x.title); t += 5000; };
  assert.equal(await deliverPushes({ query, post: slow, now: t, clock: () => t, ...quiet }), 1);
  assert.deepEqual(got, ['first'], 'the first send ran past 19:00, so the up-hour push behind it is not sent late');
  // A slow database between the look and the send: the time is checked again just before sending.
  db.exec('DELETE FROM push_outbox'); await withFetch(refused, () => notifyBestHours(env, due, iso)); t = Date.parse('2026-12-20T18:59:58Z'); got.length = 0;
  const busy = async (sql, p) => { if (/attempts = attempts \+ 1/.test(sql)) t += 5000; return query(sql, p); };
  assert.equal(await deliverPushes({ query: busy, post: slow, now: t, clock: () => t, ...quiet }), 0); assert.deepEqual(got, []);
});

test('the record counts an alert from when the host delivered it, and the migration links the alerts logged before', async () => {
  const { db, query, env } = d1(), iso = '2026-12-20T22:50:57.435Z'; env.NTFY_TOPIC = 't';
  env.FCS_CACHE = { get: async () => null, put: async () => {} };
  const zones = { date: '2026-12-20', bySymbol: { XLM: { open: 100, top: 106, bottom: 95, medianUpPct: 3, upLog: 0.05, medianDownPct: 3, downLog: 0.05, source: 'binance-spot' } } };
  await withFetch(refused, () => dispatchDayZoneAlerts(env, { dayZones: zones }, { crypto: {} }, iso, async () => ({ XLM: { price: 94, dayLow: 93.9, dayRatio: 3, hourRatio: 3, source: 'binance-spot' } })));
  assert.equal(db.prepare('SELECT delivered_at FROM day_low_alerts').get().delivered_at, null);
  const t = Date.parse('2026-12-20T22:51:43.094Z');
  await deliverPushes({ query, post: async () => {}, now: t - 900, clock: () => t, ...quiet });
  assert.equal(db.prepare('SELECT delivered_at FROM day_low_alerts').get().delivered_at, '2026-12-20T22:51:43.094Z');
  db.prepare("UPDATE day_low_alerts SET final_low = 93, sent_at = '2026-12-20T17:59:00Z', delivered_at = '2026-12-20T18:00:30Z'").run();
  assert.deepEqual([(await loadDayLowRecord(env.FCS_DB)).late.n, (await loadDayLowRecord(env.FCS_DB)).early.n], [1, 0], 'queued before 18:00, delivered after: a late alert');
  // Before 0069: the queued copy and the alert carry the same time, written by one dispatch.
  const old = new DatabaseSync(':memory:');
  for (const f of ['0065_day_low_alerts', '0068_push_outbox']) old.exec(readFileSync(new URL(`./migrations/${f}.sql`, import.meta.url), 'utf8'));
  const alert = old.prepare("INSERT INTO day_low_alerts (alert_date, symbol, stage, sent_at, price, source) VALUES ('2026-12-20', ?, 'at', ?, 1, 'binance-spot')");
  alert.run('XLM', '2026-12-20T22:50:57.435Z'); alert.run('SOL', '2026-12-20T22:55:57.009Z'); alert.run('XRP', '2026-12-20T22:55:57.009Z'); alert.run('HBAR', '2026-12-20T23:10:00.000Z'); alert.run('ARB', '2026-12-20T23:20:00.000Z');
  const box = old.prepare('INSERT INTO push_outbox (queued_at, expires_at, body, sent_at) VALUES (?, ?, ?, ?)');
  box.run('2026-12-20T22:50:57.435Z', '2026-12-20T23:00:57.435Z', JSON.stringify({ title: 'Buy watch: XLM $0.1150 near the low for the day' }), '2026-12-20T22:51:42.186Z');
  box.run('2026-12-20T22:55:57.009Z', '2026-12-20T23:05:57.009Z', JSON.stringify({ title: 'Buy watch: SOL, XRP near the low for the day' }), '2026-12-20T22:56:42.192Z');
  box.run('2026-12-20T23:10:00.000Z', '2026-12-20T23:20:00.000Z', JSON.stringify({ title: 'Buy watch: HBAR near the low for the day' }), null);
  old.exec(readFileSync(new URL('./migrations/0069_push_dedupe_record.sql', import.meta.url), 'utf8'));
  assert.deepEqual(old.prepare('SELECT symbol, delivered_at FROM day_low_alerts ORDER BY sent_at').all().map((r) => [r.symbol, r.delivered_at]),
    [['XLM', '2026-12-20T22:51:42.186Z'], ['SOL', '2026-12-20T22:56:42.192Z'], ['XRP', '2026-12-20T22:56:42.192Z'], ['HBAR', null], ['ARB', null]], 'never sent, or no queued copy: no delivery to count');
});

test('a signal already queued is not pushed again in a group with other coins when the KV note was lost', async () => {
  const { db, env } = d1(), iso = '2026-12-20T18:05:05.000Z'; env.NTFY_TOPIC = 't';
  env.FCS_CACHE = { get: async () => null, put: async () => { throw new Error('KV down'); } };
  const z = { open: 100, top: 106, bottom: 95, medianUpPct: 3, upLog: 0.05, medianDownPct: 3, downLog: 0.05, source: 'binance-spot' };
  const zones = { date: '2026-12-20', bySymbol: { XLM: z, SOL: z } };
  const q = { price: 94, dayLow: 93.9, dayRatio: 3, hourRatio: 3, source: 'binance-spot' };
  const run = (coins, at) => withFetch(refused, () => dispatchDayZoneAlerts(env, { dayZones: zones }, { crypto: {} }, at, async () => Object.fromEntries(coins.map((c) => [c, q]))));
  const titles = () => db.prepare('SELECT body FROM push_outbox ORDER BY id').all().map((r) => JSON.parse(r.body).title);
  assert.equal(await run(['XLM'], iso), 1);
  db.exec('DELETE FROM day_low_alerts');
  assert.equal(await run(['XLM', 'SOL'], '2026-12-20T18:10:05.000Z'), 1, 'the queued copy alone remembers XLM');
  assert.deepEqual(titles().map((t) => /XLM/.test(t)), [true, false]); assert.match(titles()[1], /SOL/);
  db.exec('DELETE FROM push_outbox');
  assert.equal(await run(['SOL'], '2026-12-20T18:15:05.000Z'), 0, 'and the alert log alone remembers SOL');
});

test('a Buy watch that expired unsent fires again at its new price; a delivered one never does', async () => {
  const { db, query, env } = d1(), t0 = Date.parse('2026-12-20T18:05:05.000Z'), at = (min) => new Date(t0 + min * MIN).toISOString(); env.NTFY_TOPIC = 't';
  let kv = null; env.FCS_CACHE = { get: async () => kv, put: async (_k, v) => { kv = v; } };
  const zones = { date: '2026-12-20', bySymbol: { XLM: { open: 100, top: 106, bottom: 95, medianUpPct: 3, upLog: 0.05, medianDownPct: 3, downLog: 0.05, source: 'binance-spot' } } };
  const run = (min, price) => withFetch(refused, () => dispatchDayZoneAlerts(env, { dayZones: zones }, { crypto: {} }, at(min), async () => ({ XLM: { price, dayLow: price - 0.1, dayRatio: 3, hourRatio: 3, source: 'binance-spot' } })));
  const row = () => ({ ...db.prepare('SELECT price, sent_at, delivered_at FROM day_low_alerts').get() });
  assert.equal(await run(0, 94), 1);
  assert.equal(await run(5, 93.9), 0, 'still waiting for the host');
  assert.equal(await run(11, 93.5), 1, 'ten minutes on, unsent: the signal is still true, so it is told now');
  assert.deepEqual(row(), { price: 93.5, sent_at: at(11), delivered_at: null }, 'the record holds the price that was told');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_outbox').get().n, 1);
  await deliverPushes({ query, post: async () => {}, now: t0 + 12 * MIN, clock: () => t0 + 12 * MIN, ...quiet });
  for (const min of [13, 25, 60]) assert.equal(await run(min, 93.4), 0, `delivered: silent at ${min} minutes`);
  kv = null; assert.equal(await run(90, 93.4), 0, 'also when the KV note is lost');
  assert.deepEqual(row(), { price: 93.5, sent_at: at(11), delivered_at: at(12) });
  // Close to midnight the queued copy ends with the day it names.
  db.exec('DELETE FROM push_outbox; DELETE FROM day_low_alerts'); kv = null; await run(350, 94);
  assert.equal(db.prepare('SELECT expires_at FROM push_outbox').get().expires_at, '2026-12-21T00:00:00.000Z');
});

test('coins Binance lacks come from CoinGecko through the host, and its failure costs nothing else', async () => {
  const now = Date.now(), { db, env, write } = d1(), real = globalThis.fetch, asked = [];
  const payload = { generated_at: new Date(now - 30 * MIN).toISOString(), binanceSpotSymbols: ['BTC'], crypto: { favorites: [{ symbol: 'BTC', id: 'bitcoin', price: 95 }, { symbol: 'KAS', id: 'kaspa', price: 0.021 }, { symbol: 'SOON', id: 'soon-2', price: 0.2 }] } };
  const gecko = { kaspa: { usd: 0.0215, usd_24h_change: -3.5, last_updated_at: Math.floor(now / 1000) - 60 }, 'soon-2': { usd: 0, last_updated_at: Math.floor(now / 1000) } };
  const host = (list) => async (url) => (url.includes('/api/prices') ? { feed: { gecko: list } } : url.includes('coingecko') ? (asked.push(url), gecko) : exchange(now)(url));
  await runRelay({ fetchJson: host(['kaspa', 'soon-2', 'bad id?&x=1']), write, now, withGecko: true, ...quiet });
  assert.match(asked[0], /ids=kaspa,soon-2&/);
  const direct = [];
  const p = await withFetch(async (u) => { direct.push(String(u)); return new Response('limit', { status: 429 }); }, () => buildLivePrices(env, payload));
  assert.deepEqual(p.feed, { live: 2, total: 3, binance: 1, copied: ['SOON'], gecko: ['kaspa', 'soon-2'] });
  assert.equal(p.crypto.KAS.price, 0.0215); assert.match(direct[0], /ids=soon-2&/, 'only what the host could not get is asked for here');
  const r = await runRelay({ fetchJson: async (u) => { if (u.includes('/api/prices')) throw new Error('HTTP 500'); return exchange(now)(u); }, write, now: now + MIN, withGecko: true, ...quiet });
  assert.match(r.failed[0], /CoinGecko: HTTP 500/); assert.equal(Object.keys(r.bars).length, RELAY_COINS.length);
  assert.equal(db.prepare("SELECT observed_at FROM live_quotes WHERE name = 'coingecko-quotes'").get().observed_at, new Date(now).toISOString());
  assert.equal(globalThis.fetch, real);
});
