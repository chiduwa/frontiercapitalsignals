// Are the numbers the models read whole and current? Each case here is one that
// was live on 2026-12-23.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { usEarlyClose, yahooCloses, treasuryYields, parseYields } from './worker.js';
import { loadMarketReturn, loadRecentBars, loadYieldSpreadChange, treasuryBars, yahooRecentBars } from './scripts/archive.mjs';
import { DatabaseSync } from 'node:sqlite';
import { upsertChangedSql } from './scripts/d1-client.mjs';
import { dailyNeeded } from './scripts/daily-needed.mjs';
import { checkModelInputs, inputProblems, INPUT_FEEDS, lastSession } from './scripts/model-inputs.mjs';

const DAY = 86_400_000, s = (iso) => Date.parse(iso) / 1000;
// The shape Yahoo sent: high and low there, the close blank, the last price in meta.
const chart = ({ days, closes, traded, price, type = 'EQUITY', tz = 'America/New_York', offset = -18000, high = 345.6, low = 340.72 }) => ({
  timestamp: days.map((d) => s(`${d}T14:30:00Z`)),
  meta: { instrumentType: type, exchangeTimezoneName: tz, gmtoffset: offset, regularMarketPrice: price, regularMarketTime: s(traded) },
  indicators: { quote: [{ close: closes, open: closes.map(() => 342), high: closes.map(() => high), low: closes.map(() => low), volume: closes.map(() => 1e6) }] }
});
const aapl = (over = {}) => chart({ days: ['2026-12-18', '2026-12-21', '2026-12-22'], closes: [341, 342.01, null], traded: '2026-12-22T21:00:01Z', price: 341.54, ...over });

test('a blank newest close is the official last price of that same session', async () => {
  assert.deepEqual(await yahooCloses(aapl(), { final: true }), [341, 342.01, 341.54]);
  assert.deepEqual(await yahooCloses(aapl({ traded: '2026-12-21T21:00:01Z' })), [341, 342.01, null], "another day's price is not this day's close");
  assert.deepEqual(await yahooCloses(aapl({ price: 400 })), [341, 342.01, null], 'nor is a price outside the day');
  // From Codex's unfinished fourth review: the session listed twice, the second time blank.
  const again = aapl({ days: ['2026-12-21', '2026-12-22', '2026-12-22'], closes: [342.01, 341.54, null] });
  again.timestamp[2] = s('2026-12-22T21:00:01Z');
  assert.deepEqual(await yahooCloses(again), [342.01, 341.54, null]);
  assert.deepEqual(await yahooCloses(aapl({ closes: [341, 342.01, 341.6] })), [341, 342.01, 341.6], 'a close Yahoo gives is never replaced');
});

test('the archive takes only a price from the closing bell, because its rows are never corrected', async () => {
  const at = (traded, over = {}) => yahooCloses(aapl({ traded, ...over }), { final: true }).then((c) => c[2]);
  assert.equal(await at('2026-12-22T19:10:00Z'), null, 'a feed that stopped at 14:10');
  assert.equal(await at('2026-12-22T18:05:00Z'), null, '13:05 is not a close on an ordinary day');
  assert.equal(await at('2026-12-22T21:00:01Z', { type: 'INDEX', tz: 'America/Chicago', offset: -21600 }), null);
  assert.equal(await at('2026-12-22T21:00:01Z', { type: 'CRYPTOCURRENCY', tz: 'UTC', offset: 0 }), null);
  const eve = chart({ days: ['2026-12-23', '2026-12-24'], closes: [342, null], traded: '2026-12-24T18:00:02Z', price: 343 });
  assert.equal((await yahooCloses(eve, { final: true }))[1], 343, 'Christmas Eve closes at 13:00');
  const summer = chart({ days: ['2026-07-14', '2026-07-15'], closes: [342, null], traded: '2026-07-15T20:00:01Z', price: 343, offset: -14400 });
  assert.equal((await yahooCloses(summer, { final: true }))[1], 343, 'summer time');
  // Codex review: an ordinary November Tuesday is not an early close.
  const tuesday = chart({ days: ['2026-11-23', '2026-11-24'], closes: [342, null], traded: '2026-11-24T18:05:00Z', price: 343 });
  assert.equal((await yahooCloses(tuesday, { final: true }))[1], null);
  assert.deepEqual(['2026-11-24', '2026-11-26', '2026-11-27', '2026-12-24', '2027-12-24', '2025-07-03', '2026-07-03', '2026-12-22'].map(usEarlyClose),
    [false, false, true, true, false, true, false, false]);
  // Friday 10-30 traded in summer time; read on Monday, Yahoo's offset is winter's.
  const change = chart({ days: ['2026-10-29', '2026-10-30'], closes: [342, null], traded: '2026-10-30T20:00:01Z', price: 343, offset: -18000 });
  assert.equal((await yahooCloses(change, { final: true }))[1], 343, '16:00 in New York, whatever offset came with it');
});

