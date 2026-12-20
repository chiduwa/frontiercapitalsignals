import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COINS, DW, JOBS, UNWATCHED, advance, checkBars, compareSources, formatPush, historyProblems, jobProblems, loadDataHealth, marketRef, parseUnits, runDataWatch, siteProblems, systemdTime } from './scripts/data-watch.mjs';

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

test('the open-interest recorder, which is nearly always running, counts as alive by its latest start', () => {
  const run = (start) => jobProblems({ ...good(), 'fcs-oi-sampler': unit({ ActiveState: 'activating', ExecMainExitTimestamp: 'n/a', ExecMainStartTimestamp: stamp(start) }) }, { 'fcs-oi-sampler': { since: NOW - DAY } }, NOW);
  assert.deepEqual(run(NOW - 3 * MIN), []);
  assert.equal(run(NOW - 2 * HOUR)[0].key, 'jobs:fcs-oi-sampler', 'a hung run is caught');
  assert.equal(jobProblems({ ...good(), 'fcs-trading-bot': unit({ ActiveState: 'activating', ExecMainExitTimestamp: 'n/a', ExecMainStartTimestamp: stamp(NOW) }) }, { 'fcs-trading-bot': { since: NOW - DAY, ok: NOW - HOUR } }, NOW).length, 1, 'other jobs need a good finish');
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
  const site = (crypto, over = {}) => siteProblems({ signals: { generated_at: new Date(NOW - HOUR).toISOString() }, prices: { generated_at: new Date(NOW - MIN).toISOString(), crypto, ...over } }, ref, NOW);
  const keys = (r) => r.problems.map((p) => p.key);
  assert.deepEqual(keys(site({ BTC: { price: 100.4 }, EIGEN: { price: 1.01 }, AI: { price: 0.034 } })), [], 'small gaps and another coin with the same ticker are not faults');
  assert.deepEqual(keys(site({ BTC: { price: 100 }, ORCA: { price: 0 } })), ['site:zero']);
  assert.deepEqual(keys(site({ ARB: { price: 1.033 }, A: { price: 1 }, B: { price: 1 }, C: { price: 1 } })), ['site:wrong'], 'a tracked coin 3% off matters on its own');
  assert.deepEqual(keys(site({ EIGEN: { price: 1.11 }, A: { price: 1 }, B: { price: 1 }, C: { price: 1 } })), [], 'one small coin off does not');
  assert.deepEqual(keys(site({ BTC: { price: 100 } }, { generated_at: new Date(NOW - HOUR).toISOString() })), ['site:prices-old']);
  assert.deepEqual(keys(siteProblems({ signals: null, prices: null }, ref, NOW)), ['site:build', 'site:prices-old']);
});

test('stored history: a missing day and a wrong close are told apart, and a day the exchange lacks is not missing', () => {
  const truth = { BTC: { '2026-12-19': 100, '2026-12-18': 101 }, HYPE: { '2026-12-19': 60 } };
  const r = historyProblems([{ symbol: 'BTC', date: '2026-12-19', close: 103 }, { symbol: 'HYPE', date: '2026-12-19', close: 60.3 }], truth, ['2026-12-19', '2026-12-18']);
  assert.deepEqual(r.missing, ['BTC 12-18']); assert.deepEqual(r.wrong, ['BTC 12-19 +3.0%']);
});

test('a blip says nothing; a problem is told once, again after a day, and once more when fixed', () => {
  const open = {}, p = [{ key: 'site:wrong', text: 'x' }], ran = new Set(['site']);
  const go = (problems, at, r = ran) => { const t = advance(open, problems, r, at); for (const x of [...t.news, ...t.again]) Object.assign(open[x.key], { pushedAt: open[x.key].pushedAt || at, lastPush: at }); return [t.news.length, t.again.length, t.fixed.length]; };
  assert.deepEqual(go(p, NOW), [0, 0, 0]); assert.deepEqual(go([], NOW + 1), [0, 0, 0]); assert.deepEqual(Object.keys(open), []);
  go(p, NOW); assert.deepEqual(go(p, NOW + 10 * MIN), [1, 0, 0]); assert.deepEqual(go(p, NOW + 20 * MIN), [0, 0, 0]);
  assert.deepEqual(go([], NOW + 30 * MIN, new Set(['jobs'])), [0, 0, 0], 'a group that did not run cannot clear its problem');
  assert.equal(open['site:wrong'].clear, 0);
  assert.deepEqual(go(p, NOW + 25 * HOUR), [0, 1, 0]);
  assert.deepEqual(go([], NOW + 26 * HOUR), [0, 0, 0]); assert.deepEqual(go([], NOW + 27 * HOUR), [0, 0, 1]); assert.deepEqual(open, {});
});

