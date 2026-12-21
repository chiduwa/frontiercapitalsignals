// Stand-out watch, wide: hourly on the Oracle host, public Binance USD-M data, local files, ntfy.
//
// Kwame, 2026-12-06: "look for signs of coins likely to shoot up like strk and hbar and the rest and notify me before
// or as the model realizes their trend will continue". Owner decision L37 (a) in the forecasting lab's DECISIONS.md.
//
// FCS's decoupling rule (decoupling-watch.mjs, unchanged and reused) on every crypto USDT perpetual whose 30-day mean
// daily volume is at least $5M, plus FCS's 40 named coins: a coin that moved 2 or more of its usual 8-hour swings away
// from the market over 8 hours, on 3x its own usual volume and 2x the typical coin's. The live scan already pushes
// the 40 named coins' pull-aheads; this stream adds every other coin.
//   - Phone: pull-aheads only, at 5 or more of the coin's usual 8-hour swings, at most 3 a UTC day, strongest first
//     within an hour (the cap replay in DECISIONS L37 kept 74% of the big next-day moves).
//   - Fall-behinds are logged and scored, not pushed: E043 tested pull-aheads only, and on the 40 named coins about
//     69% of the big moves after a fall-behind were rebounds (decoupling-watch DW_EVIDENCE), so a push would read as
//     "it will keep falling" when the record says otherwise. The daily down-trend push is swing-turns.mjs (L33).
//   - Every flag is logged (flags-YYYY-MM.ndjson) and scored 24 hours on (scored-YYYY-MM.ndjson); pushes quote the
//     record. The market here is the equal-weight return of the whole wide universe, not E043's median or FCS's 40,
//     so this is a new definition and its record starts on 2026-12-06 (DECISIONS L37 revision).
// What a push can say (E043 post hoc P1, every Binance USDT perp 2023-26 from $5M a day, by strength):
//   z 5 to 8: 22.9% made a big move against the market within a day (5%+, more for jumpy coins), either way; 41.5%
//   outpaced the market over the following day; median -1.35%. z 8+: 40.5%, 33.2%, -3.24%. Much of the warning is the volume burst:
//   against coins with a similar burst and a smaller move, all flags were big about 14% vs 8-11% of the time (Codex).
//   No version of buying flagged coins made money after fees (E043 D4). It is NOT a "the trend will continue" call.
// No D1 reads or writes, no orders.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decouplingChain, scoreDecoupling, DECOUPLING_UNIVERSE, hourStart } from './decoupling-watch.mjs';
import { runMoveStep, MW } from './move-watch.mjs';
import { runConsolidationStep } from './consolidation-watch.mjs';
import { phone } from '../push-policy.js';

const HOUR = 3_600_000, DAY = 86_400_000;
const FAPI = 'https://fapi.binance.com';
export const SW = Object.freeze({
  id: 'standout-watch-v1',
  minDailyVolume: 5e6,     // 30-day mean daily quote volume, USD
  minVolumeDays: 20,
  pushZ: 5,                // 8-hour excess move in the coin's own 8-hour swings
  pushPerDay: 3,
  cacheHours: 2000,        // as FCS's live scan: beta needs the 30 days before each midnight and the excess sd 30 days
                           // of those (about 61 days), plus the 48-hour chain and the hours a flag waits to be scored
  fillGapMs: 1800,         // per worker after a first fill (two 1000-bar pages, weight 10): about 900 weight a minute
  catchUpHours: 3,
  scoreAfterHours: 24,
  scoreGiveUpHours: 96
});
// E043 post hoc P1 by strength (all bands from $5M); the top 40 behaved differently (strongest flags did not fade).
export const SW_EVIDENCE = Object.freeze({
  z5: Object.freeze({ big: 0.229, beat: 0.415, median: -1.35 }),
  z8: Object.freeze({ big: 0.405, beat: 0.332, median: -3.24 }),
  matched: Object.freeze({ flags: '14%', peers: '8-11%' })   // volume-matched peers (Codex's E043 review, two quarters)
});
const NOT_COINS = new Set(['USDC', 'USDE', 'FDUSD', 'TUSD', 'USDP', 'DAI', 'BUSD', 'USD1', 'XAUT', 'PAXG', 'EURC', 'BFUSD', 'RLUSD', 'USDS', 'PYUSD']);

// ---- pure parts ------------------------------------------------------------------------------------

// Crypto USDT perpetuals from exchangeInfo: stock, index and commodity contracts and stablecoins out.
export function cryptoPerps(info) {
  return (info?.symbols || []).filter((s) => s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING'
    && s.underlyingType === 'COIN' && !NOT_COINS.has(s.baseAsset) && s.symbol === `${s.baseAsset}USDT`).map((s) => s.baseAsset);
}

