import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RELAY_COINS, RELAY_MIN_TRADES_24H, packQuotes, runRelay } from './scripts/quote-relay.mjs';
import { BINANCE_LIVE_MIN_TRADES_24H, DAY_ZONE_SYMBOLS, buildLivePrices, fetchDayZoneLowQuotes, relayed, relayedDayZoneQuotes, scoreDayLowAlerts } from './worker.js';

const MIN = 60_000, DAY = 86_400_000;
// D1 as the Worker sees it, over real SQLite with the production migrations.
function d1() {
  const db = new DatabaseSync(':memory:');
  for (const f of ['0065_day_low_alerts', '0067_live_quotes']) db.exec(readFileSync(new URL(`./migrations/${f}.sql`, import.meta.url), 'utf8'));
  const prepare = (sql) => { const bound = (args) => ({ bind: (...a) => bound(a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) }); return bound([]); };
  return { db, env: { FCS_DB: { prepare, batch: async (xs) => Promise.all(xs.map((x) => x.run())) } }, write: async (st) => { for (const s of st) db.prepare(s.sql).run(...s.params); } };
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

test('a bad answer never replaces a good row, a late one never replaces a newer, and one coin failing does not stop the rest', async () => {
  const now = Date.parse('2026-12-20T18:10:42Z'), { db, write } = d1(), stored = () => db.prepare('SELECT name, observed_at FROM live_quotes ORDER BY name').all().map((r) => `${r.name} ${r.observed_at.slice(11, 19)}`);
  await runRelay({ fetchJson: exchange(now), write, now, ...quiet });
  assert.deepEqual(stored(), ['spot-bars 18:10:42', 'spot-quotes 18:10:42'], 'days only twice an hour');
  await assert.rejects(runRelay({ fetchJson: async (u) => (u.includes('ticker') ? [] : exchange(now)(u)), write, now: now + MIN, ...quiet }), /usable quotes/);
  await assert.rejects(runRelay({ fetchJson: exchange(now, { fail: (u) => u.includes('ticker') }), write, now: now + MIN, ...quiet }), /503/);
  await runRelay({ fetchJson: exchange(now), write, now: now - MIN, ...quiet });
  assert.deepEqual(stored(), ['spot-bars 18:10:42', 'spot-quotes 18:10:42']);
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
