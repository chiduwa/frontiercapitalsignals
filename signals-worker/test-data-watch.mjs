import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RELAY_COINS } from './scripts/quote-relay.mjs';
import { FAVORITE_SYMBOLS } from './worker.js';
import { observeRelayFinish, ALWAYS_SHOWN, COINS, DW, JOBS, UNWATCHED, advance, checkBars, compareSources, formatPush, historyProblems, jobProblems, lastRecorderLine, loadDataHealth, marketRef, parseUnits, recorderProblem, runDataWatch, siteProblems, systemdTime, recordProblems } from './scripts/data-watch.mjs';
import { FOLLOWED } from './push-policy.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, NOW = Date.parse('2026-12-20T17:49:45Z');
const stamp = (t) => `Sun ${new Date(t).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
const unit = (over = {}) => ({ Result: 'success', ExecMainStatus: '0', ActiveState: 'inactive', ExecMainExitTimestamp: stamp(NOW - MIN), ...over });
const good = () => Object.fromEntries(Object.keys(JOBS).map((j) => [j, unit()]));

test('every timer shipped to the host is watched, or says why not', () => {
  const timers = readdirSync(new URL('../trading-bot/deploy/', import.meta.url)).filter((f) => /^fcs-.*\.timer$/.test(f)).map((f) => f.slice(0, -6)).sort();
  assert.ok(timers.length > 15);
  assert.deepEqual(timers.filter((t) => !JOBS[t] && !UNWATCHED[t]), []);
  assert.deepEqual(Object.keys(JOBS).filter((j) => !timers.includes(j)), [], 'and nothing is watched that does not exist');
});

test('systemd output is read as UTC, and a running job has no finish time', () => {
  const u = parseUnits(`Result=success\nExecMainExitTimestamp=Sun 2026-12-20 17:48:03 UTC\nId=fcs-levels-watch.service\n\nResult=exit-code\nExecMainExitTimestamp=n/a\nId=fcs-oi-sampler.service\n`);
  assert.equal(systemdTime(u['fcs-levels-watch'].ExecMainExitTimestamp), Date.parse('2026-12-20T17:48:03Z'));
  assert.ok(Number.isNaN(systemdTime(u['fcs-oi-sampler'].ExecMainExitTimestamp)));
});

test('a job that fails now and then is fine; one that keeps failing is not (the trade journal, December 2026)', () => {
  const seen = {}, units = good();
  assert.deepEqual(jobProblems(units, seen, NOW), []);
  units['fcs-account-journal'] = unit({ Result: 'exit-code', ExecMainStatus: '1' });
  assert.deepEqual(jobProblems(units, seen, NOW + 30 * MIN).filter((p) => /journal/.test(p.key)), [], 'half an hour of failures is inside its allowance');
  const p = jobProblems(units, seen, NOW + 65 * MIN).find((x) => x.key === 'jobs:fcs-account-journal');
  assert.match(p.text, /The trade journal has not finished a run for 66 minutes/); assert.equal(p.important, false);
  const bot = jobProblems({ ...good(), 'fcs-trading-bot': undefined }, {}, NOW);
  assert.deepEqual(bot, [], 'a job never seen gets its full allowance first');
  const s2 = {}; jobProblems({}, s2, NOW);
  assert.equal(jobProblems({}, s2, NOW + 30 * MIN).find((x) => x.key === 'jobs:fcs-trading-bot').important, true);
});

test('a job that is often caught in the middle of a run is alive, unless it hangs or was just seen failing', () => {
  const run = (start) => unit({ ActiveState: 'activating', ExecMainExitTimestamp: 'n/a', ExecMainStartTimestamp: stamp(start) });
  const look = (seen, at, u, job = 'fcs-account-journal') => jobProblems({ ...good(), [job]: u }, seen, at).filter((p) => p.key === `jobs:${job}`).length;
  // The journal runs 5 minutes of every 15 and is often running when looked at.
  const seen = {}; let late = 0;
  for (let i = 0; i < 60; i++) { const at = NOW + i * 10 * MIN; late += look(seen, at, i % 6 ? run(at - 2 * MIN) : unit({ ExecMainExitTimestamp: stamp(at - MIN) })); }
  assert.equal(late, 0);
  assert.equal(look({ 'fcs-account-journal': { since: NOW - DAY, ok: NOW - 5 * HOUR } }, NOW, run(NOW - MIN)), 1, 'but starts alone do not carry a job for ever');
  assert.equal(look(seen, NOW + 12 * HOUR, run(NOW + 10 * HOUR)), 1, 'a hung run is caught');
  // Trade protection runs every 15 s, often seen mid-run, sometimes failing while it waits for the bot's lock.
  const p = {}; late = 0;
  for (let i = 0; i < 60; i++) { const at = NOW + i * 10 * MIN; late += look(p, at, i % 3 ? run(at - 2000) : unit({ ExecMainExitTimestamp: stamp(at - 5000) }), 'fcs-trading-protection'); }
  assert.equal(late, 0);
  const f = {}; const fail = (at) => unit({ Result: 'exit-code', ExecMainStatus: '1', ExecMainExitTimestamp: stamp(at - 5000) });
  look(f, NOW, unit({ ExecMainExitTimestamp: stamp(NOW - 5000) }), 'fcs-trading-protection');
  assert.equal(look(f, NOW + 10 * MIN, fail(NOW + 10 * MIN), 'fcs-trading-protection'), 0, 'one failed pass is not news');
  assert.equal(look(f, NOW + 20 * MIN, run(NOW + 20 * MIN - 2000), 'fcs-trading-protection'), 1, 'a new attempt after a failure is not yet a success');
});

test('the liquidation recorder: running is not enough, it must be connected and saving', () => {
  const line = (over = {}) => ({ r: NOW - MIN, state: 'open', storageGap: null, lastWrittenMs: NOW - 2 * MIN, ...over });
  assert.equal(recorderProblem(line(), NOW), null);
  assert.match(recorderProblem(line({ storageGap: { reason: 'low_disk' } }), NOW).text, /running but not saving \(low disk\)/);
  assert.match(recorderProblem(line({ state: 'connecting' }), NOW).text, /not connected/);
  assert.match(recorderProblem(line({ lastWrittenMs: NOW - 50 * MIN }), NOW).text, /saved no liquidation for 50 minutes/);
  assert.match(recorderProblem(line({ r: NOW - 40 * MIN }), NOW).text, /written nothing for 40 minutes/);
  assert.match(recorderProblem(null, NOW).text, /left no record today/);
  assert.match(recorderProblem(line({ r: NOW + DAY }), NOW).text, /times in the future/);
  const lossy = line({ counts: { droppedWriteError: 7, droppedLowDisk: 0 } });
  assert.match(recorderProblem(lossy, NOW, 4).text, /lost 3 events/); assert.equal(recorderProblem(lossy, NOW, 7), null, 'old losses are told once');
  const dir = mkdtempSync(join(tmpdir(), 'rec-')), midnight = Date.parse('2026-12-21T00:01:00Z');
  writeFileSync(join(dir, 'forceorder-health-2026-12-20.ndjson'), `${JSON.stringify({ r: 1 })}\n${JSON.stringify({ r: 2 })}\n{"r":3,"sta`);
  assert.equal(lastRecorderLine(dir, midnight).r, 2, "yesterday's file answers until today's exists, and half a line is skipped");
  assert.equal(lastRecorderLine(dir, NOW + 3 * DAY), null);
});