// The named coins under Binance perp names (PEPE trades as 1000PEPE).
export function namedPerps(perps) {
  const set = new Set(perps);
  return DECOUPLING_UNIVERSE.map((n) => (set.has(n) ? n : set.has(`1000${n}`) ? `1000${n}` : null)).filter(Boolean);
}

export function pickUniverse(perps, dailyVolume, minVolume = SW.minDailyVolume) {
  const named = new Set(namedPerps(perps));
  return perps.filter((s) => named.has(s) || dailyVolume[s] >= minVolume).sort();
}

// 30-day mean daily quote volume from closed daily candles; 0 if under minVolumeDays of history.
export function meanDailyVolume(klines, now, P = SW) {
  const closed = (Array.isArray(klines) ? klines : []).filter((x) => Number(x[6]) < now).slice(-30);
  return closed.length >= P.minVolumeDays ? closed.reduce((a, x) => a + Number(x[7]), 0) / closed.length : 0;
}

// Phone selection for one run: pull-aheads outside the named 40 (the live scan pushes those), strong enough,
// strongest first, within what is left of the day's cap.
export function selectPushes(flags, { named, sentToday = 0, z = SW.pushZ, cap = SW.pushPerDay }) {
  const room = Math.max(0, cap - sentToday);
  return flags.filter((f) => f.side > 0 && f.excessZ >= z && !named.has(f.symbol))
    .sort((a, b) => b.excessZ - a.excessZ).slice(0, room);
}

const signed = (x, d = 1) => `${x >= 0 ? '+' : ''}${x.toFixed(d)}%`;
const share = (x) => {
  const [v, w] = [[0.2, '1 in 5'], [0.25, '1 in 4'], [1 / 3, '1 in 3'], [0.4, '4 in 10'], [0.5, '1 in 2']]
    .reduce((best, c) => (Math.abs(x - c[0]) < Math.abs(x - best[0]) ? c : best));
  return Math.abs(x - v) <= 0.03 ? w : `${Math.round(x * 100)}%`;
};

export function standoutAlert(f, record = null) {
  const strong = f.excessZ >= 8, ev = strong ? SW_EVIDENCE.z8 : SW_EVIDENCE.z5;
  const closeUtc = new Date(Date.parse(f.at) + HOUR).toISOString().slice(11, 16);
  const title = `${f.symbol} pulling away from the market: ${signed(f.excessPct)} in 8h`;
  const lines = [
    `${f.symbol} is ${signed(f.excessPct)} against the market in the 8 hours to ${closeUtc} UTC, ${f.excessZ.toFixed(1)} times its usual 8-hour swing, `
      + `on ${f.volumeRatio.toFixed(1)}x its usual volume (${f.relVolume.toFixed(1)}x the typical coin's). The market moved ${signed(f.marketPct)}.`,
    '',
    `History (every Binance coin trading $5M+ a day, 2023-26, flags ${strong ? '8 or more' : '5 to 8'} swings strong): about ${share(ev.big)} made another big move `
      + `relative to the market at the 24-hour close (at least 5%, higher for volatile coins, either direction). About ${share(ev.beat)} outpaced the market over the following day; the typical one gave back ${Math.abs(ev.median).toFixed(1)}%. `
      + `Much of the warning is the volume itself: across all flags, ${SW_EVIDENCE.matched.flags} moved big, against ${SW_EVIDENCE.matched.peers} for coins with a similar volume burst but a smaller move.`
  ];
  const r = record?.ahead;
  lines.push(r?.n
    ? `All scored pull-aheads (since 12-06): ${r.big} of ${r.n} had a big move at the 24-hour close (all coins, same hours: ${Math.round((r.baseSum / r.n) * 100)}%); ${r.kept} of ${r.n} outpaced the market over those 24 hours.`
    : 'This watch so far (since 12-06): no flags scored yet.');
  if (record?.pushed?.n) lines.push(`Alerts sent and scored since delivery tracking began: ${record.pushed.big} of ${record.pushed.n} had a big move at the 24-hour close.`);
  lines.push('');
  lines.push('Size, not direction: a reason to watch it or cut leverage, not to enter. No version of buying these made money after fees.');
  return { title: title.replace(/[^\x20-\x7E]/g, ''), message: lines.join('\n') };
}

// ---- the job ---------------------------------------------------------------------------------------