// A whole world: exchanges, site, database and host, all healthy unless told otherwise.
function world({ now, sitePx = 1, siteAge = MIN, perpPx = 1, storedClose = 100, down = () => false, skew = 0 } = {}) {
  const px = (m = 1) => COINS.map((c) => [c, 100 * m]);
  const k = (step, n, at) => Array.from({ length: n }, (_, i) => { const t = Math.floor(at / step) * step - (n - 1 - i) * step; return [t, 100, 101, 99, 100, 5]; });
  return async (url) => {
    const at = now(); if (down(url)) throw new Error('HTTP 503');
    if (url.includes('/fapi/v1/time')) return { serverTime: at + skew };
    if (url.includes('fapi/v2/ticker')) return px(perpPx).map(([c, p]) => ({ symbol: `${c}USDT`, price: String(p) }));
    if (url.includes('binance.vision') && url.includes('ticker/price')) return px().map(([c, p]) => ({ symbol: `${c}USDT`, price: String(p) }));
    if (url.includes('okx.com') && url.includes('tickers')) return { data: px().map(([c, p]) => ({ instId: `${c}-USDT-SWAP`, last: String(p) })) };
    if (url.includes('bybit')) return { result: { list: px().map(([c, p]) => ({ symbol: `${c}USDT`, lastPrice: String(p) })) } };
    if (url.includes('okx.com')) return { data: k(HOUR, 26, at).reverse() };
    if (url.includes('interval=1d')) return k(DAY, 12, at);
    if (url.includes('klines')) return k(HOUR, 26, at);
    if (url.endsWith('/signals')) return { generated_at: new Date(at - HOUR).toISOString() };
    if (url.endsWith('/prices')) return { generated_at: new Date(at - siteAge).toISOString(), crypto: Object.fromEntries(px(sitePx).map(([c, p]) => [c, { price: p }])), feed: { copied: [] } };
    throw new Error(`unexpected ${url} ${storedClose}`);
  };
}
function database(close = 100) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0066_data_health.sql', import.meta.url), 'utf8'));
  db.exec('CREATE TABLE asset_daily_bars (symbol TEXT, date TEXT, close REAL, PRIMARY KEY (symbol, date))');
  for (const c of COINS) for (let i = 1; i <= 14; i++) db.prepare('INSERT INTO asset_daily_bars VALUES (?,?,?)').run(c, new Date(NOW + DAY - i * DAY).toISOString().slice(0, 10), close);
  return { db, query: async (sql, params = []) => db.prepare(sql).all(...params) };
}
async function series(opts, looks, step = 10 * MIN) {
  let now = NOW; const dataDir = mkdtempSync(join(tmpdir(), 'dw-')), sent = [], d = database(opts.storedClose), rec = join(dataDir, 'rec'); writeFileSync(rec, 'x');
  const out = [];
  for (let i = 0; i < looks; i++, now += step) {
    const o = typeof opts.at === 'function' ? { ...opts, ...opts.at(i) } : opts;
    const wrote = (now - (o.recorderAge || MIN)) / 1000; utimesSync(rec, wrote, wrote);
    const units = Object.fromEntries(Object.keys(JOBS).map((j) => [j, unit({ ExecMainExitTimestamp: stamp(now - MIN), ...(o.units?.[j] || {}) })]));
    out.push(await runDataWatch({ fetchJson: world({ ...o, now: () => now }), readUnits: async () => units, query: o.noD1 ? async () => { throw new Error('D1 down'); } : d.query,
      post: o.noPush ? async () => { throw new Error('ntfy down'); } : async (m) => sent.push(m), dataDir, recorderFile: () => rec, now, clock: () => now, log: () => {} }));
  }
  return { out, sent, d };
}

test('a healthy world is silent, runs every group and leaves a heartbeat the build can read', async () => {
  const { out, sent, d } = await series({}, 8);
  assert.deepEqual(out.map((o) => o.problems.map((p) => p.key)), Array(8).fill([])); assert.equal(sent.length, 0);
  assert.equal(out[0].row.checks.candles.read, 28); assert.equal(out[0].row.checks.history.coins, 14); assert.equal(out[0].state.historyDay, '2026-12-19');
  const h = await loadDataHealth((sql) => d.query(sql));
  assert.deepEqual(h, { checkedAt: out.at(-1).row.checkedAt, status: 'ok' }, 'the public payload never names a job or a feed');
  assert.equal(JSON.parse(d.db.prepare('SELECT detail_json FROM data_health').get().detail_json).checks.exchanges.compared, 14);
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
  assert.match(await text({ recorderAge: 40 * MIN }), /liquidation recorder has written nothing for 4\d minutes|for 40 minutes/);
  assert.match(await text({ storedClose: 104 }), /Stored daily prices differ from the exchange: BTC/);
  assert.match(await text({ units: { 'fcs-trading-bot': { ExecMainExitTimestamp: stamp(NOW - 3 * HOUR) } } }), /The trading bot has not finished a run/);
  assert.equal(await text({ down: (u) => u.includes('bybit') || u.includes('okx') }), '', 'a referee being down is noted, not pushed');
});

test('an unsent push is tried again, and a dead database does not stop the checks', async () => {
  const { sent } = await series({ at: (i) => ({ perpPx: 1.03, noPush: i < 3 }) }, 5);
  assert.equal(sent.length, 1);
  const { out, sent: s2 } = await series({ noD1: true, siteAge: 70 * MIN }, 2);
  assert.equal(s2.length, 1); assert.match(out[0].notes.join(), /heartbeat: D1 down/);
});

test('messages stay plain, short and under the phone limit', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ key: `jobs:${i}`, text: 'Price-level alerts have not finished a run for 45 minutes (fcs-levels-watch).', since: NOW - 3 * HOUR }));
  const m = formatPush({ news: many, again: [], fixed: [] }, NOW);
  assert.ok(Buffer.byteLength(m.message) < 4096); assert.match(m.message, /Since 12-20 14:49 UTC/);
  assert.equal(formatPush({ news: [], again: [], fixed: [] }, NOW), null);
  for (const f of ['scripts/data-watch.mjs', 'docs/DATA_WATCH.md']) assert.doesNotMatch(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'), /—/);
  assert.ok(DW.confirm >= 2);
});