const bars = (n, end = Math.floor(NOW / HOUR) * HOUR) => Array.from({ length: n }, (_, i) => ({ t: end - (n - i) * HOUR, o: 100, h: 102, l: 99, c: 101 }));
test('candles: good ones pass; late, missing, unordered and impossible ones do not', () => {
  const chk = (b) => checkBars(b, { stepMs: HOUR, now: NOW, minBars: 24 });
  assert.deepEqual(chk(bars(24)), []);
  assert.match(chk(bars(24, Math.floor(NOW / HOUR) * HOUR - 2 * HOUR))[0], /last closed candle is .* old/);
  assert.match(chk(bars(25).filter((_, i) => i !== 10))[0], /missing or out of order/);
  const b = bars(24); b[5].h = 90; assert.match(chk(b)[0], /impossible/);
  const z = bars(24); z[5].l = 0; assert.match(chk(z)[0], /impossible/);
  assert.match(chk([])[0], /only 0 of 24/); assert.match(chk(null)[0], /only 0/);
});

test('exchanges: the odd one out is named; two sources never convict each other', () => {
  const t = { perp: { XLM: 0.2, BTC: 100 }, spot: { XLM: 0.2001, BTC: 100.1 }, okx: { XLM: 0.21, BTC: 100 }, bybit: { XLM: 0.2, BTC: 99.9 } };
  const r = compareSources(t, ['XLM', 'BTC']);
  assert.deepEqual(Object.keys(r.off), ['okx']); assert.match(r.off.okx[0], /XLM \+5\.0%/); assert.equal(r.compared, 2);
  assert.deepEqual(compareSources({ perp: { XLM: 0.2 }, spot: { XLM: 0.3 }, okx: null }, ['XLM']).off, {});
  assert.deepEqual(marketRef({ a: { X: 100, Y: 1 }, b: { X: 101, Y: 2 }, c: { Z: 5 } }), { X: 100.5 }, 'disagreeing or single quotes are no reference');
});

