// Burst watch: the first sudden burst out of a quiet day on any Binance perpetual, pushed within about 30 seconds of the
// 5-minute candle that shows it. Runs on the Oracle host every five minutes. Public data, local files, ntfy. No orders.
//
// Kwame, 2026-12-11, the day AT rose from $0.041 to $0.16 in four hours: "there definitely should have been signs. look
// for it and others that move over 50% in a day so we can predict before they move". Owner decision L43, lab E057.
//
// What E057 found, every Binance perpetual from 2025-01 to 2026-12-10, delisted ones included:
//   - Before the move there is no usable sign. Thin order books, small market value, jumpy prices and a lot of open
//     futures for the coin's size say which coins CAN jump, up or down. The best daily list of five: 3 in 100 rose 50%.
//   - The first 5-minute burst is the earliest tell: 20x normal volume and 3% up in 15 minutes, after a day whose range
//     was 20% or less. It comes about 33 times a day and about 3 in 100 go on to rise 50% within 24 hours.
//   - Five facts pick the stronger ones (MODEL below): how far it rose, market value, open futures against market value,
//     the week's usual candle size, yesterday's range. Fitted on bursts to March 2026; the threshold gives 7 a day in
//     April to December 2026, when 7% rose 50%, 14% rose 30% and 7% fell 20%. About two in three were lower a day later and buying
//     every one made nothing after costs. So it is a heads-up that a big move may be starting, not a buy signal.
// On AT it would have fired at 05:40 UTC at $0.043. The hourly alerts came at 06:03 at $0.062.
//
// Every burst is logged, pushed or not, and scored after 24 hours (fires-, scored-YYYY-MM.ndjson); pushes quote the
// record. If the record falls clearly below an ordinary burst's, pushing stops and one message says so.
//
// Codex review (2026-12-12): the pushed record is scored from the ask when the push actually went out, not from the
// candle after the burst, so a retried push gets no credit for a move before it arrived. Pushes also stop if, after 150
// scored, they rose 30% no more often than the bursts below the line over the same days.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cryptoPerps } from './standout-watch.mjs';
import { phone } from '../push-policy.js';

const MIN5 = 300_000, DAY = 86_400_000;
const FAPI = 'https://fapi.binance.com';

export const BW = Object.freeze({
  id: 'burst-watch-v1',
  volumeTimes: 20,         // against the median 5-minute volume of the 24 hours before
  minVolume: 5e4,          // dollars in the candle
  minRise: 0.03,           // close against the close 15 minutes earlier
  maxRange: 1.20,          // high over low of the 24 hours that ended 15 minutes earlier
  minDayVolume: 3e5,       // dollars in the 24 hours before
  prescan: 0.02,           // rise between price snapshots that earns a coin a closer look
  maxLooks: 60,            // closer looks in one run (weight 2 each)
  weekBars: 2016,
  perDay: 7,               // phone, per UTC day
  retryMs: 15 * 60_000,    // a failed push is worth retrying this long
  scoreBars: 288,
  giveUpMs: 3 * DAY,
  gate: Object.freeze({ minScored: 150, minDays: 20, floor: 0.0762 })   // 30% rises after any burst, April to December 2026
});

// results/burst_model.json in the lab's E057. Logs of the clipped facts; fitted on bursts to 2026-03-31 only.
export const MODEL = Object.freeze({
  intercept: 7.46621,
  coef: Object.freeze({ rise: 0.97926, oicap: 0.0817, cap: -0.31809, vol7: 0.29902, range24: 0.42237 }),
  clip: Object.freeze({ rise: [0.03, 0.25], oicap: [0.005, 1], cap: [3e6, 2e9], vol7: [0.002, 0.03], range24: [0.02, 0.2] }),
  threshold: 0.0345
});

// Bursts at or above the threshold, 2026-04-01 to 2026-12-10, from the next candle's open.
export const HISTORY = Object.freeze({ n: 1771, since: 'April', up50: 0.0695, up30: 0.1434, down20: 0.0689, higher: 0.3518 });

// ---- pure parts ------------------------------------------------------------------------------------

function median(xs) {
  const a = [...xs].sort((x, y) => x - y), m = a.length >> 1;
  return a.length ? (a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) : NaN;
}

// Binance rows to closed candles.
export function toBars(rows, now) {
  return (Array.isArray(rows) ? rows : []).filter((x) => Number(x[6]) < now)
    .map((x) => ({ t: Number(x[0]), o: Number(x[1]), hi: Number(x[2]), lo: Number(x[3]), c: Number(x[4]), qv: Number(x[7]) }));
}