const monthFile = (dir, kind, ms) => join(dir, `${kind}-${new Date(ms).toISOString().slice(0, 7)}.ndjson`);
function loadJson(p, dflt) { if (!existsSync(p)) return dflt; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return dflt; } }
function saveJson(p, v) { const tmp = `${p}.tmp`; writeFileSync(tmp, JSON.stringify(v)); renameSync(tmp, p); }
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : null);
async function pool(items, n, fn, gapMs = 0) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; const wait = await fn(items[k]); await sleep(typeof wait === 'number' ? wait : gapMs); }
  }));
}
const newRecord = () => ({ n: 0, big: 0, kept: 0, baseSum: 0 });

export async function runWatch({ fetchJson, post, postMove = post, postCreep = post, dataDir, now = Date.now(), log = console.log, gapMs = 60, fillGapMs = SW.fillGapMs, P = SW, MP = MW, moveWatch = true, consolidationWatch = false }) {
  mkdirSync(join(dataDir, 'bars'), { recursive: true });
  const statePath = join(dataDir, 'state.json');
  const st = loadJson(statePath, {});
  st.lastCast = st.lastCast || {}; st.logged = st.logged || {}; st.open = st.open || [];
  st.record = st.record || { ahead: newRecord(), behind: newRecord() };

  st.record.pushed ??= newRecord();

  // Universe, refreshed once a UTC day: crypto perps by 30-day mean daily volume, plus the named coins.
  const today = Math.floor(now / DAY) * DAY;
  // (A universe without the volume map predates the early-move watch: refresh it so the move watch has its coins.)
  if (!st.universe || st.universe.asof !== today || (moveWatch && !st.universe.volume)) {
    const perps = cryptoPerps(await fetchJson(`${FAPI}/fapi/v1/exchangeInfo`));
    if (!perps.length) throw new Error('exchangeInfo returned no crypto USDT perpetuals');
    const previousMembers = new Set(st.universe?.symbols);
    st.universe = { asof: today, symbols: perps.filter(s => previousMembers.has(s)), named: namedPerps(perps),
      perps: perps.length, pendingVolume: perps, volume: { ...(st.universe?.volume || {}) }, perpList: perps };
  }
  const u = st.universe;
  if (u.pendingVolume?.length) {
    const eligible = new Set([...u.symbols, ...u.named]);
    const namedSet = new Set(u.named);
    const failed = [];
    await pool(u.pendingVolume, 3, async (s) => {
      try {
        const daily = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${s}USDT&interval=1d&limit=31`);
        if (!Array.isArray(daily)) throw new Error('daily candles unavailable');
        const v = meanDailyVolume(daily, now, P);
        u.volume ??= {}; u.volume[s] = v;
        if (namedSet.has(s) || v >= P.minDailyVolume) eligible.add(s);
        else eligible.delete(s);
      } catch { failed.push(s); }
    }, gapMs);
    u.symbols = [...eligible].sort();
    u.pendingVolume = failed;
    log(`standout-watch universe: ${u.symbols.length} of ${u.perps} crypto perps, ${failed.length} volume reads pending`);
  }
  const universe = st.universe.symbols, named = new Set(st.universe.named);
  // The early-move watch's coins: every crypto perp from $1M a day (failed volume reads keep yesterday's figure).
  const perpSet = new Set(st.universe.perpList || []);
  const moveUniverse = moveWatch ? Object.entries(st.universe.volume || {})
    .filter(([s, v]) => v >= MP.minDailyVolume && (!perpSet.size || perpSet.has(s))).map(([s]) => s).sort() : [];

  // Hourly candles, cached per coin: after the first fill only the new hours are fetched.
  const bars = {}, oldest = now - P.cacheHours * HOUR;
  const fetchSymbols = new Set(universe), inUniverse = new Set(universe);
  for (const flag of st.open) for (const symbol of flag.universe || []) { fetchSymbols.add(symbol); inUniverse.add(symbol); }
  for (const s of moveUniverse) fetchSymbols.add(s);
  for (const o of st.move?.open || []) {
    fetchSymbols.add(o.symbol);
    for (const peer of o.peers || []) fetchSymbols.add(peer);
  }
  await pool([...fetchSymbols], 3, async (s) => {
    const p = join(dataDir, 'bars', `${s}.json`);
    let cached = loadJson(p, []).filter((b) => b[0] >= oldest);
    const lastOpen = cached.length ? cached[cached.length - 1][0] : null;
    const missing = lastOpen == null ? P.cacheHours : Math.ceil((now - lastOpen) / HOUR) + 1;
    // First sight of the coin, a long outage, or a cache from before 2026-12-06 without open/high/low (refilled once):
    // page back over the whole window.
    const fill = missing > 100 || (moveWatch && cached.some((b) => b.length < 6));
    try {
      const rows = [];
      let endTime = null;
      // Coins only the early-move watch needs keep about 1,000 hours (it reads 48 back and 48 forward).
      const pages = fill ? (inUniverse.has(s) ? 3 : 1) : 1;
      for (let page = 0; page < pages; page++) {
        const limit = fill ? 1000 : Math.max(2, missing);
        const k = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${s}USDT&interval=1h&limit=${limit}${endTime != null ? `&endTime=${endTime}` : ''}`);
        if (!Array.isArray(k) || !k.length) break;
        rows.unshift(...k);
        if (!fill || page + 1 >= pages || k.length < limit || rows.length >= P.cacheHours || Number(k[0][0]) <= oldest) break;
        endTime = Number(k[0][0]) - 1;
      }
      const m = new Map(cached.map((b) => [b[0], b]));
      // [open time, close, quote volume, open, high, low]; rows cached before 2026-12-06 have only the first three.
      for (const x of rows) if (Number(x[6]) < now) m.set(Number(x[0]), [Number(x[0]), Number(x[4]), Number(x[7]), Number(x[1]), Number(x[2]), Number(x[3])]);
      cached = [...m.values()].filter((b) => b[0] >= oldest).sort((a, b) => a[0] - b[0]);
      saveJson(p, cached);
    } catch (e) { log(`standout-watch ${s}: ${e.message || e}`); }
    bars[s] = cached.map(([openTime, close, quoteVolume, open, high, low]) => ({ openTime, close, quoteVolume, open, high, low }));
    return fill ? fillGapMs : gapMs;
  }, gapMs);

  // The rule, chained over the last 48 hours with its 24-hour cooldown per coin.
  const chain = decouplingChain(bars, { universe, nowMs: now, lastCastMs: st.lastCast });
  const fresh = chain.taken.filter((f) => f.index >= chain.end - P.catchUpHours + 1 && !st.logged[`${f.symbol}|${f.at}`]);
  for (const f of chain.taken) st.lastCast[f.symbol] = Math.max(st.lastCast[f.symbol] || 0, Date.parse(f.at));

  // Score flags whose 24 hours have closed: the forward record the pushes quote.
  const scoredNow = [];
  st.open = st.open.filter((o) => {
    const age = now - Date.parse(o.at);
    if (age < (P.scoreAfterHours + 1) * HOUR) return true;
    const sc = scoreDecoupling(bars, o.symbol, o.at, { universe: o.universe || universe, nowMs: now });
    if (!sc) return age < P.scoreGiveUpHours * HOUR;
    const records = [st.record[o.side > 0 ? 'ahead' : 'behind']];
    if (o.pushed) records.push(st.record.pushed);
    for (const r of records) {
      r.n++;
      r.big += sc.big;
      r.kept += sc.excessPct * o.side > 0 ? 1 : 0;
      r.baseSum += sc.baseRate ?? 0;
    }
    scoredNow.push({ ...o, next24ExcessPct: sc.excessPct, big: sc.big, baseRate: sc.baseRate, scoredAt: new Date(now).toISOString() });
    return false;
  });
  if (scoredNow.length) appendFileSync(monthFile(dataDir, 'scored', now), scoredNow.map((x) => JSON.stringify(x)).join('\n') + '\n');

  // Phone.
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (st.pushDay !== dayKey) { st.pushDay = dayKey; st.pushedToday = 0; }
  const retry = (st.pending || []).filter(f => now - (Date.parse(f.at) + HOUR) < P.catchUpHours * HOUR);
  const chosen = selectPushes([...retry, ...fresh], { named, sentToday: st.pushedToday, z: P.pushZ, cap: P.pushPerDay });
  const pushedKeys = new Set();
  const failed = [];
  for (const f of chosen) {
    if (!post) continue;
    try { await post({ ...standoutAlert(f, st.record), tags: 'eyes' }); st.pushedToday++; pushedKeys.add(`${f.symbol}|${f.at}`); }
    catch (e) { failed.push(f); log(`standout-watch push failed: ${e.message || e}`); }
  }
  const pending = new Map([...retry, ...failed].map(f => [`${f.symbol}|${f.at}`, f]));
  for (const key of pushedKeys) pending.delete(key);
  st.pending = [...pending.values()];
  for (const f of retry) {
    const key = `${f.symbol}|${f.at}`;
    if (!pushedKeys.has(key)) continue;
    const flagged = st.open.find(o => o.symbol === f.symbol && o.at === f.at);
    if (flagged) flagged.pushed = true;
    appendFileSync(monthFile(dataDir, 'deliveries', now), JSON.stringify({ symbol: f.symbol, at: f.at, deliveredAt: new Date(now).toISOString() }) + '\n');
  }
  if (fresh.length) {
    appendFileSync(monthFile(dataDir, 'flags', now), fresh.map((f) => JSON.stringify({
      version: P.id, symbol: f.symbol, at: f.at, side: f.side, close: f.close, excessPct: f.excessPct, excessZ: f.excessZ, beta: f.beta,
      volumeRatio: f.volumeRatio, relVolume: f.relVolume, marketPct: f.marketPct, threshold: f.threshold, named: named.has(f.symbol),
      pushed: pushedKeys.has(`${f.symbol}|${f.at}`), loggedAt: new Date(now).toISOString()
    })).join('\n') + '\n');
  }
  for (const f of fresh) {
    st.logged[`${f.symbol}|${f.at}`] = now;
    st.open.push({ universe, symbol: f.symbol, at: f.at, side: f.side, excessZ: f.excessZ, named: named.has(f.symbol), pushed: pushedKeys.has(`${f.symbol}|${f.at}`) });
  }
  for (const [k, t] of Object.entries(st.logged)) if (now - t > 4 * DAY) delete st.logged[k];

  // The early-move watch (E050) on the same bars; its failure never stops the stand-out watch.
  let move = null;
  if (moveWatch) {
    try { move = await runMoveStep({ bars, symbols: moveUniverse.filter((s) => bars[s]?.length), volume: st.universe.volume || {}, st, post: postMove, dataDir, now, log, P: MP }); }
    catch (e) { log(`move-watch failed: ${e?.stack || e}`); }
  }

  // The consolidation and calm-creep watch (lab E052, DECISIONS L41 b and c) on the 8 tracked coins; its own bars,
  // its own ledger; its failure never stops the stand-out watch.
  let consolidation = null;
  if (consolidationWatch) {
    try { consolidation = await runConsolidationStep({ fetchJson, st, post: postCreep, dataDir, now, log }); }
    catch (e) { log(`consolidation-watch failed: ${e?.stack || e}`); }
  }

  saveJson(statePath, st);
  const fmt = (f) => `${f.symbol} ${f.side > 0 ? '+' : '-'}z${Math.abs(f.excessZ).toFixed(1)}`;
  log(`standout-watch ${new Date(hourStart(now) - HOUR).toISOString()}: ${chain.evaluated}/${universe.length} coins evaluated, `
    + `new flags ${fresh.length} (${fresh.map(fmt).join(', ') || 'none'}), pushed ${pushedKeys.size} (today ${st.pushedToday}/${P.pushPerDay}), `
    + `scored ${scoredNow.length}, record ahead ${st.record.ahead.big}/${st.record.ahead.n} big, behind ${st.record.behind.big}/${st.record.behind.n} big`);
  return { universe, fresh, chosen, pushed: [...pushedKeys], scoredNow, record: st.record, evaluated: chain.evaluated, moveUniverse, move, consolidation };
}

