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
//   recorder   the liquidation recorder is still writing
//
// It only reads. No orders, no model or alert is switched off by it. Its own heartbeat goes to D1 (data_health); the hourly
// build publishes that row and the site's health check pages if it stops, so either side going quiet is noticed by the other.
// DATA_WATCH_PUSH=off silences the phone.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const finite = Number.isFinite;

export const COINS = Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'NEAR', 'BNB', 'TRX', 'ZEC', 'DOGE', 'LINK', 'HYPE']);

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
  historyPct: 1,
  historyDays: 10,
  historyDueHour: 12,     // yesterday's bars must be stored by 12:00 UTC
  recorderMinutes: 15
});

// Longest normal silence in minutes, what the job does in plain words, whether money depends on it, whether it is nearly
// always running.
// Every fcs-*.timer must be here or in UNWATCHED (test-data-watch.mjs).
export const JOBS = Object.freeze({
  'fcs-trading-protection': [10, 'trade protection', true],
  'fcs-trading-bot': [25, 'the trading bot', true],
  'fcs-flush-exec': [25, 'the flush trader', true],
  'fcs-account-journal': [60, 'the trade journal'],
  'fcs-oi-sampler': [45, 'the open-interest recorder', false, true], // runs back to back, so it is judged by its latest start
  'fcs-burst-watch': [25, 'sudden-burst alerts'],
  'fcs-event-watch': [15, 'exchange-news alerts'],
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

// seen: { job: { ok: last good finish, since: first time this watch looked } }, updated in place. Only the latest run is
// visible, so a good finish is remembered: a job that fails now and then is fine, one with no good run for too long is not.
export function jobProblems(units, seen, now, jobs = JOBS) {
  const out = [];
  for (const [job, [quiet, name, money, always]] of Object.entries(jobs)) {
    const u = units[job], s = (seen[job] ||= { since: now });
    const end = systemdTime(u?.ExecMainExitTimestamp);
    if (u && u.Result === 'success' && Number(u.ExecMainStatus) === 0 && finite(end)) s.ok = Math.max(s.ok || 0, end);
    const start = systemdTime(u?.ExecMainStartTimestamp);
    if (always && /^activ/.test(u?.ActiveState) && finite(start)) s.ok = Math.max(s.ok || 0, start);
    const silent = (now - (s.ok || s.since)) / MIN;
    if (silent > quiet) {
      out.push({ key: `jobs:${job}`, important: !!money,
        text: `${name[0].toUpperCase()}${name.slice(1)} has not finished a run for ${s.ok ? '' : 'at least '}${span(silent)} (${job}).` });
    }
  }
  return out;
}

// bars: [{ t: open time, o, h, l, c }], closed ones only. Returns what is wrong, or [].
export function checkBars(bars, { stepMs, now, minBars, graceMs = 5 * MIN }) {
  const bad = [];
  if (!Array.isArray(bars) || bars.length < minBars) return [`only ${bars?.length || 0} of ${minBars} candles`];
  if (now - (bars.at(-1).t + stepMs) > stepMs + graceMs) bad.push(`the last closed candle is ${span((now - bars.at(-1).t - stepMs) / MIN)} old`);
  const gap = bars.findIndex((b, i) => i && b.t !== bars[i - 1].t + stepMs);
  if (gap > 0) bad.push(`candles missing or out of order at ${new Date(bars[gap].t).toISOString().slice(5, 16).replace('T', ' ')}`);
  if (bars.some((b) => !(b.l > 0) || ![b.o, b.h, b.c].every(finite) || b.h < Math.max(b.o, b.c) || b.l > Math.min(b.o, b.c))) bad.push('impossible prices in a candle');
  return bad;
}

// tables: { source: { COIN: price } }. A source is judged only where at least three quote the coin; two cannot say who is wrong.
export function compareSources(tables, coins = COINS, maxPct = DW.exchangeGapPct) {
  const off = {}, ref = {};
  let worst = 0, compared = 0;
  for (const coin of coins) {
    const quotes = Object.entries(tables).map(([s, t]) => [s, t?.[coin]]).filter(([, p]) => p > 0);
    if (quotes.length) ref[coin] = median(quotes.map((q) => q[1]));
    if (quotes.length < 3) continue;
    compared++;
    for (const [s, p] of quotes) {
      const gap = (p / median(quotes.filter((q) => q[0] !== s).map((q) => q[1])) - 1) * 100;
      worst = Math.max(worst, Math.abs(gap));
      if (Math.abs(gap) > maxPct) (off[s] ||= []).push(`${coin} ${pct(gap)}`);
    }
  }
  return { off, ref, worst, compared };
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

export function siteProblems({ signals, prices }, ref, now) {
  const out = [], stats = {};
  const built = (now - Date.parse(signals?.generated_at)) / HOUR;
  stats.buildHours = finite(built) ? Math.round(built * 10) / 10 : null;
  if (!(built < DW.siteBuildHours)) out.push({ key: 'site:build', important: true, text: `The site's hourly update is ${finite(built) ? `${built.toFixed(1)} hours old` : 'missing'}. Its scores and levels are out of date.` });
  const age = (now - Date.parse(prices?.generated_at)) / MIN;
  stats.priceMinutes = finite(age) ? Math.round(age) : null;
  if (!(age < DW.sitePriceMinutes)) out.push({ key: 'site:prices-old', text: `The site's live prices are ${finite(age) ? `${span(age)} old` : 'missing'}.` });
  const rows = Object.entries(prices?.crypto || {}), zero = rows.filter(([, r]) => !(r?.price > 0)).map(([s]) => s);
  const gaps = rows.filter(([s, r]) => r?.price > 0 && ref[s] > 0).map(([s, r]) => [s, (r.price / ref[s] - 1) * 100])
    .filter(([s, g]) => COINS.includes(s) || Math.abs(g) < DW.otherCoinPct).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const wrong = gaps.filter(([, g]) => Math.abs(g) > DW.sitePricePct);
  Object.assign(stats, { compared: gaps.length, wrong: wrong.length, worst: gaps[0] ? `${gaps[0][0]} ${pct(gaps[0][1])}` : null, copied: prices?.feed?.copied?.length ?? null });
  if (zero.length) out.push({ key: 'site:zero', text: `The site shows no price for ${listed(zero)}.` });
  if (wrong.some(([s]) => COINS.includes(s)) || (wrong.length >= 3 && wrong.length > gaps.length * DW.siteShare)) {
    out.push({ key: 'site:wrong', text: `${wrong.length} of ${gaps.length} site prices are more than ${DW.sitePricePct}% off the exchanges: ${listed(wrong.map(([s, g]) => `${s} ${pct(g)}`))}.` });
  }
  return { problems: out, stats };
}

// stored: D1 rows { symbol, date, close }; truth: { COIN: { date: close } }. Days the exchange lists and D1 lacks, or disagree on.
export function historyProblems(stored, truth, days) {
  const by = {};
  for (const r of stored) (by[r.symbol] ||= {})[r.date] = r.close;
  const missing = [], wrong = [];
  for (const [coin, closes] of Object.entries(truth)) for (const d of days) {
    if (!(closes[d] > 0)) continue;
    const have = by[coin]?.[d];
    if (!(have > 0)) missing.push(`${coin} ${d.slice(5)}`);
    else if (Math.abs(have / closes[d] - 1) * 100 > DW.historyPct) wrong.push(`${coin} ${d.slice(5)} ${pct((have / closes[d] - 1) * 100)}`);
  }
  return { missing, wrong };
}

// open: { key: { text, important, n, since, pushedAt, lastPush, clear } }, updated in place. Only groups that ran this time can
// confirm or clear a problem. recent: { key: last push }, kept after a problem clears. Returns what is worth telling a person.
export function advance(open, problems, ran, now, { confirm = DW.confirm, remindHours = DW.remindHours, recent = {} } = {}) {
  const news = [], again = [], fixed = [], live = new Set(problems.map((p) => p.key));
  for (const p of problems) {
    const o = (open[p.key] ||= { n: 0, since: now });
    Object.assign(o, { text: p.text, important: !!p.important, n: o.n + 1, clear: 0 });
    if (o.n < confirm) continue;
    const wait = (o.important ? DW.againHoursImportant : DW.againHours) * HOUR;
    if (!o.pushedAt) { if (!(now - recent[p.key] < wait)) news.push({ key: p.key, ...o }); }
    else if (now - o.lastPush >= remindHours * HOUR) again.push({ key: p.key, ...o });
  }
  for (const [key, o] of Object.entries(open)) {
    if (live.has(key) || !ran.has(key.split(':')[0])) continue;
    o.clear = (o.clear || 0) + 1;
    if (!o.pushedAt) { if (o.clear >= 1) delete open[key]; } else if (o.clear >= confirm) { fixed.push({ key, ...o }); delete open[key]; }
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

// ---- one look ---------------------------------------------------------------------------------------

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const table = (rows, sym, price) => Object.fromEntries((Array.isArray(rows) ? rows : []).map((r) => [sym(r), Number(price(r))]).filter(([s, p]) => s && p > 0));
const usdt = (s) => (/^[A-Z0-9]+USDT$/.test(s || '') ? s.slice(0, -4) : null);
const kline = (k) => ({ t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]) });
const closed = (bars, stepMs, now) => bars.filter((b) => b.t + stepMs <= now);

export async function runDataWatch({ fetchJson, readUnits, query, post, dataDir, recorderFile, now = Date.now(), clock = Date.now, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const statePath = join(dataDir, 'state.json');
  const st = { jobs: {}, open: {}, recent: {}, ...readJson(statePath, {}) };
  const problems = [], ran = new Set(), checks = {}, notes = [];
  const add = (...p) => problems.push(...p);
  const attempt = async (label, fn) => { try { return await fn(); } catch (e) { notes.push(`${label}: ${String(e?.message || e).slice(0, 90)}`); return null; } };

  const units = await attempt('systemd', readUnits);
  if (units) {
    ran.add('jobs');
    const p = jobProblems(units, st.jobs, now);
    add(...p); checks.jobs = { watched: Object.keys(JOBS).length, late: p.length };
  }
  if (recorderFile) {
    ran.add('recorder');
    const path = recorderFile(now), at = existsSync(path) ? statSync(path).mtimeMs : 0, age = (now - at) / MIN;
    checks.recorder = { minutes: at ? Math.round(age) : null };
    // A new file starts each UTC day; give it a few minutes.
    if (age > DW.recorderMinutes && now % DAY > DW.recorderMinutes * MIN) add({ key: 'recorder:liquidations', text: `The liquidation recorder has written nothing for ${at ? span(age) : 'the whole day'}.` });
  }

  const clockCheck = async () => {
    const a = clock(), t = (await fetchJson('https://fapi.binance.com/fapi/v1/time')).serverTime, b = clock();
    return t - (a + b) / 2;
  };
  const [perp, spot, okx, bybit, skew] = await Promise.all([
    attempt('Binance futures', async () => table(await fetchJson('https://fapi.binance.com/fapi/v2/ticker/price'), (r) => usdt(r.symbol), (r) => r.price)),
    attempt('Binance spot', async () => table(await fetchJson('https://data-api.binance.vision/api/v3/ticker/price'), (r) => usdt(r.symbol), (r) => r.price)),
    attempt('OKX', async () => table((await fetchJson('https://www.okx.com/api/v5/market/tickers?instType=SWAP')).data, (r) => (/-USDT-SWAP$/.test(r.instId) ? r.instId.slice(0, -10) : null), (r) => r.last)),
    attempt('Bybit', async () => table((await fetchJson('https://api.bybit.com/v5/market/tickers?category=linear')).result?.list, (r) => usdt(r.symbol), (r) => r.lastPrice)),
    attempt('clock', clockCheck)
  ]);
  ran.add('exchanges');
  const names = { perp: 'Binance futures', spot: 'Binance spot', okx: 'OKX', bybit: 'Bybit' };
  const tables = { perp, spot, okx, bybit };
  for (const s of ['perp', 'spot']) {
    const lacking = tables[s] ? COINS.filter((c) => !(tables[s][c] > 0)) : COINS;
    if (lacking.length) add({ key: `exchanges:${s}-down`, important: true, text: `${names[s]} prices are not arriving${tables[s] ? ` for ${listed(lacking)}` : ''}. Alerts that read them are blind.` });
  }
  const agree = compareSources(tables);
  checks.exchanges = { compared: agree.compared, worstPct: Math.round(agree.worst * 100) / 100, referees: ['okx', 'bybit'].filter((s) => tables[s]).length, clockMs: skew == null ? null : Math.round(skew) };
  for (const [s, coins] of Object.entries(agree.off)) {
    if (s === 'okx' || s === 'bybit') notes.push(`${names[s]} off: ${listed(coins)}`);
    else add({ key: `exchanges:${s}-off`, important: true, text: `${names[s]} disagrees with the other exchanges: ${listed(coins)}. Alerts may be using a wrong price.` });
  }
  if (skew != null && Math.abs(skew) > DW.clockMs) add({ key: 'exchanges:clock', important: true, text: `The server clock is ${(Math.abs(skew) / 1000).toFixed(1)} seconds ${skew > 0 ? 'behind' : 'ahead of'} Binance. Candles may be read too early or too late.` });

  const hour = Math.floor(now / HOUR);
  const open = (group) => Object.keys(st.open).some((k) => k.startsWith(`${group}:`));
  if (now % HOUR > 2 * MIN && (st.candleHour !== hour || open('candles'))) {
    const bad = [];
    let read = 0;
    for (const coin of COINS) {
      const bars = async (label, url, map) => attempt(`${coin} ${label}`, async () => closed(map(await fetchJson(url)), HOUR, now).slice(-24));
      const [p, s, o] = await Promise.all([
        bars('futures candles', `https://fapi.binance.com/fapi/v1/klines?symbol=${coin}USDT&interval=1h&limit=26`, (k) => k.map(kline)),
        bars('spot candles', `https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1h&limit=26`, (k) => k.map(kline)),
        bars('OKX candles', `https://www.okx.com/api/v5/market/candles?instId=${coin}-USDT-SWAP&bar=1H&limit=26`, (k) => (k.data || []).map(kline).reverse())
      ]);
      for (const [label, b] of [['futures', p], ['spot', s]]) {
        if (!b) continue; // a failed request is the exchange check's business
        read++;
        const why = checkBars(b, { stepMs: HOUR, now, minBars: 24 });
        if (why.length) { bad.push(`${coin} ${label}: ${why.join(', ')}`); continue; }
        const ref = new Map((o || []).map((x) => [x.t, x.c]));
        const gaps = b.filter((x) => ref.get(x.t) > 0).map((x) => Math.abs(x.c / ref.get(x.t) - 1) * 100);
        if (gaps.length && Math.max(...gaps) > DW.candleGapPct) bad.push(`${coin} ${label}: a close ${Math.max(...gaps).toFixed(1)}% away from OKX`);
      }
    }
    if (read) {
      ran.add('candles'); st.candleHour = hour;
      checks.candles = { read, bad: bad.length };
      if (bad.length) add({ key: 'candles:bad', important: true, text: `Hourly candles have errors. ${listed(bad, 3)}. Forecasts built on them may be wrong.` });
    }
  }

  const [signals, prices] = await Promise.all([
    attempt('site build', () => fetchJson('https://frontiercapitalsignals.com/signals/api/signals')),
    attempt('site prices', () => fetchJson('https://frontiercapitalsignals.com/signals/api/prices'))
  ]);
  ran.add('site');
  if (!signals && !prices) add({ key: 'site:down', important: true, text: 'The site is not answering.' });
  else {
    const r = siteProblems({ signals, prices }, marketRef(tables), now);
    add(...r.problems); checks.site = r.stats;
  }

  const yesterday = isoDay(now - DAY);
  if (query && now % DAY > HOUR && st.historyDay !== yesterday && (st.historyHour !== hour || open('history'))) {
    const days = Array.from({ length: DW.historyDays }, (_, i) => isoDay(now - (i + 1) * DAY));
    const stored = await attempt('stored history', () => query(`SELECT symbol, date, close FROM asset_daily_bars WHERE date >= ? AND symbol IN (${COINS.map(() => '?').join(',')})`, [days.at(-1), ...COINS]));
    if (stored) {
      const truth = {};
      for (const coin of COINS) {
        const k = await attempt(`${coin} daily`, () => fetchJson(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}USDT&interval=1d&limit=${DW.historyDays + 2}`));
        if (k) truth[coin] = Object.fromEntries(closed(k.map(kline), DAY, now).map((b) => [isoDay(b.t), b.c]));
      }
      const r = historyProblems(stored, truth, days), due = new Date(now).getUTCHours() >= DW.historyDueHour;
      st.historyHour = hour;
      checks.history = { coins: Object.keys(truth).length, missing: r.missing.length, wrong: r.wrong.length };
      if (!r.missing.length && !r.wrong.length && Object.keys(truth).length === COINS.length) st.historyDay = yesterday;
      ran.add('history');
      if (r.wrong.length) add({ key: 'history:wrong', text: `Stored daily prices differ from the exchange: ${listed(r.wrong)}. The models learn from these.` });
      if (r.missing.length && due) add({ key: 'history:missing', text: `Daily prices are missing from the store: ${listed(r.missing)}. The models learn from these.` });
    }
  }

  const told = advance(st.open, problems, ran, now, { recent: st.recent });
  const msg = formatPush(told, now);
  let pushed = false;
  if (msg && post) {
    try { await post(msg); pushed = true; } catch (e) { notes.push(`push: ${e?.message || e}`); }
  }
  // Unsent news stays unsent in the state, so the next look tries again.
  if (pushed || !post) for (const p of [...told.news, ...told.again]) if (st.open[p.key]) {
    Object.assign(st.open[p.key], { pushedAt: st.open[p.key].pushedAt || now, lastPush: now });
    st.recent[p.key] = now;
  }
  if (msg && post && !pushed) for (const { key, ...o } of told.fixed) st.open[key] = o;
  st.checks = { ...st.checks, ...checks };

  const confirmed = Object.entries(st.open).filter(([, o]) => o.n >= DW.confirm).map(([key, o]) => ({ key, text: o.text, since: new Date(o.since).toISOString(), important: o.important }));
  const row = { checkedAt: new Date(now).toISOString(), status: confirmed.length ? 'problems' : 'ok', problems: confirmed, checks: st.checks, notes: notes.slice(0, 12) };
  const tmp = `${statePath}.tmp`; writeFileSync(tmp, JSON.stringify(st)); renameSync(tmp, statePath);
  if (query) {
    await attempt('heartbeat', () => query(`INSERT INTO data_health (source, checked_at, status, detail_json) VALUES ('host', ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status, detail_json = excluded.detail_json`,
    [row.checkedAt, row.status, JSON.stringify({ problems: row.problems, checks: row.checks })]));
  }
  appendFileSync(join(dataDir, `looks-${row.checkedAt.slice(0, 7)}.ndjson`), JSON.stringify({ at: row.checkedAt, ran: [...ran], seen: problems.map((p) => p.key), checks, notes, pushed: pushed ? msg.title : null }) + '\n');
  log(`data-watch ${row.checkedAt}: ${row.status}, seen now ${problems.length ? problems.map((p) => p.key).join(' ') : 'nothing'}, ran ${[...ran].join(' ')}${notes.length ? `, notes: ${notes.join('; ')}` : ''}`);
  return { row, problems, told, pushed, notes, state: st };
}

// The build's copy of the heartbeat (build-signals.mjs publishes it as payload.dataHealth). That payload is public, so it says
// only when the watch looked and whether all was well; which job or feed is at fault stays in D1 and on the phone.
export async function loadDataHealth(query) {
  const [r] = await query("SELECT checked_at, status FROM data_health WHERE source = 'host'");
  return r ? { checkedAt: r.checked_at, status: r.status } : { status: 'awaiting-first-run' };
}

// ---- CLI ---------------------------------------------------------------------------------------------

async function fetchJsonLive(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { 'User-Agent': 'fcs-data-watch/1' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) { if (i === tries - 1) throw e; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
const readUnitsLive = () => new Promise((resolve, reject) => execFile('systemctl',
  ['show', ...Object.keys(JOBS).map((j) => `${j}.service`), '-p', 'Id,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp,ActiveState'],
  { timeout: 10_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (e, out) => (e ? reject(e) : resolve(parseUnits(out)))));
const poster = (topic) => async ({ title, message, priority }) => {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: 'POST', body: message, signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title, Tags: 'stethoscope', ...(priority ? { Priority: priority } : {}) } });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { d1 } = await import('./d1-client.mjs');
  const env = process.env, topic = env.DATA_WATCH_PUSH !== 'off' && env.NTFY_TOPIC;
  const hasD1 = env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN && env.FCS_D1_DATABASE_ID;
  runDataWatch({ fetchJson: fetchJsonLive, readUnits: readUnitsLive, query: hasD1 ? (sql, params) => d1(env, sql, params) : null, post: topic ? poster(topic) : null,
    dataDir: env.DATA_WATCH_DIR || '/var/lib/fcs-data-watch', recorderFile: (now) => join(env.LIQUIDATION_DIR || '/var/lib/fcs-liquidations', `forceorder-health-${isoDay(now)}.ndjson`) })
    .catch((e) => { console.error(`data-watch failed: ${e?.stack || e}`); process.exitCode = 1; });
}