// Is the last candle a burst? null when it is not, or when a day of candles before it is missing.
export function burstAt(bars, P = BW) {
  const i = bars.length - 1;
  if (i < 290) return null;
  const last = bars[i], day = bars.slice(i - 288, i);
  if (last.t - bars[i - 290].t !== 290 * MIN5) return null;
  const typical = median(day.map((b) => b.qv));
  const quiet = bars.slice(i - 290, i - 2);
  const range = Math.max(...quiet.map((b) => b.hi)) / Math.min(...quiet.map((b) => b.lo));
  const rise = last.c / bars[i - 3].c - 1;
  if (!(last.qv >= P.volumeTimes * Math.max(typical, 1) && last.qv >= P.minVolume && rise >= P.minRise && range <= P.maxRange)) return null;
  return { t: last.t, close: last.c, before: bars[i - 3].c, rise, range24: range - 1, times: last.qv / Math.max(typical, 1), dayVolume: day.reduce((a, b) => a + b.qv, 0) };
}

// The week's usual candle: root mean square of ln(high/low) over the 2,016 candles that ended 15 minutes before.
export function weekVol(bars, P = BW) {
  const end = bars.length - 3;
  if (bars.length <= P.weekBars) return null;
  const xs = bars.slice(Math.max(0, end - P.weekBars), end).map((b) => Math.log(b.hi / b.lo) ** 2).filter(Number.isFinite);
  return xs.length >= 1000 ? Math.sqrt(xs.reduce((a, x) => a + x, 0) / xs.length) : null;
}

// Open futures and market value before the burst, from Binance's open-interest history (it carries CoinMarketCap's
// circulating supply, already in the contract's units for coins quoted per thousand).
export function sizeFrom(rows, fireOpen, price) {
  const list = (Array.isArray(rows) ? rows : []).map((r) => ({ t: Number(r.timestamp), oi: Number(r.sumOpenInterest), supply: Number(r.CMCCirculatingSupply) }))
    .filter((r) => r.oi > 0 && r.supply > 0).sort((a, b) => a.t - b.t);
  if (!list.length) return null;
  const r = list.filter((x) => x.t <= fireOpen - 2 * MIN5).pop() || list[0];
  return { oicap: r.oi / r.supply, cap: r.supply * price };
}

export function burstScore(f, M = MODEL) {
  let z = M.intercept;
  for (const [k, w] of Object.entries(M.coef)) {
    if (!(f[k] > 0)) return null;
    z += w * Math.log(Math.min(M.clip[k][1], Math.max(M.clip[k][0], f[k])));
  }
  return 1 / (1 + Math.exp(-z));
}

// The snapshot from 15 minutes before, give or take one run.
export function snapshotBefore(snaps, boundary) {
  const near = (snaps || []).filter((s) => Math.abs(boundary - 3 * MIN5 - s.t) <= MIN5);
  return near.sort((a, b) => Math.abs(boundary - 3 * MIN5 - a.t) - Math.abs(boundary - 3 * MIN5 - b.t))[0] || null;
}

export function risers(prices, ref, lastFire, boundary, P = BW) {
  return Object.keys(prices).filter((s) => ref[s] > 0 && prices[s] / ref[s] - 1 >= P.prescan && boundary - MIN5 - (lastFire[s] ?? -Infinity) >= DAY)
    .sort((a, b) => prices[b] / ref[b] - prices[a] / ref[a]).slice(0, P.maxLooks);
}

// What followed, from the candle after the burst.
export function outcome(bars, P = BW, entry = null) {
  if (bars.length < P.scoreBars - 8) return null;
  const e = entry > 0 ? entry : bars[0].o;
  return { entry: e, up: Math.max(...bars.map((b) => b.hi)) / e - 1, down: Math.min(...bars.map((b) => b.lo)) / e - 1, day: bars[bars.length - 1].c / e - 1 };
}

const newRecord = () => ({ n: 0, up50: 0, up30: 0, down20: 0, higher: 0, days: [] });
export function addOutcome(rec, o, t) {
  rec.n++;
  rec.up50 += o.up >= 0.5 ? 1 : 0;
  rec.up30 += o.up >= 0.3 ? 1 : 0;
  rec.down20 += o.down <= -0.2 ? 1 : 0;
  rec.higher += o.day > 0 ? 1 : 0;
  const d = new Date(t).toISOString().slice(0, 10);
  if (!rec.days.includes(d)) rec.days.push(d);
  return rec;
}