test('the site: the faults found on 2026-12-20 are each caught', () => {
  const ref = { BTC: 100, ARB: 1, EIGEN: 1, ORCA: 1, AI: 0.01, A: 1, B: 1, C: 1 };
  const fav = Object.fromEntries(ALWAYS_SHOWN.map((s) => [s, { price: ref[s] || 1 }]));
  const site = (crypto, over = {}) => siteProblems({ signals: { generated_at: new Date(NOW - HOUR).toISOString() }, prices: { generated_at: new Date(NOW - MIN).toISOString(), crypto: { ...fav, ...crypto }, ...over } }, ref, NOW);
  const keys = (r) => r.problems.map((p) => p.key);
  assert.deepEqual(keys(site({ BTC: { price: 100.4 }, EIGEN: { price: 1.01 }, AI: { price: 0.034 } })), [], 'small gaps and another coin with the same ticker are not faults');
  assert.deepEqual(keys(site({ BTC: { price: 100 }, ORCA: { price: 0 } })), ['site:zero']);
  assert.deepEqual(keys(site({ ARB: { price: 1.033 }, A: { price: 1 }, B: { price: 1 }, C: { price: 1 } })), ['site:wrong'], 'a tracked coin 3% off matters on its own');
  assert.deepEqual(keys(site({ EIGEN: { price: 1.11 }, A: { price: 1 }, B: { price: 1 }, C: { price: 1 } })), [], 'one small coin off does not');
  assert.deepEqual(keys(site({ BTC: { price: 100 } }, { generated_at: new Date(NOW - HOUR).toISOString() })), ['site:prices-old']);
  assert.deepEqual(keys(siteProblems({ signals: null, prices: null }, ref, NOW)), ['site:build', 'site:prices-old']);
  const part = siteProblems({ signals: { generated_at: new Date(NOW - HOUR).toISOString() }, prices: { generated_at: new Date(NOW - MIN).toISOString(), crypto: { BTC: { price: 100 } } } }, ref, NOW);
  assert.deepEqual(part.problems.map((p) => [p.key, p.coins]), [['site:copied', ['ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'HYPE']]], 'an answer missing a favourite is a partial one, Codex review 2026-12-21');
});

test('the favourites the watch assumes are the ones the site always shows', () => {
  assert.deepEqual([...ALWAYS_SHOWN].sort(), [...FAVORITE_SYMBOLS].sort());
  assert.ok(RELAY_COINS.every((c) => COINS.includes(c)));
});

test('times in the future and empty answers are faults, not fresh data (reproduced by Codex, 2026-12-20)', () => {
  const at = (ms) => new Date(NOW + ms).toISOString(), keys = (p) => siteProblems(p, { BTC: 100 }, NOW).problems.map((x) => x.key);
  assert.deepEqual(keys({ signals: { generated_at: at(DAY) }, prices: { generated_at: at(DAY), crypto: {} } }), ['site:build', 'site:prices-old', 'site:zero']);
  const fav = Object.fromEntries(ALWAYS_SHOWN.map((s) => [s, { price: s === 'BTC' ? 100 : 1 }]));
  assert.deepEqual(keys({ signals: { generated_at: at(-HOUR) }, prices: { generated_at: at(30_000), crypto: fav } }), [], 'a clock half a minute off is not a fault');
  assert.match(checkBars([{ t: Math.floor(NOW / HOUR) * HOUR + HOUR, o: 10, h: 11, l: 9, c: 10 }], { stepMs: HOUR, now: NOW, minBars: 1 })[0], /future/);
  assert.deepEqual(keys({ signals: { generated_at: at(-HOUR) }, prices: { generated_at: at(-MIN), crypto: { BTC: { price: 100, copied_from: at(-HOUR) }, ZZZ: { price: 1, copied_from: at(-HOUR) } } } }), ['site:copied'], 'a followed coin without a live price is named');
});

test('stored history: a missing day and a wrong close are told apart, and a day the exchange lacks is not missing', () => {
  const truth = { BTC: { '2026-12-19': 100, '2026-12-18': 101 }, HYPE: { '2026-12-19': 60 } };
  const r = historyProblems([{ symbol: 'BTC', date: '2026-12-19', close: 103 }, { symbol: 'HYPE', date: '2026-12-19', close: 60.3 }], truth, ['2026-12-19', '2026-12-18']);
  const t = (xs) => xs.map((x) => x.text);
  assert.deepEqual(t(r.missing), ['BTC 12-18']); assert.deepEqual(t(r.wrong), ['BTC 12-19 +3.0%']); assert.deepEqual(r.sound, ['HYPE 2026-12-19']);
  const early = historyProblems([], { BTC: truth.BTC }, ['2026-12-19', '2026-12-18'], '2026-12-19');
  assert.deepEqual([t(early.missing), t(early.waiting)], [['BTC 12-18'], ['BTC 12-19']], 'in the morning only the newest day may still be on its way');
});

test('a blip says nothing; a problem is told once, again after a day, and once more when fixed', () => {
  const open = {}, p = [{ key: 'site:wrong', text: 'x', coins: ['ARB'] }], ran = new Map([['site:wrong', ['ARB', 'BTC']]]);
  const go = (problems, at, r = problems.length ? new Map() : ran) => { const t = advance(open, problems, r, at); for (const x of [...t.news, ...t.again]) Object.assign(open[x.key], { pushedAt: open[x.key].pushedAt || at, lastPush: at }); return [t.news.length, t.again.length, t.fixed.length]; };
  assert.deepEqual(go(p, NOW), [0, 0, 0]); assert.deepEqual(go([], NOW + 1), [0, 0, 0]); assert.deepEqual(Object.keys(open), []);
  go(p, NOW); assert.deepEqual(go(p, NOW + 10 * MIN), [1, 0, 0]); assert.deepEqual(go(p, NOW + 20 * MIN), [0, 0, 0]);
  assert.deepEqual(go([], NOW + 30 * MIN, new Map([['site:wrong', ['BTC', 'ETH', 'SOL']]])), [0, 0, 0], 'other coins being right says nothing about this one');
  assert.equal(open['site:wrong'].clear, 0);
  assert.deepEqual(go(p, NOW + 25 * HOUR), [0, 1, 0]);
  assert.deepEqual(go([], NOW + 26 * HOUR), [0, 0, 0]); assert.deepEqual(go([], NOW + 27 * HOUR), [0, 0, 1]); assert.deepEqual(open, {});
});

// A whole world: exchanges, site, database and host, all healthy unless told otherwise.
function world({ now, sitePx = 1, siteAge = MIN, perpPx = 1, storedClose = 100, down = () => false, hang = () => false, edit = null, skew = 0 } = {}) {
  const px = (m = 1) => COINS.map((c) => [c, 100 * m]);
  const k = (step, n, at) => Array.from({ length: n }, (_, i) => { const t = Math.floor(at / step) * step - (n - 1 - i) * step; return [t, 100, 101, 99, 100, 5]; });
  const answer = async (url) => {
    const at = now(); if (down(url)) throw new Error('HTTP 503');
    if (hang(url)) return new Promise(() => {});
    if (url.includes('/fapi/v1/time')) return { serverTime: at + skew };
    if (url.includes('fapi/v2/ticker')) return px(perpPx).map(([c, p]) => ({ symbol: `${c}USDT`, price: String(p) }));
    if (url.includes('binance.vision') && url.includes('ticker/price')) return px().map(([c, p]) => ({ symbol: `${c}USDT`, price: String(p) }));
    if (url.includes('okx.com') && url.includes('tickers')) return { data: px().map(([c, p]) => ({ instId: `${c}-USDT-SWAP`, last: String(p) })) };
    if (url.includes('bybit')) return { result: { list: px().map(([c, p]) => ({ symbol: `${c}USDT`, lastPrice: String(p) })) } };
    if (url.includes('okx.com')) return { data: k(HOUR, 26, at).reverse() };
    if (url.includes('interval=1d')) return k(DAY, Number(/limit=(\d+)/.exec(url)[1]), at);
    if (url.includes('klines')) return k(HOUR, 26, at);
    if (url.endsWith('/signals')) return { generated_at: new Date(at - HOUR).toISOString() };
    if (url.endsWith('/prices')) return { generated_at: new Date(at - siteAge).toISOString(), crypto: Object.fromEntries(px(sitePx).map(([c, p]) => [c, { price: p }])), feed: { copied: [] } };
    throw new Error(`unexpected ${url} ${storedClose}`);
  };
  return async (url) => { const body = await answer(url); return edit ? edit(url, body) : body; };
}
function database(close = 100) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0066_data_health.sql', import.meta.url), 'utf8'));
  db.exec('CREATE TABLE asset_daily_bars (symbol TEXT, date TEXT, close REAL, PRIMARY KEY (symbol, date))');
  db.exec('CREATE TABLE oi_tick (symbol TEXT, ts INTEGER)');
  db.exec('CREATE TABLE surge_signal_log (cast_at TEXT, horizon_hours INTEGER, outcome TEXT)');
  db.exec(readFileSync(new URL('./migrations/0067_live_quotes.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0068_push_outbox.sql', import.meta.url), 'utf8'));
  for (const c of COINS) for (let i = 1; i <= 14; i++) db.prepare('INSERT INTO asset_daily_bars VALUES (?,?,?)').run(c, new Date(NOW + DAY - i * DAY).toISOString().slice(0, 10), close);
  // D1 refuses what a local SQLite allows: more than 5 joined SELECTs or 100 values (a false alarm on 2026-12-21).
  return { db, query: async (sql, params = []) => {
    if ((sql.match(/\b(UNION|INTERSECT|EXCEPT)\b/gi) || []).length > 4) throw new Error('too many terms in compound SELECT');
    if (params.length > 100) throw new Error('too many SQL variables');
    return db.prepare(sql).all(...params);
  } };
}
async function series(opts, looks, step = 10 * MIN) {
  let now = opts.from || NOW; const dataDir = mkdtempSync(join(tmpdir(), 'dw-')), sent = [], d = database(opts.storedClose);
  const out = [];
  for (let i = 0; i < looks; i++, now += step) {
    const o = typeof opts.at === 'function' ? { ...opts, ...opts.at(i, d.db) } : opts;
    const held = RELAY_COINS.filter((c) => !(o.relayMissing || []).includes(c)), quoted = RELAY_COINS.filter((c) => !(o.quotesMissing || []).includes(c));
    const body = { 'spot-quotes': { quotes: Object.fromEntries([...quoted, 'DOGE'].map((c) => [c, [100, 0, now]])) }, 'spot-bars': { bars: Object.fromEntries(held.map((c) => [c, [[now - 5 * MIN, 99, 100, 1e6, 10]]])) } };
    for (const n of o.noRelay ? [] : ['spot-quotes', 'spot-bars']) d.db.prepare('INSERT OR REPLACE INTO live_quotes VALUES (?, ?, ?)').run(n, new Date(now - (o.relayAge || 30_000)).toISOString(), JSON.stringify(body[n]));
    d.db.exec('DELETE FROM push_outbox');
    for (const m of o.pushes || []) d.db.prepare("INSERT INTO push_outbox (queued_at, expires_at, body) VALUES (?, '', '{}')").run(new Date(now - m * MIN).toISOString());
    d.db.exec('DELETE FROM oi_tick'); for (const c of FOLLOWED) if (!(o.oiMissing || []).includes(c)) d.db.prepare('INSERT INTO oi_tick VALUES (?,?)').run(c, now - (o.oiAge || MIN));
    const units = Object.fromEntries(Object.keys(JOBS).map((j) => [j, unit({ ExecMainExitTimestamp: stamp(now - MIN), ...(o.units?.[j] || {}) })]));
    const at = now;
    out.push(await runDataWatch({ fetchJson: world({ ...o, now: () => at }), readUnits: async () => { if (o.noUnits) throw new Error('no bus'); return units; },
      query: o.noD1 ? async () => { throw new Error('D1 down'); } : o.unread ? async (sql, p) => { if (o.unread.test(sql)) throw new Error('D1 7429'); return d.query(sql, p); } : d.query, post: o.muted ? null : o.noPush ? async () => { throw new Error('ntfy down'); } : async (m) => sent.push(m),
      dataDir, recorderLast: () => ({ r: at - MIN, state: 'open', storageGap: null, lastWrittenMs: at - (o.recorderQuiet || MIN) }), now: at, clock: () => at, groupMs: o.groupMs || 5000, log: () => {} }));
  }
  return { out, sent, d };
}

test('a healthy world is silent, runs every group and leaves a heartbeat the build can read', async () => {
  const { out, sent, d } = await series({}, 8);
  assert.deepEqual(out.map((o) => o.problems.map((p) => p.key)), Array(8).fill([])); assert.equal(sent.length, 0);
  assert.equal(out[0].row.checks.candles.read, 28); assert.equal(out[0].row.checks.history.coins, 14); assert.equal(out[0].state.historyDay, '2026-12-19');
  const h = await loadDataHealth((sql) => d.query(sql));
  assert.deepEqual(h, { checkedAt: out.at(-1).row.checkedAt, status: 'ok' }, 'the public payload never names a job or a feed');
  assert.equal(JSON.parse(d.db.prepare("SELECT detail_json FROM data_health WHERE source = 'host'").get().detail_json).checks.exchanges.compared, 14);
  assert.equal((await loadDataHealth(async () => [])).status, 'awaiting-first-run');
});

test('a wrong futures price is pushed as important on the second look, once, then reported fixed', async () => {
  const { sent } = await series({ at: (i) => ({ perpPx: i < 4 ? 1.03 : 1 }) }, 8);
  assert.equal(sent.length, 2); assert.match(sent[0].title, /1 problem/); assert.match(sent[0].message, /Binance futures disagrees.*BTC \+3\.0%/); assert.equal(sent[0].priority, 'high');
  assert.equal(sent[1].title, 'Data check: fixed'); assert.equal(sent[1].priority, null);
});

test('a fault that comes and goes is pushed once in its quiet period, sooner when money depends on it', async () => {
  const flap = (on) => (i) => (i % 4 < 2 ? on : {});
  const price = (await series({ at: flap({ siteAge: 70 * MIN }) }, 24)).sent.filter((m) => /problem/.test(m.title));
  assert.equal(price.length, 1, 'four hours of flapping, one push');
  const big = (await series({ at: flap({ perpPx: 1.03 }) }, 24)).sent.filter((m) => /problem/.test(m.title));
  assert.ok(big.length > 1 && big.length <= 4, `important ones at most hourly, got ${big.length}`);
  const lasts = await series({ at: (i) => (i === 2 || i === 3 ? {} : { siteAge: 70 * MIN }) }, 45);
  assert.equal(lasts.sent.filter((m) => /problem/.test(m.title)).length, 2, 'one that returns and stays is told again once the quiet period ends');
});

test('an exchange outage, a drifting clock, old site prices and a bad stored close each reach the phone in plain words', async () => {
  const text = async (o) => (await series(o, 2)).sent.map((m) => m.message).join('\n');
  assert.match(await text({ down: (u) => u.includes('fapi.binance') }), /Binance futures prices are not arriving/);
  assert.match(await text({ skew: -4000 }), /clock is 4\.0 seconds ahead of Binance/);
  assert.match(await text({ siteAge: 70 * MIN }), /live prices are 70 minutes old/);
  assert.match(await text({ down: (u) => u.includes('frontiercapital') }), /site is not answering/);
  assert.match(await text({ recorderQuiet: 45 * MIN }), /liquidation recorder has saved no liquidation for 45 minutes/);
  assert.match(await text({ oiAge: 70 * MIN }), /No open interest has been stored for 70 minutes/);
  assert.match(await text({ relayAge: 25 * MIN }), /price feed to the site is 25 minutes old. Live prices and the Buy watch push depend on it/);
  assert.match(await text({ pushes: [9, 30] }), /2 alerts from the site did not reach your phone/);
  assert.doesNotMatch(await text({ pushes: [1, 1500], relayAge: 25 * MIN }), /did not reach your phone/);
  assert.match(await text({ noRelay: true }), /price feed to the site is empty/);
  assert.match(await text({ relayMissing: ['XLM'] }), /price feed has no candles for XLM\. The Buy watch cannot alert on it\./);
  const quote = await text({ quotesMissing: ['HBAR'] });
  assert.match(quote, /price feed has no Binance price for HBAR\./, 'even if CoinGecko fills the board, Codex 2026-12-21'); assert.doesNotMatch(quote, /Buy watch cannot/);
  assert.match(await text({ quotesMissing: ['NEAR'], relayMissing: ['XLM', 'NEAR'] }), /no Binance price for NEAR and no candles for XLM, NEAR\. The Buy watch cannot alert on XLM, NEAR\./);
  assert.match(await text({ noUnits: true }), /cannot say whether its jobs are running/);
  assert.match(await text({ down: (u) => /fapi.*klines/.test(u) }), /Hourly candles could not be read for BTC futures/);
  assert.match(await text({ storedClose: 104 }), /Stored daily prices differ from the exchange: BTC/);
  assert.match(await text({ units: { 'fcs-trading-bot': { ExecMainExitTimestamp: stamp(NOW - 3 * HOUR) } } }), /The trading bot has not finished a run/);
  assert.equal(await text({ down: (u) => u.includes('bybit') }), '', 'one referee being down is noted, not pushed');
  assert.match(await text({ down: (u) => u.includes('bybit') || u.includes('okx') }), /Binance cannot be checked against anyone/);
});

test('a check that could not be made neither clears an old problem nor passes for a good one', async () => {
  // A wrong futures price, then the exchanges to compare with go away while it is still wrong.
  const gone = (u) => u.includes('bybit') || u.includes('okx') || u.includes('vision/api/v3/ticker');
  const { sent, out } = await series({ at: (i) => ({ perpPx: 1.03, down: i >= 3 ? gone : () => false }) }, 8);
  assert.ok(!sent.some((m) => /Fixed: Binance futures disagrees/.test(m.message)), 'no false all-clear');
  assert.ok(out.at(-1).state.open['exchanges:perp-off']);
  const jobs = await series({ at: (i) => ({ units: { 'fcs-trading-bot': { ExecMainExitTimestamp: stamp(NOW - 3 * HOUR) } }, noUnits: i >= 3 }) }, 8);
  assert.ok(!jobs.sent.some((m) => /Fixed: The trading bot/.test(m.message)));
});

test('a fault clears only when the same coin, candle, job or day has been seen healthy', async () => {
  const fixes = (r) => r.sent.filter((m) => /Fixed/.test(m.message)).length, still = (r, key) => !!r.out.at(-1).state.open[key];
  const hide = (coin) => (body) => Array.isArray(body) ? body.filter((x) => x.symbol !== `${coin}USDT`) : body;
  // BTC futures wrong, then BTC missing from that venue while the other three still agree on 14 coins.
  const a = await series({ at: (i) => ({ perpPx: i < 3 ? 1.03 : 1, edit: i >= 3 ? (u, b) => (u.includes('fapi/v2') ? hide('BTC')(b) : b) : null }) }, 8);
  assert.ok(still(a, 'exchanges:perp-off')); assert.equal(fixes(a), 0);
  // Candles 3% off OKX, then OKX answers with a single matching hour.
  const candle = (from) => (u, b) => (u.includes('okx.com') && u.includes('candles') ? { data: from(b.data) } : b);
  const b = await series({ at: (i) => ({ edit: candle(i < 3 ? (d) => d.map((k) => [k[0], '103', '104', '102', '103']) : (d) => d.slice(0, 2)) }) }, 8);
  assert.match(b.sent[0].message, /away from OKX/); assert.ok(still(b, 'candles:bad')); assert.equal(fixes(b), 0);
  // A job found late, then only ever seen starting.
  const late = (i) => ({ 'fcs-levels-watch': i < 3 ? { ExecMainExitTimestamp: stamp(NOW - 3 * HOUR) } : { ActiveState: 'activating', ExecMainExitTimestamp: 'n/a', ExecMainStartTimestamp: stamp(NOW + i * 10 * MIN - 5000) } });
  const c = await series({ at: (i) => ({ units: late(i) }) }, 8);
  assert.ok(c.sent.length >= 1); assert.equal(fixes(c), 0);
  const d = await series({ at: (i) => ({ units: i < 3 ? late(i) : {} }) }, 8);
  assert.equal(fixes(d), 1, 'and a good finish does clear it');
  // A good finish followed by a failed one is not a fix.
  const bad = (i) => ({ 'fcs-levels-watch': i < 3 ? { ExecMainExitTimestamp: stamp(NOW - 3 * HOUR) } : i === 3 ? {} : { Result: 'exit-code', ExecMainStatus: '1' } });
  const f = await series({ at: (i) => ({ units: bad(i) }) }, 8);
  assert.equal(fixes(f), 0);
  // BTC wrong on the site, then left out of the prices while it is still on a board.
  const board = (u, b) => (u.endsWith('/signals') ? { ...b, crypto: { favorites: COINS.map((symbol) => ({ symbol })) } } : b);
  const without = (u, b) => { const x = board(u, b); if (u.endsWith('/prices')) delete x.crypto.BTC; return x; };
  const g = await series({ at: (i) => ({ sitePx: i < 3 ? 1.05 : 1, edit: i < 3 ? board : without }) }, 8);
  assert.ok(still(g, 'site:wrong')); assert.equal(fixes(g), 0); assert.ok(g.sent.some((m) => /no live price for BTC/.test(m.message)));
  // BTC wrong on the site, then left out of the prices while the boards list other coins: a favourite never leaves.
  const others = (u, b) => (u.endsWith('/signals') ? { ...b, crypto: { movers: [{ symbol: 'NEAR' }] } } : b);
  const dropped = (u, b) => { const x = others(u, b); if (u.endsWith('/prices')) delete x.crypto.BTC; return x; };
  const h = await series({ at: (i) => ({ sitePx: i < 3 ? 1.05 : 1, edit: i < 3 ? others : dropped }) }, 8);
  assert.ok(still(h, 'site:wrong')); assert.equal(fixes(h), 0); assert.ok(h.sent.some((m) => /no live price for BTC/.test(m.message)));
  // A Buy watch coin missing from the candles is fixed only once its candles are back.
  const m = await series({ at: (i) => ({ relayMissing: i < 3 ? ['NEAR'] : [] }) }, 8);
  assert.match(m.sent[0].message, /no candles for NEAR/); assert.equal(m.sent[1].title, 'Data check: fixed');
  // A hole eleven days back must not be fixed by falling out of the ten-day window.
  const hole = (i, db) => { if (i === 0) db.prepare("DELETE FROM asset_daily_bars WHERE symbol = 'XLM' AND date = '2026-12-10'").run(); return {}; };
  const e = await series({ at: hole }, 5, 9 * HOUR);
  assert.match(e.sent[0].message, /XLM 12-10/); assert.equal(fixes(e), 0); assert.ok(still(e, 'history:missing'));
});

test('a feed or queue the monitor cannot read is a fault of its own, and clears nothing (Codex review, 2026-12-21)', async () => {
  const r = await series({ at: (i) => ({ relayAge: 25 * MIN, pushes: [30], unread: i >= 3 ? /live_quotes|push_outbox/ : null }) }, 8);
  const open = r.out.at(-1).state.open;
  assert.ok(open['site:feed'] && open['site:pushes'], 'old faults stay open while they cannot be checked');
  assert.ok(open['site:feed-unread'] && open['site:pushes-unread']); assert.equal(r.sent.filter((x) => /Fixed/.test(x.message)).length, 0);
  assert.ok(r.sent.some((x) => /could not read the stored price feed/.test(x.message)));
});

test('an answer with too little in it is an unread one, never a healthy one', async () => {
  const little = await series({ edit: (u, b) => (u.includes('okx.com') && u.includes('candles') ? { data: b.data.slice(0, 2) } : u.includes('interval=1d') ? [] : b) }, 2);
  const keys = Object.keys(little.out[1].state.open);
  assert.ok(keys.includes('candles:unread') && keys.includes('history:unread'), keys.join()); assert.equal(little.out[1].row.status, 'problems');
  assert.equal(little.out[1].state.candleHour, undefined); assert.equal(little.out[1].state.historyDay, undefined);
});

test('missing history: an older hole stays open through midnight, and the all-clear comes the same day', async () => {
  const hole = (i, db) => { if (i === 0) db.prepare("DELETE FROM asset_daily_bars WHERE symbol = 'XLM' AND date = '2026-12-17'").run(); return {}; };
  const night = await series({ from: Date.parse('2026-12-20T23:29:45Z'), at: hole }, 18);
  assert.equal(night.sent.length, 1); assert.match(night.sent[0].message, /missing from the store: XLM 12-17/);
  assert.ok(night.out.at(-1).state.open['history:missing'], 'still open at 02:00');
  const mended = await series({ at: (i, db) => { hole(i, db); if (i === 3) db.prepare("INSERT INTO asset_daily_bars VALUES ('XLM','2026-12-17',100)").run(); return {}; } }, 8);
  assert.equal(mended.sent.length, 2); assert.equal(mended.sent[1].title, 'Data check: fixed');
});

test('an exchange that never answers costs its own checks, not the look', async () => {
  const t0 = Date.now();
  const { out, sent } = await series({ hang: (u) => u.includes('okx.com'), groupMs: 60 }, 2);
  assert.ok(Date.now() - t0 < 5000); assert.equal(out[1].row.checks.site.compared, 14);
  assert.ok(!out[1].problems.some((p) => p.key === 'candles:bad')); assert.ok(sent.length <= 1);
});

test('while muted nothing counts as told, so unmuting brings the open problem to the phone', async () => {
  const { sent } = await series({ at: (i) => ({ perpPx: 1.03, muted: i < 5 }) }, 6);
  assert.equal(sent.length, 1); assert.match(sent[0].message, /Binance futures disagrees/);
});

test('an unsent push is tried again, and a dead database does not stop the checks', async () => {
  const { sent } = await series({ at: (i) => ({ perpPx: 1.03, noPush: i < 3 }) }, 5);
  assert.equal(sent.length, 1);
  const { out, sent: s2 } = await series({ noD1: true, siteAge: 70 * MIN }, 2);
  assert.equal(s2.length, 1); assert.match(s2[0].message, /70 minutes old/); assert.match(out[0].notes.join(), /heartbeat: D1 down/);
});

test('records: a failed part, a report that stopped, unscored calls and a followed coin without open interest are each named', async () => {
  const at = Date.parse('2026-12-28T12:00:00Z'), ago = (h) => new Date(at - h * HOUR).toISOString();
  const report = (source, h, status = 'ok', d = {}) => ({ source, checked_at: ago(h), status, detail_json: JSON.stringify(d) });
  const fine = { total: 300, open: 3 }, keys = (x) => recordProblems(x, at).map((p) => p.key);
  assert.deepEqual(keys({ reports: [report('daily-refresh', 30), report('score-audit', 24 * 8)], calls: fine }), []);
  const bad = recordProblems({ reports: [report('daily-refresh', 5, 'failed', { failed: ['best hours', 'swing times'] }), report('score-audit', 24 * 10)], calls: { total: 300, open: 40 } }, at);
  assert.deepEqual(bad.map((p) => p.key), ['records:daily-refresh', 'records:score-audit-late', 'records:scoring']);
  assert.match(bad[0].text, /failed: best hours and swing times|failed: best hours, swing times/); assert.match(bad[2].text, /40 of 300/);
  assert.deepEqual(keys({ reports: [], calls: fine }), ['records:daily-refresh-late', 'records:score-audit-late']);
  assert.deepEqual(recordProblems({ reports: [], calls: fine }, Date.parse('2026-12-22T00:00:00Z')), [], 'not before the reports exist');
  const { sent } = await series({ at: (i) => ({ oiMissing: i < 3 ? ['NEAR'] : [] }) }, 6);
  assert.equal(sent.length, 2); assert.match(sent[0].message, /No open interest is being stored for NEAR/); assert.match(sent[1].title, /fixed/);
});

test('messages stay plain, short and under the phone limit', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ key: `jobs:${i}`, text: 'Price-level alerts have not finished a run for 45 minutes (fcs-levels-watch).', since: NOW - 3 * HOUR }));
  const m = formatPush({ news: many, again: [], fixed: [] }, NOW);
  assert.ok(Buffer.byteLength(m.message) < 4096); assert.match(m.message, /Since 12-20 14:49 UTC/);
  assert.equal(formatPush({ news: [], again: [], fixed: [] }, NOW), null);
  for (const f of ['scripts/data-watch.mjs', 'docs/DATA_WATCH.md']) assert.doesNotMatch(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'), /—/);
  assert.ok(DW.confirm >= 2);
});