test("yesterday's blank close, once today trades, is the previous close of a one-day chart", async () => {
  const next = chart({ days: ['2026-12-21', '2026-12-22', '2026-12-23'], closes: [342.01, null, 344], traded: '2026-12-23T16:00:00Z', price: 344 });
  const oneDay = (day, prev) => async () => ({ timestamp: [s(`${day}T14:30:00Z`)], meta: { gmtoffset: -18000, chartPreviousClose: prev } });
  assert.deepEqual(await yahooCloses(next, { oneDay: oneDay('2026-12-23', 341.54) }), [342.01, 341.54, 344]);
  assert.deepEqual(await yahooCloses(next, { oneDay: oneDay('2026-12-22', 342.01) }), [342.01, null, 344], 'the one-day chart is still on the day before');
  assert.deepEqual(await yahooCloses(next, { oneDay: async () => { throw new Error('HTTP 429'); } }), [342.01, null, 344]);
  for (const final of [false, true]) {
    assert.equal((await yahooCloses(next, { final, oneDay: oneDay('2026-12-23', 341.54) }))[1], 341.54, 'the archive recovers it too');
    // Codex review: with 12-22 absent altogether, its close must not land on 12-21.
    const hole = chart({ days: ['2026-12-18', '2026-12-21', '2026-12-23'], closes: [341, null, 344], traded: '2026-12-23T16:00:00Z', price: 344 });
    assert.equal((await yahooCloses(hole, { final, oneDay: oneDay('2026-12-23', 342) }))[1], null);
    // Codex review 2: two bars of one session are not two sessions.
    const twice = chart({ days: ['2026-12-22', '2026-12-23', '2026-12-23'], closes: [341, null, 344], traded: '2026-12-23T19:30:00Z', price: 344 });
    twice.timestamp[2] = s('2026-12-23T19:30:00Z');
    assert.equal((await yahooCloses(twice, { final, oneDay: oneDay('2026-12-23', 342) }))[1], null);
    const monday = chart({ days: ['2026-12-17', '2026-12-18', '2026-12-21'], closes: [341, null, 344], traded: '2026-12-21T16:00:00Z', price: 344 });
    assert.equal((await yahooCloses(monday, { final, oneDay: oneDay('2026-12-21', 342) }))[1], 342, 'a weekend is not a hole');
  }
  let asked = 0; await yahooCloses(aapl({ closes: [341, 342, 343] }), { oneDay: async () => { asked++; } }); assert.equal(asked, 0, 'no extra request on a normal day');
});

test('the archive reader stores the filled close with its own day', async () => {
  const days = Array.from({ length: 40 }, (_, i) => new Date(Date.parse('2026-12-22') - (39 - i) * DAY).toISOString().slice(0, 10));
  const r = chart({ days, closes: days.map((_, i) => (i === 39 ? null : 342)), traded: '2026-12-22T21:00:01Z', price: 341.54 });
  const bars = await yahooRecentBars('AAPL', 40, { nowMs: Date.parse('2026-12-23T09:00:00Z'), fetcher: async () => ({ chart: { result: [r] } }) });
  assert.deepEqual([bars.at(-1).date, bars.at(-1).close, bars.length], ['2026-12-22', 341.54, 40]);
});

