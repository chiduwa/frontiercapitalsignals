// Data watch: every ten minutes on the trading host, checks that what the models and alerts read is right and on time.
//
// Why (Kwame, 2026-12-20: "ensure that we always get accurate and timely data else our models might be useless"). An audit
// that day found the stored daily history sound (14 coins, 90 of 90 days, closes within 0.6% of the exchange) and these gaps:
//   - the site's live prices were up to 11% off, one was zero, and at 17:52 UTC all 37 were an hour old but stamped "now";
//   - nothing watched the host's own jobs: the account journal failed 1,403 times in two weeks without a word.
//
// Six groups of checks. Each problem must be seen twice before it is pushed, is pushed once (again after a day if it lasts),
// and is followed by a "fixed" push.
//   jobs       every scheduled job has finished a run recently
//   exchanges  Binance futures, Binance spot, OKX and Bybit agree on 14 coins; the host clock agrees with Binance
//   candles    hourly candles are closed, complete and in order, and agree between Binance and OKX (once an hour)
//   site       the site's build and live prices are recent, and the prices match the exchanges
//   history    yesterday's daily bars are stored and match the exchange (once a day)
//   recorder   the liquidation and open-interest recorders are still storing
//
// A check that could not be made is never read as good news: it is its own problem, and it cannot clear an older one.
//
// It only reads. No orders, no model or alert is switched off by it. Its own heartbeat goes to D1 (data_health); the hourly
// build publishes that row and the site's health check pages if it stops, so either side going quiet is noticed by the other.
// DATA_WATCH_PUSH=off silences the phone.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RELAY_COINS } from './quote-relay.mjs';
import { FOLLOWED } from '../push-policy.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const finite = Number.isFinite;

export const COINS = Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'NEAR', 'BNB', 'TRX', 'ZEC', 'DOGE', 'LINK', 'HYPE']);
// Always on the site (FAVORITE_SYMBOLS in worker.js; test-data-watch.mjs keeps them equal). One missing from an answer
// is a fault in that answer: it cannot have left the boards, so it can never count as fixed by being absent.
export const ALWAYS_SHOWN = Object.freeze(['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB']);

export const DW = Object.freeze({
  confirm: 2,             // consecutive looks before a push
  remindHours: 24,
  againHours: 6,          // a problem that comes and goes is not pushed anew within this long...
  againHoursImportant: 1, // ...or this long when money depends on it
  exchangeGapPct: 1.5,    // one exchange against the median of the others
  candleGapPct: 1.5,
  clockMs: 2000,
  siteBuildHours: 3,
  sitePriceMinutes: 20,
  sitePricePct: 2,        // a site price further than this from the exchanges is wrong
  siteShare: 0.15,        // ...and this share of them wrong is a feed problem, not one odd coin
  otherCoinPct: 40,       // further than this is another coin sharing the ticker
  pushMinutes: 4,         // a push the site could not send itself goes out within a minute
  relayMinutes: 5,        // the Worker refuses relayed prices older than this
  historyPct: 1,
  historyDays: 10,
  historyDueHour: 12,     // yesterday's bars must be stored by 12:00 UTC
  recorderMinutes: 15,
  recorderQuietMinutes: 30, // some coin is liquidated every few minutes; the collector itself reconnects after 10
  openInterestMinutes: 30,
  dailyRefreshHours: 40,  // the daily job; GitHub can start it many hours late
  scoreAuditDays: 9,      // the weekly check of prices and scores
  scoringGraceHours: 6,   // a 24-hour call is scored within an hour of its close
  unscoredShare: 0.1,     // ...and a coin may leave the scan, so a few may stay open
  recordsFrom: '2026-12-23', // before this the two reports below may not exist yet
  groupMs: 75_000,        // no group of checks may hold up the rest
});

// Longest normal silence in minutes, what the job does in plain words, whether money depends on it.
// Every fcs-*.timer must be here or in UNWATCHED (test-data-watch.mjs).
export const JOBS = Object.freeze({
  'fcs-trading-protection': [12, 'trade protection', true],
  'fcs-trading-bot': [25, 'the trading bot', true],
  'fcs-flush-exec': [25, 'the flush trader', true],
  'fcs-quote-relay': [8, 'the price feed to the site', true],
  'fcs-account-journal': [60, 'the trade journal'],
  'fcs-burst-watch': [25, 'sudden-burst alerts'],
  'fcs-event-watch': [15, 'exchange-news alerts'],
  'fcs-near-watch': [16, 'NEAR forecasts and setups'],
  'fcs-xlm-watch': [16, 'XLM forecasts and setups'],
  'fcs-btc-watch': [16, 'BTC forecasts and setups'],
  'fcs-eth-watch': [16, 'ETH forecasts and setups'],
  'fcs-levels-watch': [40, 'price-level alerts'],
  'fcs-fuel-shadow': [50, 'the squeeze-warning log'],
  'fcs-futures-gap': [130, 'the futures-gap reading'],
  'fcs-flash-shadow': [130, 'the flash-risk log'],
  'fcs-standout-watch': [130, 'stand-out coin alerts'],
  'fcs-range-watch': [130, 'the range digest'],
  'fcs-positioning-watch': [130, 'positioning alerts'],
  'fcs-market-log': [130, 'the hourly market log'],
  'fcs-pump-fade': [130, 'the pump-fade log'],
  'fcs-policy-history': [200, 'the bot policy research'],
  'fcs-trading-bot-update': [200, 'the hourly code update'],
  'fcs-sim-watch': [780, 'the simulation scoreboard'],
  'fcs-binance-collector': [780, 'the funding-rate collector']
});
export const UNWATCHED = Object.freeze({
  'fcs-data-watch': 'this job; the site health check watches it',
  'fcs-oi-sampler': 'runs without a pause, so a finish is never seen; judged by what it stores (recorder:open-interest)',
  'fcs-golive': 'ran once in September',
  'fcs-spot-bot': 'the Binance spot account is closed'
});