async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-standout-watch/1' } });
      if (res.status === 451 || res.status === 403) throw new Error(`GEOBLOCKED: HTTP ${res.status}`);
      if (res.status === 418 || res.status === 429) throw new Error(`RATE LIMITED: HTTP ${res.status}`);
      if (res.status >= 400 && res.status < 500) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1 || /GEOBLOCKED|RATE LIMITED/.test(String(e?.message))) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  return null;
}

function ntfyPoster(topic) {
  return async ({ title, message, tags = 'eyes' }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: message, signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: tags }
      });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    } finally { clearTimeout(t); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dataDir = process.env.STANDOUT_DATA_DIR || '/var/lib/fcs-standout-watch';
  const topic = process.env.NTFY_TOPIC;
  const push = process.env.STANDOUT_PUSH !== 'off';
  // The E052 step runs on the host unless CONSOLIDATION_WATCH=off; library callers (tests) opt in.
  const post = push && topic ? ntfyPoster(topic) : null;
  runWatch({ fetchJson: fetchJsonLive, post: phone('standout', post), postMove: phone('move-building', post), postCreep: phone('calm-creep', post), dataDir, consolidationWatch: process.env.CONSOLIDATION_WATCH !== 'off' })
    .then(() => process.exit(0))
    .catch((e) => { console.error(`standout-watch failed: ${e?.stack || e}`); process.exit(1); });
}