const now = Date.parse('2026-12-23T09:00:00Z');
const treasury = 'Date,"1 Mo","2 Yr","10 Yr"\n12/22/2026,4.34,4.85,5.02\n12/21/2026,4.31,4.86,5.02\n12/18/2026,4.31,,4.98\n';
test('Treasury yields: oldest first, gaps left out, FRED when the Treasury is down, an old table refused', async () => {
  assert.deepEqual(parseYields(treasury, ['Date', '2 Yr', '10 Yr']), [{ date: '2026-12-21', y2: 4.86, y10: 5.02 }, { date: '2026-12-22', y2: 4.85, y10: 5.02 }]);
  assert.throws(() => parseYields('<html>', ['Date', '2 Yr', '10 Yr']), /other columns/);
  const real = console.error; console.error = () => {};
  try {
    const fred = 'observation_date,DGS2,DGS10\n2026-12-18,4.81,4.98\n2026-12-21,4.86,5.02\n2026-12-22,.,.\n';
    assert.equal((await treasuryYields(now, async (u) => { if (u.includes('treasury.gov')) throw new Error('HTTP 503'); return fred; })).at(-1).date, '2026-12-21');
    await assert.rejects(treasuryYields(now + 30 * DAY, async (u) => (u.includes('fred') ? fred : treasury)), /yields end 2026-12-2/);
  } finally { console.error = real; }
  const rows = treasuryBars([{ date: '2026-11-27', y2: 4.6, y10: 4.9 }, { date: '2026-12-22', y2: 4.85, y10: 5.02 }]);
  assert.deepEqual(rows.map((r) => [r.symbol, r.date, Number(r.close.toFixed(2))]), [['UST2Y', '2026-12-22', 4.85], ['SPREAD:2s10s', '2026-12-22', 0.17]], 'stored days are left alone');
});