// ---- pure parts -------------------------------------------------------------------------------------

export function median(xs) {
  const a = xs.filter(finite).sort((x, y) => x - y), m = a.length >> 1;
  return a.length ? (a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) : NaN;
}
const pct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const span = (min) => (min < 90 ? `${Math.round(min)} minutes` : min < 48 * 60 ? `${Math.round(min / 60)} hours` : `${Math.round(min / 1440)} days`);
// An age in minutes that is neither too old nor in the future (a clock may be a little off).
const recentAge = (age, limit) => age >= -2 && age < limit;
const listed = (xs, n = 4) => xs.slice(0, n).join(', ') + (xs.length > n ? ` and ${xs.length - n} more` : '');

// "Sun 2026-12-20 17:48:03 UTC" (the host runs on UTC)
export function systemdTime(s) {
  const m = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC/.exec(s || '');
  return m ? Date.parse(`${m[1]}T${m[2]}Z`) : NaN;
}
export function parseUnits(text) {
  return Object.fromEntries(String(text).split(/\n\s*\n/).map((block) => Object.fromEntries(block.trim().split('\n')
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))).filter((u) => u.Id).map((u) => [u.Id.replace(/\.service$/, ''), u]));
}

// seen: { job: { ok: last good finish, bad: last failed one, since: first time this watch looked } }, updated in place. Only
// the latest run is visible, so a good finish is remembered: a job that fails now and then is fine, one with no good run for
// too long is not. While a run is going systemd does not say how the last one ended (the journal takes 5 minutes of every 15),
// so a run in progress counts from its start, for a while: not when a failed finish was seen within the job's own limit, and
// not once four limits have passed without one good finish seen. It only delays an alarm. It never clears one (jobFixed).
export function jobProblems(units, seen, now, jobs = JOBS) {
  const out = [];
  for (const [job, [quiet, name, money]] of Object.entries(jobs)) {
    const u = units[job], s = (seen[job] ||= { since: now });
    const end = systemdTime(u?.ExecMainExitTimestamp), start = systemdTime(u?.ExecMainStartTimestamp);
    const running = u && /^(activating|active|deactivating)$/.test(u.ActiveState) && !finite(end);
    if (!running && finite(end)) {
      const good = u.Result === 'success' && Number(u.ExecMainStatus) === 0;
      s[good ? 'ok' : 'bad'] = Math.max(s[good ? 'ok' : 'bad'] || 0, end);
    }
    const trusted = running && finite(start) && !(s.bad > (s.ok || 0) && now - s.bad < quiet * MIN) && now - (s.ok || s.since) < 4 * quiet * MIN;
    const last = Math.max(s.ok || 0, trusted ? start : 0);
    const silent = (now - (last || s.since)) / MIN;
    if (silent > quiet) {
      out.push({ key: `jobs:${job}`, important: !!money,
        text: `${name[0].toUpperCase()}${name.slice(1)} has not finished a run for ${last ? '' : 'at least '}${span(silent)} (${job}).` });
    }
  }
  return out;
}

// A late job is fixed when a good finish was seen after it was found late, and no failed one since.
export const jobFixed = (seen, job, open) => !open || (seen[job]?.ok > open.since && !(seen[job].bad > seen[job].ok));

// The recorder's own health line, written every minute: it can be running and still be losing or receiving nothing.
// lost: how many events it had dropped at the last look (counts restart with the process).
export const recorderLost = (last) => ['droppedLowDisk', 'droppedStorageProbe', 'droppedWriteError'].reduce((n, k) => n + (last?.counts?.[k] || 0), 0);
export function recorderProblem(last, now, lost = 0) {
  const key = 'recorder:liquidations', quiet = (now - last?.lastWrittenMs) / MIN, age = (now - last?.r) / MIN;
  if (!last) return { key, text: 'The liquidation recorder has left no record today.' };
  if (!recentAge(age, DW.recorderMinutes)) return { key, text: age < 0 ? 'The liquidation recorder writes times in the future.' : `The liquidation recorder has written nothing for ${finite(age) ? span(age) : 'an unknown time'}.` };
  if (recorderLost(last) > lost) return { key, text: `The liquidation recorder lost ${recorderLost(last) - lost} events since the last look.` };
  if (last.storageGap) return { key, text: `The liquidation recorder is running but not saving (${String(last.storageGap.reason || 'unknown').replaceAll('_', ' ')}).` };
  if (last.state !== 'open') return { key, text: 'The liquidation recorder is not connected to Binance.' };
  if (!recentAge(quiet, DW.recorderQuietMinutes)) return { key, text: `The liquidation recorder has saved no liquidation for ${finite(quiet) ? span(quiet) : 'a whole run'}.` };
  return null;
}

// bars: [{ t: open time, o, h, l, c }], closed ones only. Returns what is wrong, or [].
export function checkBars(bars, { stepMs, now, minBars, graceMs = 5 * MIN }) {
  const bad = [];
  if (!Array.isArray(bars) || bars.length < minBars) return [`only ${bars?.length || 0} of ${minBars} candles`];
  if (now - (bars.at(-1).t + stepMs) > stepMs + graceMs) bad.push(`the last closed candle is ${span((now - bars.at(-1).t - stepMs) / MIN)} old`);
  if (bars.at(-1).t + stepMs > now) bad.push('the last candle is from the future');
  const gap = bars.findIndex((b, i) => i && b.t !== bars[i - 1].t + stepMs);
  if (gap > 0) bad.push(`candles missing or out of order at ${new Date(bars[gap].t).toISOString().slice(5, 16).replace('T', ' ')}`);
  if (bars.some((b) => !(b.l > 0) || ![b.o, b.h, b.c].every(finite) || b.h < Math.max(b.o, b.c) || b.l > Math.min(b.o, b.c))) bad.push('impossible prices in a candle');
  return bad;
}