test('the :45 probe can observe the :42 relay finish without assuming success', async () => {
  const key='fcs-quote-relay', first=unit({ActiveState:'activating',ExecMainExitTimestamp:'n/a',ExecMainStartTimestamp:stamp(NOW-3000)});
  const snapshot={...good(),[key]:first};
  const delay=async()=>{};
  for (const result of ['success','exit-code']) {
    let reads=0;
    const finish={...first,ActiveState:'inactive',Result:result,ExecMainExitTimestamp:stamp(NOW+7000)};
    const sampled=await observeRelayFinish(async()=>++reads<3?snapshot:{[key]:finish},delay);
    assert.equal(sampled['fcs-account-journal'],snapshot['fcs-account-journal']);
    assert.equal(sampled[key].Result,result);
    const seen={[key]:{since:NOW-5*HOUR}};
    const late=jobProblems(sampled,seen,NOW+8000);
    assert.equal(late.some(p=>p.key==='jobs:'+key),result!=='success');
  }
  let tries=0;
  assert.equal(await observeRelayFinish(async()=>{tries++;return snapshot},delay),snapshot);
  assert.equal(tries,4);
  const old={[key]:{since:NOW-5*HOUR}};
  assert.ok(jobProblems(snapshot,old,NOW).some(p=>p.key==='jobs:'+key));
  let attempts=0;
  const changed=await observeRelayFinish(async()=>++attempts===1?snapshot:{[key]:unit({ExecMainStartTimestamp:stamp(NOW+57000)})},delay);
  assert.equal(changed,snapshot);
  assert.equal(await observeRelayFinish(async()=>null,delay),null);
});