export function wilsonHigh(k, n, z = 1.96) {
  if (!n) return 1;
  const p = k / n, d = 1 + (z * z) / n;
  return (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
}

// On until the live record is clearly worse than an ordinary burst's, or no better than the bursts below the line
// over the same days.
export function gateOn(rec, other = null, P = BW) {
  if (!rec || rec.n < P.gate.minScored || rec.days.length < P.gate.minDays) return true;
  if (wilsonHigh(rec.up30, rec.n) < P.gate.floor) return false;
  if (other?.n >= P.gate.minScored && rec.up30 / rec.n <= other.up30 / other.n) return false;
  return true;
}

const oneIn = (x) => `1 in ${Math.round(1 / x)}`;
const money = (x) => `$${x >= 1 ? x.toFixed(x >= 100 ? 1 : 3) : Number(x.toPrecision(4)).toString().includes('e') ? x.toFixed(10).replace(/0+$/, '') : Number(x.toPrecision(4))}`;

export function burstAlert(f, record = null, { last = false, other = null, H = HISTORY, P = BW } = {}) {
  const coin = f.symbol.replace(/USDT$/, '');
  const at = new Date(f.t + MIN5).toISOString().slice(11, 16);
  const name = coin.replace(/[^\x20-\x7E]/g, '') || 'A coin';
  const r = record;
  const lines = [
    `${coin} is at ${money(f.close)}, up ${(f.rise * 100).toFixed(1)}% in the 15 minutes to ${at} UTC on ${Math.round(f.times)} times its normal volume. The day before was quiet: a ${(f.range24 * 100).toFixed(0)}% range.`,
    '',
    `Past bursts this strong (${H.n.toLocaleString('en-US')} since ${H.since}), over the next 24 hours: ${oneIn(H.up50)} rose 50% or more, ${oneIn(H.up30)} rose 30% or more, and ${oneIn(H.down20)} fell 20% or more. `
      + `A day later ${Math.round((1 - H.higher) * 100)}% were lower, and buying every one made nothing after costs.`,
    r?.n
      ? `This alert so far (since 12-11, from the price when each push went out): ${r.n} scored, ${r.up50} rose 50% or more, ${r.up30} rose 30% or more, ${r.down20} fell 20% or more.`
        + (other?.n ? ` Weaker bursts over the same days: ${other.n} scored, ${other.up30} rose 30% or more.` : '')
      : 'This alert is new (12-11), so it has no record of its own yet.',
    '',
    'A heads-up that a big move may be starting, not a buy signal.'
  ];
  if (last) lines.push(`This is number ${P.perDay} today, the daily limit. No more until 00:00 UTC.`);
  return { title: `${name}: sudden burst, up ${Math.round(f.rise * 100)}% in 15 minutes`, message: lines.join('\n'), tags: 'rocket' };
}

// ---- the job ---------------------------------------------------------------------------------------

const monthFile = (dir, kind, ms) => join(dir, `${kind}-${new Date(ms).toISOString().slice(0, 7)}.ndjson`);
const append = (dir, kind, ms, row) => appendFileSync(monthFile(dir, kind, ms), JSON.stringify(row) + '\n');
function loadJson(p, dflt) { if (!existsSync(p)) return dflt; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return dflt; } }
function saveJson(p, v) { const tmp = `${p}.tmp`; writeFileSync(tmp, JSON.stringify(v)); renameSync(tmp, p); }
const limited = (e) => /RATE LIMITED|GEOBLOCKED/.test(String(e?.message));