// tables: { source: { COIN: price } }. A source is judged only where at least three quote the coin; two cannot say who is wrong.
export function compareSources(tables, coins = COINS, maxPct = DW.exchangeGapPct) {
  const off = {}, ref = {}, judged = {};
  let worst = 0, compared = 0;
  for (const coin of coins) {
    const quotes = Object.entries(tables).map(([s, t]) => [s, t?.[coin]]).filter(([, p]) => p > 0);
    if (quotes.length) ref[coin] = median(quotes.map((q) => q[1]));
    if (quotes.length < 3) continue;
    compared++;
    for (const [s, p] of quotes) {
      (judged[s] ||= []).push(coin);
      const gap = (p / median(quotes.filter((q) => q[0] !== s).map((q) => q[1])) - 1) * 100;
      worst = Math.max(worst, Math.abs(gap));
      if (Math.abs(gap) > maxPct) (off[s] ||= []).push(`${coin} ${pct(gap)}`);
    }
  }
  return { off, judged, ref, worst, compared };
}

// What an outsider would say each coin is worth: at least two exchanges within 2% of each other.
export function marketRef(tables) {
  const out = {};
  for (const coin of new Set(Object.values(tables).flatMap((t) => Object.keys(t || {})))) {
    const q = Object.values(tables).map((t) => t?.[coin]).filter((p) => p > 0);
    if (q.length >= 2 && Math.max(...q) / Math.min(...q) < 1.02) out[coin] = median(q);
  }
  return out;
}

export const boardCoins = (signals) => new Set(Object.values(signals?.crypto || {}).filter(Array.isArray).flat().map((r) => r?.symbol).filter(Boolean));

// checked: per problem, the coins this look could judge.
export function siteProblems({ signals, prices }, ref, now) {
  const out = [], stats = {};
  const built = (now - Date.parse(signals?.generated_at)) / HOUR;
  stats.buildHours = finite(built) ? Math.round(built * 10) / 10 : null;
  if (!recentAge(built * 60, DW.siteBuildHours * 60)) out.push({ key: 'site:build', important: true, text: built < 0 ? "The site's hourly update carries a time in the future." : `The site's hourly update is ${finite(built) ? `${built.toFixed(1)} hours old` : 'missing'}. Its scores and levels are out of date.` });
  const age = (now - Date.parse(prices?.generated_at)) / MIN;
  stats.priceMinutes = finite(age) ? Math.round(age) : null;
  if (!recentAge(age, DW.sitePriceMinutes)) out.push({ key: 'site:prices-old', text: age < 0 ? "The site's live prices carry a time in the future." : `The site's live prices are ${finite(age) ? `${span(age)} old` : 'missing'}.` });
  const rows = Object.entries(prices?.crypto || {}), priced = rows.filter(([, r]) => r?.price > 0).map(([s]) => s), zero = rows.filter(([, r]) => !(r?.price > 0)).map(([s]) => s);
  const gaps = rows.filter(([s, r]) => r?.price > 0 && ref[s] > 0).map(([s, r]) => [s, (r.price / ref[s] - 1) * 100])
    .filter(([s, g]) => COINS.includes(s) || Math.abs(g) < DW.otherCoinPct).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const wrong = gaps.filter(([, g]) => Math.abs(g) > DW.sitePricePct), right = gaps.filter(([, g]) => Math.abs(g) <= DW.sitePricePct).map(([s]) => s);
  // A followed coin on the boards that has no live price of its own is a feed fault, whether it is marked as a copy or left out.
  const board = boardCoins(signals), given = new Set(rows.map(([s]) => s));
  const copies = COINS.filter((s) => (given.has(s) ? prices.crypto[s]?.copied_from !== undefined : rows.length && (board.has(s) || ALWAYS_SHOWN.includes(s))));
  Object.assign(stats, { compared: gaps.length, wrong: wrong.length, worst: gaps[0] ? `${gaps[0][0]} ${pct(gaps[0][1])}` : null, copied: prices?.feed?.copied?.length ?? null });
  if (prices && (zero.length || !rows.length)) out.push({ key: 'site:zero', coins: zero, text: rows.length ? `The site shows no price for ${listed(zero)}.` : 'The site shows no crypto prices at all.' });
  if (copies.length) out.push({ key: 'site:copied', coins: copies, text: `The site has no live price for ${listed(copies)} and shows the one from its last hourly update.` });
  if (wrong.some(([s]) => COINS.includes(s)) || (wrong.length >= 3 && wrong.length > gaps.length * DW.siteShare)) {
    out.push({ key: 'site:wrong', coins: wrong.map(([s]) => s), text: `${wrong.length} of ${gaps.length} site prices are more than ${DW.sitePricePct}% off the exchanges: ${listed(wrong.map(([s, g]) => `${s} ${pct(g)}`))}.` });
  }
  return { problems: out, stats, checked: { 'site:zero': priced, 'site:copied': rows.filter(([, r]) => r?.copied_from === undefined).map(([s]) => s), 'site:wrong': right } };
}

// The exchange's own daily closes must be whole before anything is judged by them.
function fullHistory(days, closes) {
  const lacking = days.filter((d) => !(closes[d] > 0));
  if (lacking.length) throw new Error(`exchange bars missing for ${listed(lacking)}`);
  return closes;
}