// loadRecentBars over a stand-in for the D1 REST API.
const withBars = async (rows, f) => {
  const real = [globalThis.fetch, console.warn]; console.warn = () => {};
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows.slice().sort((a, b) => b.date.localeCompare(a.date)) }] }), { status: 200 });
  try { return await f({ CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd' }); } finally { [globalThis.fetch, console.warn] = real; }
};
test('a series that ended is not read as today: the yield signal, a leader and the market return', async () => {
  const spread = ['11-20', '11-23', '11-24', '11-25', '11-26', '11-27'].map((d, i) => ({ symbol: 'SPREAD:2s10s', date: `2026-${d}`, close: 0.3 - i * 0.03 }));
  assert.ok((await withBars(spread, (env) => loadYieldSpreadChange(env, 5, Date.parse('2026-11-30T09:00:00Z')))).chg5d < -0.015, 'over a weekend it is used');
  assert.equal(await withBars(spread, (env) => loadYieldSpreadChange(env, 5, now)), null, 'a month later it abstains');
  const holes = spread.map((r, i) => (i < 3 ? { ...r, date: `2026-10-${10 + i}` } : r));
  assert.equal(await withBars(holes, (env) => loadYieldSpreadChange(env, 5, Date.parse('2026-11-30T09:00:00Z'))), null, 'nor is a change measured across a hole');
  const two = [{ symbol: 'QQQ', date: '2026-12-22', close: 1 }, { symbol: 'OLD', date: '2026-12-01', close: 1 }];
  assert.deepEqual(Object.keys(await withBars(two, (env) => loadRecentBars(env, ['QQQ', 'OLD'], 15, { nowMs: now }))), ['QQQ']);
  const market = Array.from({ length: 9 }, (_, i) => ({ symbol: 'MCAP:TOTAL', date: `2026-12-0${i + 1}`, close: 100 + i })).reverse();
  assert.equal(await withBars(market, (env) => loadMarketReturn(env, now)), null);
});

const current = INPUT_FEEDS.map((f) => ({ ...f, newest: '2026-12-22' }));
const all = { session: '2026-12-22', held: 287, total: 290 };
test('the daily report names what is old, and nothing on a normal day', () => {
  assert.deepEqual(inputProblems({ feeds: current, stocks: all }, now), []);
  assert.deepEqual(inputProblems({ feeds: current, stocks: { ...all, held: 0 } }, now), ['stock prices (0 of 290 have the 2026-12-22 close)']);
  const old = current.map((f) => (f.name.includes('2-year') ? { ...f, newest: '2026-11-27' } : f));
  assert.deepEqual(inputProblems({ feeds: old, stocks: all }, now), ['the 2-year Treasury yield (nothing after 2026-11-27)']);
  assert.match(inputProblems({ feeds: current, stocks: null }, now)[0], /could not be checked/);
  // Monday 12-28 after Christmas: Thursday's yield is the newest there can be.
  const xmas = current.map((f) => ({ ...f, newest: f.days === 6 ? '2026-12-24' : '2026-12-27' }));
  assert.deepEqual(inputProblems({ feeds: xmas, stocks: { ...all, session: '2026-12-24' } }, Date.parse('2026-12-28T09:00:00Z')), []);
});

test('a stale calendar, a date in the future or an empty funding column does not pass as current', () => {
  assert.match(inputProblems({ feeds: current, stocks: { ...all, session: '2026-12-17' } }, now)[0], /calendar ends 2026-12-17/);
  assert.match(inputProblems({ feeds: current.map((f, i) => (i ? f : { ...f, newest: '2027-01-02' })), stocks: all }, now)[0], /in the future/);
  assert.match(INPUT_FEEDS.find((f) => f.name === 'funding rates').sql, /funding_rate IS NOT NULL/);
});

test('a refused or shorter network chart never blanks what is stored, whoever wrote it last', () => {
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE n (date TEXT PRIMARY KEY, hash REAL, revenue REAL)');
  const put = (rows, how) => db.prepare(upsertChangedSql('n', ['date', 'hash', 'revenue'], ['date'], rows.length, how)).run(...rows.flat());
  put([['2020-12-01', 1, 10], ['2026-12-08', 2, null]]);
  put([['2026-12-08', 2, 100]], { keep: true }); // another run stores the revenue
  put([['2020-12-01', null, null], ['2026-12-08', 3, null], ['2026-12-09', 4, null]], { keep: true });
  assert.deepEqual(db.prepare('SELECT * FROM n ORDER BY date').all().map((r) => Object.values(r)), [['2020-12-01', 1, 10], ['2026-12-08', 3, 100], ['2026-12-09', 4, null]]);
  const before = db.prepare('SELECT total_changes() n').get().n; put([['2026-12-08', null, null]], { keep: true });
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before, 'nothing new writes nothing');
  assert.match(readFileSync(new URL('./scripts/backfill-fundamentals.mjs', import.meta.url), 'utf8'), /'network_cost_daily',[^;]*keep: true/);
});

test('the daily job runs once a day whichever trigger comes second, unless forced', async () => {
  // The real query over the real table.
  const at = (checked_at, status = 'ok', detail = {}) => {
    const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE data_health (source TEXT, checked_at TEXT, status TEXT, detail_json TEXT)');
    db.prepare('INSERT INTO data_health VALUES (?, ?, ?, ?)').run('daily-refresh', checked_at, status, JSON.stringify(detail));
    return { nowMs: now, query: async (_, sql) => db.prepare(sql).all() };
  };
  assert.equal(await dailyNeeded({}, at('2026-12-23T00:20:00Z', 'ok', { started_at: '2026-12-22T22:30:00Z' })), true, "a run that crossed midnight was yesterday's");
  assert.equal(await dailyNeeded({}, at('2026-12-23T08:59:00Z', 'failed')), true, 'a failed part is tried again');
  assert.equal(await dailyNeeded({}, at('2026-12-23T08:59:00Z')), false);
  assert.equal(await dailyNeeded({}, at('2026-12-22T09:53:00Z')), true);
  assert.equal(await dailyNeeded({}, { ...at('2026-12-23T08:59:00Z'), force: true }), true);
  const real = console.error; console.error = () => {};
  try { assert.equal(await dailyNeeded({}, { nowMs: now, query: async () => { throw new Error('overloaded'); } }), true); } finally { console.error = real; }
  const steps = readFileSync(new URL('../.github/workflows/signals-daily.yml', import.meta.url), 'utf8').split(/\n      - name: /).filter((x) => /run: node scripts\//.test(x));
  assert.ok(steps.length >= 6);
  for (const step of steps.slice(1)) assert.match(step, /if: steps\.needed\.outputs\.run != 'false'/);
});

test('the last session comes from Yahoo\'s own dates, so holidays and weekends need no calendar', async () => {
  const opened = ['2026-12-22', '2026-12-23', '2026-12-24'].map((d) => s(`${d}T14:30:00Z`));
  assert.equal(lastSession(opened, Date.parse('2026-12-27T09:00:00Z')), '2026-12-24');
  assert.equal(lastSession(opened, Date.parse('2026-12-24T15:00:00Z')), '2026-12-23', 'not the one still open');
  assert.equal(lastSession(undefined), null);
  const asked = [], query = async (_, sql, params) => { if (!params) return [{ newest: '2026-12-22' }]; asked.push(params[0]); return [{ n: params.length - 1 }]; };
  const r = await checkModelInputs({}, { symbols: Array.from({ length: 200 }, (_, i) => `S${i}`), sessions: async () => opened, query, nowMs: now });
  assert.deepEqual([r.problems, r.stocks.held, asked], [[], 200, ['2026-12-22', '2026-12-22', '2026-12-22']]);
  const real = console.error; console.error = () => {};
  try { assert.match((await checkModelInputs({}, { symbols: ['A'], sessions: async () => { throw new Error('HTTP 429'); }, query, nowMs: now })).problems[0], /could not be checked/); } finally { console.error = real; }
});