export async function runBurstWatch({ fetchJson, post, dataDir, now = Date.now(), log = console.log, P = BW, M = MODEL }) {
  const started = Date.now();
  mkdirSync(dataDir, { recursive: true });
  const statePath = join(dataDir, 'state.json');
  const st = loadJson(statePath, {});
  st.snaps ??= []; st.lastFire ??= {}; st.open ??= []; st.pending ??= [];
  st.record ??= { pushed: newRecord(), strong: newRecord(), other: newRecord() };
  const boundary = Math.floor(now / MIN5) * MIN5, fireOpen = boundary - MIN5;
  const klines = (s, q) => fetchJson(`${FAPI}/fapi/v1/klines?symbol=${encodeURIComponent(s)}&interval=5m&${q}`);

  const today = Math.floor(now / DAY) * DAY;
  if (st.perps?.asof !== today) {
    const list = cryptoPerps(await fetchJson(`${FAPI}/fapi/v1/exchangeInfo`)).map((b) => `${b}USDT`);
    if (list.length < 100) throw new Error(`exchangeInfo listed only ${list.length} crypto perpetuals`);
    st.perps = { asof: today, list };
  }
  if (st.pushDay !== today) { st.pushDay = today; st.sentToday = 0; }

  // One call prices every coin; only coins up since the snapshot 15 minutes ago get a closer look.
  const coins = new Set(st.perps.list), prices = {};
  for (const x of (await fetchJson(`${FAPI}/fapi/v2/ticker/price`)) || []) if (coins.has(x.symbol) && Number(x.price) > 0) prices[x.symbol] = Number(x.price);
  if (Object.keys(prices).length < 100) throw new Error(`only ${Object.keys(prices).length} prices read`);
  const ref = snapshotBefore(st.snaps, boundary);
  st.snaps = [...st.snaps.filter((s) => s.t < boundary && boundary - s.t <= 6 * MIN5), { t: boundary, p: prices }];
  const looks = ref ? risers(prices, ref.p, st.lastFire, boundary, P) : [];

  const fires = [];
  let failed = 0;
  for (const s of looks) {
    try {
      const bars = toBars(await klines(s, 'limit=320'), now);
      if (bars.at(-1)?.t !== fireOpen) continue;
      const b = burstAt(bars, P);
      if (!b) continue;
      st.lastFire[s] = b.t;
      const f = { version: P.id, symbol: s, ...b, p: null, why: 'reads failed' };
      fires.push(f);                          // logged and scored even when a read below fails
      const more = toBars(await klines(s, `limit=1500&endTime=${fireOpen + MIN5 - 1}`), now);
      const early = more.length ? toBars(await klines(s, `limit=700&endTime=${more[0].t - 1}`), now) : [];
      f.vol7 = weekVol([...early, ...more], P);
      const size = sizeFrom(await fetchJson(`${FAPI}/futures/data/openInterestHist?symbol=${encodeURIComponent(s)}&period=5m&limit=8`), b.t, b.before);
      f.oicap = size?.oicap ?? null; f.cap = size?.cap ?? null;
      f.why = f.vol7 == null ? 'less than a week of candles' : !size ? 'no market value' : b.dayVolume < P.minDayVolume ? 'too little trading' : null;
      if (!f.why) f.p = burstScore(f, M);
    } catch (e) {
      failed++;
      log(`burst-watch ${s}: ${e.message || e}`);
      if (limited(e)) break;                  // the trading bot shares this address
    }
  }

  // Phone: retries first, then the strongest of this run.
  const strong = fires.filter((f) => f.p != null && f.p >= M.threshold).sort((a, b) => b.p - a.p);
  for (const f of strong) f.strong = true;
  const on = gateOn(st.record.pushed, st.record.other, P);
  if (!on && !st.gateOff && post) {
    try {
      const r = st.record.pushed;
      await post({ title: 'Burst alerts switched off', message: `Of ${r.n} burst alerts scored, ${r.up30} rose 30% or more within a day, against ${st.record.other.up30} of ${st.record.other.n} weaker bursts over the same days. That is no better than an ordinary burst, so these alerts have stopped. They are still logged and scored.`, tags: 'mute' });
      st.gateOff = now;
    } catch (e) { log(`burst-watch push failed: ${e.message || e}`); }
  }
  if (on) st.gateOff = null;
  const queue = [...st.pending.filter((f) => now - (f.t + MIN5) <= P.retryMs), ...strong];
  st.pending = [];
  let sent = 0, over = 0;
  for (const f of queue) {
    if (!post || !on) continue;
    if (st.sentToday >= P.perDay) { over++; continue; }
    try {
      await post(burstAlert(f, st.record.pushed, { last: st.sentToday + 1 >= P.perDay, other: st.record.other, P }));
      st.sentToday++; sent++; f.pushed = true;
      let q = null;
      try { q = await fetchJson(`${FAPI}/fapi/v1/ticker/bookTicker?symbol=${encodeURIComponent(f.symbol)}`); } catch (e) { log(`burst-watch quote ${f.symbol}: ${e.message || e}`); }
      const d = { deliveredAt: now + (Date.now() - started), bid: Number(q?.bidPrice) > 0 ? Number(q.bidPrice) : null, ask: Number(q?.askPrice) > 0 ? Number(q.askPrice) : null };
      Object.assign(f, d);
      const o = st.open.find((x) => x.symbol === f.symbol && x.t === f.t);
      if (o) Object.assign(o, { pushed: true }, d);
      append(dataDir, 'deliveries', now, { symbol: f.symbol, t: f.t, ...d, at: new Date(d.deliveredAt).toISOString(), retry: !!o });
    } catch (e) { st.pending.push(f); log(`burst-watch push failed: ${e.message || e}`); }
  }
  for (const f of fires) {
    append(dataDir, 'fires', now, { ...f, strong: !!f.strong, pushed: !!f.pushed, loggedAt: new Date(now).toISOString() });
    st.open.push({ symbol: f.symbol, t: f.t, p: f.p, strong: !!f.strong, pushed: !!f.pushed, deliveredAt: f.deliveredAt ?? null, ask: f.ask ?? null });
  }
  for (const [s, t] of Object.entries(st.lastFire)) if (now - t > 2 * DAY) delete st.lastFire[s];
  saveJson(statePath, st);                    // before scoring, so a failure below cannot repeat a push

  // Score bursts whose 24 hours have closed, a few per run.
  let scored = 0;
  // The research record runs from the candle after the burst; a push's own record from the ask when it went out.
  const sent0 = (o) => (o.pushed && o.deliveredAt ? Math.floor(o.deliveredAt / MIN5) * MIN5 + MIN5 : o.t + MIN5);
  const due = st.open.filter((o) => now >= Math.max(o.t + MIN5, sent0(o)) + (P.scoreBars + 1) * MIN5).slice(0, 10);
  for (const o of due) {
    let out = null, got = null;
    try {
      out = outcome(toBars(await klines(o.symbol, `startTime=${o.t + MIN5}&limit=${P.scoreBars}`), now), P);
      if (o.pushed) got = sent0(o) === o.t + MIN5 && !(o.ask > 0) ? out : outcome(toBars(await klines(o.symbol, `startTime=${sent0(o)}&limit=${P.scoreBars}`), now), P, o.ask);
    } catch (e) { log(`burst-watch scoring ${o.symbol}: ${e.message || e}`); if (limited(e)) break; }
    if ((!out || (o.pushed && !got)) && now - o.t < P.giveUpMs) continue;
    if (out) {
      if (o.pushed && got) addOutcome(st.record.pushed, got, o.t);
      addOutcome(o.strong ? st.record.strong : st.record.other, out, o.t);
      append(dataDir, 'scored', now, { ...o, ...out, delivered: got, scoredAt: new Date(now).toISOString() });
      scored++;
    }
    st.open.splice(st.open.indexOf(o), 1);
  }
  saveJson(statePath, st);
  const r = st.record;
  log(`burst-watch ${new Date(boundary).toISOString()}: ${Object.keys(prices).length} coins, ${ref ? `${looks.length} up ${P.prescan * 100}%+` : 'no snapshot from 15 minutes ago yet'}, `
    + `bursts ${fires.length}${fires.length ? ` (${fires.map((f) => `${f.symbol} ${f.p == null ? f.why : f.p.toFixed(3)}`).join(', ')})` : ''}, pushed ${sent} (today ${st.sentToday}/${P.perDay}${over ? `, ${over} over the limit` : ''}${on ? '' : ', switched off'}), `
    + `scored ${scored}, record ${r.pushed.up50}/${r.pushed.n} rose 50%, ${r.pushed.up30}/${r.pushed.n} rose 30%${failed ? `, ${failed} reads failed` : ''}`);
  return { looks, fires, sent, scored, state: st };
}

async function fetchJsonLive(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-burst-watch/1' } });
      if (res.status === 451 || res.status === 403) throw new Error(`GEOBLOCKED: HTTP ${res.status}`);
      if (res.status === 418 || res.status === 429) throw new Error(`RATE LIMITED: HTTP ${res.status}`);
      if (res.status >= 400 && res.status < 500) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1 || limited(e)) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    } finally { clearTimeout(t); }
  }
  return null;
}

function ntfyPoster(topic) {
  return async ({ title, message, tags }) => {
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
  const dataDir = process.env.BURST_DATA_DIR || '/var/lib/fcs-burst-watch';
  const topic = process.env.NTFY_TOPIC;
  runBurstWatch({ fetchJson: fetchJsonLive, post: phone('burst', process.env.BURST_PUSH !== 'off' && topic ? ntfyPoster(topic) : null), dataDir })
    .then(() => process.exit(0))
    .catch((e) => { console.error(`burst-watch failed: ${e?.stack || e}`); process.exit(1); });
}