// stored: D1 rows { symbol, date, close }; truth: { COIN: { date: close } }. Days the exchange lists and D1 lacks, or disagree
// on. The newest day may still be on its way until the due hour (graceDay); an older one may not.
// Entries are { id: 'COIN date', text }; sound lists the coin-days that agreed.
export function historyProblems(stored, truth, days, graceDay = null) {
  const by = {};
  for (const r of stored) (by[r.symbol] ||= {})[r.date] = r.close;
  const missing = [], wrong = [], waiting = [], sound = [];
  for (const [coin, closes] of Object.entries(truth)) for (const d of days) {
    if (!(closes[d] > 0)) continue;
    const have = by[coin]?.[d], id = `${coin} ${d}`, gap = (have / closes[d] - 1) * 100;
    if (!(have > 0)) (d === graceDay ? waiting : missing).push({ id, text: `${coin} ${d.slice(5)}` });
    else if (Math.abs(gap) > DW.historyPct) wrong.push({ id, text: `${coin} ${d.slice(5)} ${pct(gap)}` });
    else sound.push(id);
  }
  return { missing, wrong, waiting, sound };
}

// open: { key: { text, important, coins, n, since, pushedAt, lastPush, clear } }, updated in place. A problem remembers every
// coin, candle, day or job it was ever about. good: a Map of what this look verified as fine: key -> true, or the list of
// things it could judge. A problem clears only when all of its own were among them: not seeing a fault is not seeing it gone.
// recent: { key: last push }, kept after a problem clears. Returns what is worth telling a person.
export function advance(open, problems, good, now, { confirm = DW.confirm, remindHours = DW.remindHours, recent = {} } = {}) {
  const news = [], again = [], fixed = [], live = new Set(problems.map((p) => p.key));
  for (const p of problems) {
    const o = (open[p.key] ||= { n: 0, since: now });
    Object.assign(o, { text: p.text, important: !!p.important, coins: [...new Set([...(o.coins || []), ...(p.coins || [])])], n: o.n + 1, clear: 0 });
    if (o.n < confirm) continue;
    const wait = (o.important ? DW.againHoursImportant : DW.againHours) * HOUR;
    if (!o.pushedAt) { if (!(now - recent[p.key] < wait)) news.push({ key: p.key, ...o }); }
    else if (now - o.lastPush >= remindHours * HOUR) again.push({ key: p.key, ...o });
  }
  for (const [key, o] of Object.entries(open)) {
    if (live.has(key)) continue;
    const seen = good.get(key);
    if (seen !== true && !(Array.isArray(seen) && (o.coins || []).every((c) => seen.includes(c)))) { o.clear = 0; continue; }
    o.clear = (o.clear || 0) + 1;
    if (!o.pushedAt) delete open[key]; else if (o.clear >= confirm) { fixed.push({ key, ...o }); delete open[key]; }
  }
  return { news, again, fixed };
}

export function formatPush({ news, again, fixed }, now) {
  const bad = [...news, ...again];
  if (!bad.length && !fixed.length) return null;
  const line = (p) => `- ${p.text}${now - p.since > 2 * HOUR ? ` Since ${new Date(p.since).toISOString().slice(5, 16).replace('T', ' ')} UTC.` : ''}`;
  return {
    title: bad.length ? `Data check: ${bad.length} problem${bad.length > 1 ? 's' : ''}` : 'Data check: fixed',
    message: [...bad.map(line), ...(bad.length ? ['Treat alerts that depend on this with care until it is fixed.'] : []),
      ...fixed.map((p) => `- Fixed: ${p.text} Lasted ${span((now - p.since) / MIN)}.`)].join('\n').slice(0, 3800),
    priority: bad.some((p) => p.important) ? 'high' : null
  };
}

// Are the records behind the models being kept? reports: data_health rows left by jobs that run elsewhere; calls: the volume
// calls whose window has closed, in all and still unscored. Each report names what failed, in plain words.
export function recordProblems({ reports, calls }, now) {
  const by = Object.fromEntries(reports.map((r) => [r.source, r])), out = [];
  const detail = (r) => { try { return JSON.parse(r.detail_json); } catch { return {}; } };
  const due = now >= Date.parse(DW.recordsFrom);
  for (const [source, name, hours] of [['daily-refresh', 'The daily refresh of the model tables', DW.dailyRefreshHours], ['score-audit', 'The weekly check that prices and scores belong to the right coin', DW.scoreAuditDays * 24]]) {
    const r = by[source], age = r ? (now - Date.parse(r.checked_at)) / HOUR : NaN;
    if (!r && !due) continue;
    if (!(age >= -0.1 && age <= hours)) out.push({ key: `records:${source}-late`, text: `${name} ${r ? `last ran ${span(age * 60)} ago` : 'has never reported'}.` });
    else if (r.status !== 'ok') {
      const d = detail(r), parts = Array.isArray(d.failed) && d.failed.length ? `: ${listed(d.failed)}` : d.error ? `: ${String(d.error).slice(0, 120)}` : '';
      out.push({ key: `records:${source}`, text: `${name} failed${parts}. Those numbers are old until it is fixed.` });
    }
  }
  if (calls.total >= 20 && calls.open / calls.total > DW.unscoredShare) out.push({ key: 'records:scoring', text: `${calls.open} of ${calls.total} volume warnings from the last days were never scored. Their track record is not being kept.` });
  return out;
}

// ---- one look ---------------------------------------------------------------------------------------

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const table = (rows, sym, price) => Object.fromEntries((Array.isArray(rows) ? rows : []).map((r) => [sym(r), Number(price(r))]).filter(([s, p]) => s && p > 0));
const usdt = (s) => (/^[A-Z0-9]+USDT$/.test(s || '') ? s.slice(0, -4) : null);
const kline = (k) => ({ t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]) });
const closed = (bars, stepMs, now) => bars.filter((b) => b.t + stepMs <= now);

// Stops waiting after ms. The work may go on, but the look does not depend on it.
function within(ms, work) {
  let timer;
  return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${Math.round(ms / 1000)}s`)), ms); })]).finally(() => clearTimeout(timer));
}
// fn over items, a few at a time, until the deadline. What was not ready by then is left out.
async function eachWithin(ms, items, width, fn) {
  const out = {};
  let i = 0, over = false;
  const all = Promise.all(Array.from({ length: width }, async () => { while (i < items.length && !over) { const it = items[i++], r = await fn(it); if (!over) out[it] = r; } }));
  await within(ms, all).catch(() => {});
  over = true;
  return out;
}

export async function runDataWatch({ fetchJson, readUnits, query, post, dataDir, recorderLast, now = Date.now(), clock = Date.now, groupMs = DW.groupMs, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const statePath = join(dataDir, 'state.json');
  const st = { jobs: {}, open: {}, recent: {}, ...readJson(statePath, {}) };
  const problems = [], good = new Map(), checks = {}, notes = [];
  // One line per check: it is a problem, or it was verified as fine, for the things in checked (true: for everything it is about).
  const judge = (key, bad, text, { important = false, coins = [], checked = true } = {}) => { if (bad) problems.push({ key, text, important, coins }); else good.set(key, checked); };
  const attempt = async (label, fn) => { try { return await within(groupMs, fn()); } catch (e) { notes.push(`${label}: ${String(e?.message || e).slice(0, 90)}`); return null; } };
  const open = (group) => Object.keys(st.open).some((k) => k.startsWith(`${group}:`));

  const units = await attempt('systemd', readUnits);
  judge('jobs:unreadable', !units, 'The server cannot say whether its jobs are running.', { important: true });
  if (units) {
    const p = jobProblems(units, st.jobs, now);
    problems.push(...p);
    for (const job of Object.keys(JOBS)) if (jobFixed(st.jobs, job, st.open[`jobs:${job}`])) good.set(`jobs:${job}`, true);
    checks.jobs = { watched: Object.keys(JOBS).length, late: p.length };
  }

  const clockCheck = async () => {
    const a = clock(), t = (await fetchJson('https://fapi.binance.com/fapi/v1/time')).serverTime, b = clock();
    return t - (a + b) / 2;
  };
  // With the Buy watch coins each row holds: a fresh row can still lack a coin whose candles or quote failed (Codex review,
  // 2026-12-21). json_type looks the nine up directly: two rows read, not every quote in the row.
  const holds = (c) => `CASE WHEN json_type(body, (CASE name WHEN 'spot-bars' THEN '$.bars.' ELSE '$.quotes.' END) || '${c}') IS NULL THEN '' ELSE '${c},' END`;
  const relaySince = query ? attempt('price feed', () => query(`SELECT name, observed_at, ${RELAY_COINS.map(holds).join(' || ')} AS coins FROM live_quotes WHERE name IN ('spot-quotes', 'spot-bars')`)) : null;
  const stuck = query ? attempt('phone pushes', () => query('SELECT COUNT(*) AS n FROM push_outbox WHERE sent_at IS NULL AND queued_at < ? AND queued_at > ?', [new Date(clock() - DW.pushMinutes * MIN).toISOString(), new Date(clock() - DAY).toISOString()])) : null;
  const oiSince = query ? attempt('open interest', async () => Number((await query("SELECT MAX(ts) AS ts FROM oi_tick WHERE symbol = 'BTC'"))[0]?.ts)) : null;
  const [perp, spot, okx, bybit, skew] = await Promise.all([
    attempt('Binance futures', async () => table(await fetchJson('https://fapi.binance.com/fapi/v2/ticker/price'), (r) => usdt(r.symbol), (r) => r.price)),
    attempt('Binance spot', async () => table(await fetchJson('https://data-api.binance.vision/api/v3/ticker/price'), (r) => usdt(r.symbol), (r) => r.price)),
    attempt('OKX', async () => table((await fetchJson('https://www.okx.com/api/v5/market/tickers?instType=SWAP')).data, (r) => (/-USDT-SWAP$/.test(r.instId) ? r.instId.slice(0, -10) : null), (r) => r.last)),
    attempt('Bybit', async () => table((await fetchJson('https://api.bybit.com/v5/market/tickers?category=linear')).result?.list, (r) => usdt(r.symbol), (r) => r.lastPrice)),
    attempt('clock', clockCheck)
  ]);
  const names = { perp: 'Binance futures', spot: 'Binance spot', okx: 'OKX', bybit: 'Bybit' };
  const tables = { perp, spot, okx, bybit };
  const agree = compareSources(tables);
  const referees = ['okx', 'bybit'].filter((s) => tables[s] && COINS.filter((c) => tables[s][c] > 0).length >= COINS.length / 2);
  checks.exchanges = { compared: agree.compared, worstPct: Math.round(agree.worst * 100) / 100, referees: referees.length, clockMs: skew == null ? null : Math.round(skew) };
  for (const s of ['perp', 'spot']) {
    const lacking = COINS.filter((c) => !(tables[s]?.[c] > 0));
    judge(`exchanges:${s}-down`, lacking.length, `${names[s]} prices are not arriving${lacking.length < COINS.length ? ` for ${listed(lacking)}` : ''}. Alerts that read them are blind.`, { important: true });
    const off = agree.off[s] || [];
    judge(`exchanges:${s}-off`, off.length, `${names[s]} disagrees with the other exchanges: ${listed(off)}. Alerts may be using a wrong price.`, { important: true, coins: off.map((x) => x.split(' ')[0]), checked: agree.judged[s] || [] });
  }
  for (const s of ['okx', 'bybit']) if (agree.off[s]) notes.push(`${names[s]} off: ${listed(agree.off[s])}`);
  judge('exchanges:referees', !referees.length, 'OKX and Bybit both give no prices, so Binance cannot be checked against anyone.');
  judge('exchanges:clock-unread', skew == null, 'The server clock could not be compared with Binance.');
  if (skew != null) judge('exchanges:clock', Math.abs(skew) > DW.clockMs, `The server clock is ${(Math.abs(skew) / 1000).toFixed(1)} seconds ${skew > 0 ? 'behind' : 'ahead of'} Binance. Candles may be read too early or too late.`, { important: true });

  if (recorderLast) {
    const last = await attempt('liquidation recorder', async () => recorderLast(now)), p = recorderProblem(last, now, recorderLost(last) >= (st.lost || 0) ? st.lost || 0 : 0);
    st.lost = recorderLost(last);
    checks.recorder = { minutes: last?.r ? Math.round((now - last.r) / MIN) : null };
    judge('recorder:liquidations', p, p?.text);
  }

  const hour = Math.floor(now / HOUR);
  if (now % HOUR > 2 * MIN && (st.candleHour !== hour || open('candles'))) {
    const got = await eachWithin(groupMs, COINS, 4, async (coin) => {
      const bars = (label, url, map) => attempt(`${coin} ${label}`, async () => closed(map(await fetchJson(url)), HOUR, now).slice(-24));
      const [futures, spotBars, okxBars] = await Promise.all([
        bars('futures candles', `https://fapi.binance.com/fapi/v1/klines?symbol=${coin}USDT&interval=1h&limit=26`, (k) => k.map(kline)),
        bars('spot candles', `https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1h&limit=26`, (k) => k.map(kline)),
        bars('OKX candles', `https://www.okx.com/api/v5/market/candles?instId=${coin}-USDT-SWAP&bar=1H&limit=26`, (k) => (k.data || []).map(kline).reverse())
      ]);
      return { futures, spot: spotBars, okx: okxBars };
    });
    const bad = [], unread = [], sound = [];
    let read = 0;
    for (const coin of COINS) {
      const okxBars = got[coin]?.okx, okxWhy = okxBars ? checkBars(okxBars, { stepMs: HOUR, now, minBars: 24 }) : ['no answer'];
      if (okxWhy.length) unread.push(`${coin} OKX`);
      for (const label of ['futures', 'spot']) {
        const b = got[coin]?.[label], id = `${coin} ${label}`;
        if (!b) { unread.push(id); continue; }
        read++;
        const why = checkBars(b, { stepMs: HOUR, now, minBars: 24 });
        if (why.length) { bad.push({ id, text: `${id}: ${why.join(', ')}` }); continue; }
        const ref = new Map((okxBars || []).map((x) => [x.t, x.c]));
        const gaps = b.filter((x) => ref.get(x.t) > 0).map((x) => Math.abs(x.c / ref.get(x.t) - 1) * 100);
        if (gaps.length && Math.max(...gaps) > DW.candleGapPct) bad.push({ id, text: `${id}: a close ${Math.max(...gaps).toFixed(1)}% away from OKX` });
        else if (gaps.length === b.length) sound.push(id);
        else if (!okxWhy.length) unread.push(`${id} against OKX`);
      }
    }
    if (!unread.length) st.candleHour = hour; // every candle of every coin was read and judged
    checks.candles = { read, sound: sound.length, bad: bad.length };
    judge('candles:unread', unread.length, `Hourly candles could not be read for ${listed(unread)}.`);
    judge('candles:bad', bad.length, `Hourly candles have errors. ${listed(bad.map((x) => x.text), 3)}. Forecasts built on them may be wrong.`, { important: true, coins: bad.map((x) => x.id), checked: sound });
  }

  const [signals, prices] = await Promise.all([
    attempt('site build', () => fetchJson('https://frontiercapitalsignals.com/signals/api/signals')),
    attempt('site prices', () => fetchJson('https://frontiercapitalsignals.com/signals/api/prices'))
  ]);
  judge('site:down', !signals && !prices, 'The site is not answering.', { important: true });
  if (signals || prices) {
    const r = siteProblems({ signals, prices }, marketRef(tables), now), seen = new Set(r.problems.map((p) => p.key));
    problems.push(...r.problems); checks.site = r.stats;
    for (const key of ['site:build', 'site:prices-old']) if (!seen.has(key)) good.set(key, true);
    // A coin that left both the boards and the prices is no longer shown wrong. One that is still on a board is.
    const given = Object.keys(prices?.crypto || {}), board = boardCoins(signals), left = (key) => (board.size ? st.open[key]?.coins || [] : []).filter((c) => !given.includes(c) && !board.has(c) && !ALWAYS_SHOWN.includes(c));
    if (given.length) for (const [key, coins] of Object.entries(r.checked)) if (!seen.has(key)) good.set(key, [...coins, ...left(key)]);
  }

  if (query) {
    const feed = await relaySince;
    judge('site:feed-unread', !feed, 'The monitor could not read the stored price feed timestamps.', { important: true });
    if (feed) {
      const ages = ['spot-quotes', 'spot-bars'].map((n) => (clock() - Date.parse(feed.find((r) => r.name === n)?.observed_at)) / MIN), worst = ages.some((a) => !finite(a)) ? NaN : Math.max(...ages);
      checks.relay = { minutes: finite(worst) ? Math.round(worst * 10) / 10 : null };
      judge('site:feed', !ages.every((a) => recentAge(a, DW.relayMinutes)), `The server's price feed to the site is ${finite(worst) ? `${span(worst)} old` : 'empty'}. Live prices and the Buy watch push depend on it.`, { important: true });
      // A coin missing from the quotes may still show a price from CoinGecko, so the page checks alone would not see it.
      const without = (n) => { const held = String(feed.find((r) => r.name === n)?.coins || '').split(','); return RELAY_COINS.filter((c) => !held.includes(c)); };
      const noQuote = without('spot-quotes'), noBars = without('spot-bars'), lacking = RELAY_COINS.filter((c) => noQuote.includes(c) || noBars.includes(c));
      const parts = [noQuote.length && `no Binance price for ${listed(noQuote)}`, noBars.length && `no candles for ${listed(noBars)}`].filter(Boolean);
      judge('site:feed-coins', lacking.length, `The server's price feed has ${parts.join(' and ')}.${noBars.length ? ` The Buy watch cannot alert on ${parts.length > 1 ? listed(noBars) : noBars.length === 1 ? 'it' : 'them'}.` : ''}`,
        { important: true, coins: lacking, checked: RELAY_COINS.filter((c) => !lacking.includes(c)) });
    }
    const waiting = (await stuck)?.[0]?.n;
    judge('site:pushes-unread', !finite(waiting), 'The monitor could not check the notification queue.');
    if (finite(waiting)) {
      checks.pushes = { stuck: waiting };
      judge('site:pushes', waiting > 0, `${waiting} alert${waiting === 1 ? '' : 's'} from the site did not reach your phone in the last 24 hours.`, { important: true });
    }
    const at = await oiSince, age = (now - at) / MIN;
    judge('recorder:open-interest-unread', at == null, 'The store of open interest could not be read.');
    if (at != null) {
      checks.openInterest = { minutes: finite(age) ? Math.round(age) : null };
      judge('recorder:open-interest', !recentAge(age, DW.openInterestMinutes), `No open interest has been stored for ${age > 0 ? span(age) : 'an unknown time'}. Flush and squeeze alerts read it.`);
    }
  }
  if (query && (st.recordsHour !== hour || open('records'))) {
    const got = await attempt('records', async () => {
      const [reports, [calls], ticks] = await Promise.all([
        query("SELECT source, checked_at, status, detail_json FROM data_health WHERE source IN ('daily-refresh', 'score-audit')"),
        query(`SELECT COUNT(*) AS total, COALESCE(SUM(outcome IS NULL), 0) AS open FROM surge_signal_log
          WHERE cast_at >= ? AND datetime(cast_at, '+' || (horizon_hours + 1) || ' hours') <= datetime(?)`, [new Date(now - 7 * DAY).toISOString(), new Date(now - DW.scoringGraceHours * HOUR).toISOString()]),
        query('SELECT j.value AS symbol, (SELECT MAX(ts) FROM oi_tick WHERE symbol = j.value) AS ts FROM json_each(?) j', [JSON.stringify([...FOLLOWED])])
      ]);
      return { reports, calls, ticks };
    });
    judge('records:unread', !got, 'The records behind the models could not be read.');
    if (got) {
      st.recordsHour = hour;
      const bad = recordProblems(got, now), named = new Set(bad.map((p) => p.key));
      for (const key of ['records:daily-refresh', 'records:daily-refresh-late', 'records:score-audit', 'records:score-audit-late', 'records:scoring']) judge(key, named.has(key), bad.find((p) => p.key === key)?.text);
      const silent = got.ticks.filter((r) => !recentAge((now - Number(r.ts)) / MIN, DW.openInterestMinutes)).map((r) => r.symbol);
      // All of them silent is the store itself, which recorder:open-interest already reports.
      judge('records:open-interest', silent.length && silent.length < got.ticks.length, `No open interest is being stored for ${listed(silent)}. Flush alerts on ${silent.length === 1 ? 'it' : 'them'} are blind.`, { coins: silent, checked: got.ticks.map((r) => r.symbol).filter((c) => !silent.includes(c)) });
      checks.records = { volumeCalls: got.calls.total, unscored: got.calls.open, followedWithoutOpenInterest: silent.length };
    }
  }
  const yesterday = isoDay(now - DAY);
  if (query && now % DAY > HOUR && (open('history') || (st.historyDay !== yesterday && st.historyHour !== hour))) {
    // Ten days back, or as far as the oldest day still known to be bad: a hole must not be "fixed" by leaving the window.
    const oldest = Math.min(...['history:wrong', 'history:missing'].flatMap((k) => st.open[k]?.coins || []).map((id) => Date.parse(id.split(' ')[1])).filter(finite), now);
    const windowDays = Math.min(90, Math.max(DW.historyDays, Math.ceil((now - oldest) / DAY)));
    const days = Array.from({ length: windowDays }, (_, i) => isoDay(now - (i + 1) * DAY)), due = new Date(now).getUTCHours() >= DW.historyDueHour;
    const [stored, truth] = await Promise.all([
      attempt('stored history', () => query(`SELECT symbol, date, close FROM asset_daily_bars WHERE date >= ? AND symbol IN (${COINS.map(() => '?').join(',')})`, [days.at(-1), ...COINS])),
      eachWithin(groupMs, COINS, 4, (coin) => attempt(`${coin} daily`, async () => fullHistory(days, Object.fromEntries(closed((await fetchJson(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1d&limit=${windowDays + 2}`)).map(kline), DAY, now).map((b) => [isoDay(b.t), b.c])))))
    ]);
    const unread = COINS.filter((c) => !truth[c]), whole = !!stored && !unread.length;
    st.historyHour = hour;
    if (whole || due) judge('history:unread', !whole, `The stored daily history could not be checked (${stored ? `no exchange bars for ${listed(unread)}` : 'the database did not answer'}).`);
    if (stored) {
      const r = historyProblems(stored, Object.fromEntries(Object.entries(truth).filter(([, t]) => t)), days, due ? null : yesterday);
      checks.history = { coins: COINS.length - unread.length, missing: r.missing.length, wrong: r.wrong.length, waiting: r.waiting.length };
      if (whole && !r.missing.length && !r.wrong.length && !r.waiting.length) st.historyDay = yesterday;
      judge('history:wrong', r.wrong.length, `Stored daily prices differ from the exchange: ${listed(r.wrong.map((x) => x.text))}. The models learn from these.`, { coins: r.wrong.map((x) => x.id), checked: r.sound });
      judge('history:missing', r.missing.length, `Daily prices are missing from the store: ${listed(r.missing.map((x) => x.text))}. The models learn from these.`, { coins: r.missing.map((x) => x.id), checked: r.sound });
    }
  }

  const told = advance(st.open, problems, good, now, { recent: st.recent });
  const msg = formatPush(told, now);
  let pushed = false;
  if (msg && post) {
    try { await within(20_000, post(msg)); pushed = true; } catch (e) { notes.push(`push: ${e?.message || e}`); }
  }
  // Only a delivered push counts as told. Otherwise the next look tries again.
  if (pushed) for (const p of [...told.news, ...told.again]) {
    Object.assign(st.open[p.key], { pushedAt: st.open[p.key].pushedAt || now, lastPush: now });
    st.recent[p.key] = now;
  }
  if (!pushed) for (const { key, ...o } of told.fixed) st.open[key] = o;
  st.checks = { ...st.checks, ...checks };

  const confirmed = Object.entries(st.open).filter(([, o]) => o.n >= DW.confirm).map(([key, o]) => ({ key, text: o.text, since: new Date(o.since).toISOString(), important: o.important, coins: o.coins || [] }));
  const row = { checkedAt: new Date(now).toISOString(), status: confirmed.length ? 'problems' : 'ok', problems: confirmed, checks: st.checks };
  const tmp = `${statePath}.tmp`; writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, statePath);
  if (query) {
    await attempt('heartbeat', () => query(`INSERT INTO data_health (source, checked_at, status, detail_json) VALUES ('host', ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status, detail_json = excluded.detail_json`,
    [row.checkedAt, row.status, JSON.stringify({ problems: row.problems, checks: row.checks })]));
  }
  appendFileSync(join(dataDir, `looks-${row.checkedAt.slice(0, 7)}.ndjson`), JSON.stringify({ at: row.checkedAt, seen: problems.map((p) => p.key), good: good.size, checks, notes, pushed: pushed ? msg.title : null }) + '\n');
  log(`data-watch ${row.checkedAt}: ${row.status}, seen now ${problems.length ? problems.map((p) => p.key).join(' ') : 'nothing'}, verified ${good.size}${notes.length ? `, notes: ${notes.slice(0, 8).join('; ')}` : ''}`);
  return { row, problems, told, pushed, notes, state: st };
}

// The build's copy of the heartbeat (build-signals.mjs publishes it as payload.dataHealth). That payload is public, so it says
// only when the watch looked and whether all was well; which job or feed is at fault stays in D1 and on the phone.
export async function loadDataHealth(query) {
  const [r] = await query("SELECT checked_at, status FROM data_health WHERE source = 'host'");
  return r ? { checkedAt: r.checked_at, status: r.status } : { status: 'awaiting-first-run' };
}

// ---- CLI ---------------------------------------------------------------------------------------------

// The last health line of today's file, or yesterday's in the first minutes of a day.
export function lastRecorderLine(dir, now) {
  for (const t of [now, now - DAY]) {
    const path = join(dir, `forceorder-health-${isoDay(t)}.ndjson`);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    for (const line of lines.slice(-5).reverse()) { try { return JSON.parse(line); } catch { /* a line still being written */ } }
  }
  return null;
}

async function fetchJsonLive(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'fcs-data-watch/1' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) { if (i === tries - 1) throw e; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
const readUnitSnapshot = () => new Promise((resolve, reject) => execFile('systemctl',
  ['show', ...Object.keys(JOBS).map((j) => `${j}.service`), '-p', 'Id,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp,ActiveState'],
  { timeout: 10_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (e, out) => (e ? reject(e) : resolve(parseUnits(out)))));
// The relay starts at :42. A single sample at :45 repeatedly observes the
// *next* run in progress and can miss every successful exit. Look again for
// that invocation only. Keep the original snapshot of the other jobs, and
// retain the normal failure and hung-job rules if no finish is observed.
export async function observeRelayFinish(read, delay = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const snapshot = await read(), key = 'fcs-quote-relay';
  const first = snapshot?.[key];
  if (!first || !/^(active|activating|deactivating)$/.test(first.ActiveState) ||
      finite(systemdTime(first.ExecMainExitTimestamp))) return snapshot;
  for (const ms of [5000, 12000, 20000]) {
    await delay(ms);
    const latest = (await read())?.[key];
    if (!latest || latest.ExecMainStartTimestamp !== first.ExecMainStartTimestamp) break;
    if (finite(systemdTime(latest.ExecMainExitTimestamp))) return { ...snapshot, [key]: latest };
  }
  return snapshot;
}
const readUnitsLive = () => observeRelayFinish(readUnitSnapshot);
const poster = (topic) => async ({ title, message, priority }) => {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: 'POST', body: message, signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title, Tags: 'stethoscope', ...(priority ? { Priority: priority } : {}) } });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { d1 } = await import('./d1-client.mjs');
  const env = process.env, muted = env.DATA_WATCH_PUSH === 'off';
  const hasD1 = env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN && env.FCS_D1_DATABASE_ID;
  // Short retries: an overloaded database must not hold up a look.
  const query = hasD1 ? (sql, params) => d1(env, sql, params, { retryDelaysMs: [2000, 5000], overloadDelaysMs: [5000, 15000] }) : null;
  // No topic and not muted is a fault: the push fails, is logged, and is tried again on every look.
  const post = muted ? null : env.NTFY_TOPIC ? poster(env.NTFY_TOPIC) : async () => { throw new Error('NTFY_TOPIC is not set'); };
  const recorderDir = env.LIQ_DATA_DIR || '/var/lib/fcs-liquidations';
  runDataWatch({ fetchJson: fetchJsonLive, readUnits: readUnitsLive, query, post, dataDir: env.DATA_WATCH_DIR || '/var/lib/fcs-data-watch', recorderLast: (now) => lastRecorderLine(recorderDir, now) })
    .then(() => process.exit(0), (e) => { console.error(`data-watch failed: ${e?.stack || e}`); process.exit(1); });
}
