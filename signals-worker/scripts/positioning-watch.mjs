// Positioning watch: hourly, public Binance USD-M reads, local files, ntfy pushes.
// Owner decision L28 (fcs-forecasting-lab, 2026-12-03): "alert us as positions grow"; evidence E028.
// A coin is "building" when its open interest (contracts) grew more over 24h or 72h than in 95% of its
// last 180 days (quantiles frozen in positioning-monitor-config.json). The side is named by the price
// move over the same window: shorts building into a fall, longs into a rise. An "unwind" is the first
// hour within 72h of a 24h build when OI is 3% off its post-build high and price has moved half a
// daily SD against the crowded side. Both rules are E028's registered definitions.
// What E028 found, and so what the messages may say: next-day moves after long builds were about 10%
// bigger (VALIDATED, size only); no reliable squeeze after short builds; no follow-through after an
// unwind. The messages describe positioning and history. They never call direction.
// Account ratio (2026-12-03 follow-up): Binance's global long/short ACCOUNT ratio is ranked against every
// hour since 2021-12 (E023 panel; quantiles in the config). BTC, ETH and SOL push once when they enter
// their top or bottom 1%, and re-arm after leaving the 2% band. Fact line only: whether a crowded
// reading predicts direction is owner decision L26, not decided, so the text makes no such claim.
// Moving-average crosses (Kwame, 2026-12-03: "check the death and golden crosses and give a brief explanation when it
// comes up"): once per UTC daily close, the 50/200-day cross state of the tracked coins and the total market
// (scripts/ma-cross.mjs). A new cross is pushed once, with the averages, whether it flips back if the price holds,
// the coin's earlier crosses and the tested record (no edge since 2019). Fact wording; no direction.
// Long cycle (Kwame, 2026-12-06: "make sure we never miss obvious patterns like that again"): same daily step,
// BTC, ETH, XLM and the total market against their own past cycles (scripts/cycle-watch.mjs): a push when a depth,
// timing, 200-week or halving-clock marker is crossed, and a card every Monday. History with n; no direction.
// Accounts record (lab L46 (d), Kwame 2026-12-19 "deploy what you can/agree on"): each accounts push carries the running
// record of the earlier ones (price 24 h later against the leaning crowd, with n). Lab P-19 says a crowded reading has
// leaned the wrong way, but it is a CANDIDATE with a frozen forward read, so the push still makes no direction call.
// No D1 reads or writes, no orders. Pushes: tracked coins only (POSITIONING_PUSH=tracked, default),
// all coins (all) or none (off, shadow only). Every run appends to monthly NDJSON files.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maCrossCheck, formatCrosses, binanceDaily } from './ma-cross.mjs';
import { swingCheck, formatSwings } from './swing-turns.mjs';
import { btcThirdHourly, cycleCheck, formatCycleEvents } from './cycle-watch.mjs';
import { storyStep, latestDvol } from './market-story.mjs';
import { phoneOn } from '../push-policy.js';

const HOUR = 3_600_000;
const FAPI = 'https://fapi.binance.com';
export const TRACKED = Object.freeze(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XLMUSDT', 'XRPUSDT', 'HYPEUSDT', 'HBARUSDT', 'ARBUSDT']);
// 15% swing turns (L33): the tracked coins plus NEAR, which Kwame trades.
export const SWING_SYMS = Object.freeze([...TRACKED, 'NEARUSDT']);
export const PROTOCOL = Object.freeze({
  id: 'positioning-watch-v1',
  source: 'fcs-forecasting-lab E028 (registered definitions), decision L28',
  build_quantile: 0.95, windows: [24, 72], dedupe_hours: 24,
  unwind: { oi_drop: 0.03, against_sd: 0.5, within_hours: 72, after_window: 24 },
  account_ratio: { coins: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], extreme: 0.01, rearm: 0.02, dedupe_hours: 24, max_age_hours: 3 },
  sd: 'std of the last 168 hourly log returns x sqrt(24)',
  asof: 'latest hourly open-interest snapshot T with a closed 1h kline ending at T'
});
const MAX_STALE_MS = 2 * HOUR, MAX_RUN_MS = 240_000, CONCURRENCY = 6;
const PENDING_MAX_MS = 6 * HOUR, PENDING_MAX = 5;   // undelivered notes: retry for 6h, keep at most 5
const CONFIG_PATH = new URL('./positioning-monitor-config.json', import.meta.url);

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const iso = (ms) => new Date(ms).toISOString();
const short = (sym) => sym.replace(/USDT$/, '');

// Interpolated rank of x among stored quantiles (levels), clipped to [0.5%, 99.5%].
export function percentile(x, qs, levels, lo = 0.005, hi = 0.995) {
  if (!finite(x) || !Array.isArray(qs) || !Array.isArray(levels) || qs.length !== levels.length) return null;
  if (x <= qs[0]) return lo;
  if (x >= qs[qs.length - 1]) return hi;
  for (let i = 1; i < qs.length; i++) {
    if (x <= qs[i]) {
      const span = qs[i] - qs[i - 1];
      return span > 0 ? levels[i - 1] + (levels[i] - levels[i - 1]) * (x - qs[i - 1]) / span : levels[i];
    }
  }
  return hi;
}

// Rank of a raw account ratio (accounts long per short) within the coin's history; null when unusable.
export function accountRank(ratio, c, cfg) {
  if (!finite(ratio) || ratio <= 0 || !c?.ls_q || !cfg.ls_levels) return null;
  const top = cfg.ls_levels.at(-1), bottom = cfg.ls_levels[0];
  return percentile(Math.log(ratio), c.ls_q, cfg.ls_levels, bottom / 2, 1 - (1 - top) / 2);
}

export function sideOf(q, r, buildQ = PROTOCOL.build_quantile) {
  if (!finite(q) || !finite(r) || q < buildQ - 1e-9 || r === 0) return null;
  return r < 0 ? 'SHORT' : 'LONG';
}

// One coin's state at its latest complete hour. oiRows: openInterestHist (1h); klineRows: klines (1h).
export function coinState({ sym, oiRows, klineRows, prem, ls, topPos = null, fundingHours = 8, cfg, now }) {
  const c = cfg.coins[sym];
  if (!c) return { sym, error: 'no config' };
  const oi = new Map();
  for (const r of Array.isArray(oiRows) ? oiRows : []) {
    const t = num(r?.timestamp), v = num(r?.sumOpenInterest);
    if (finite(t) && t % HOUR === 0 && finite(v) && v > 0) oi.set(t, v);
  }
  const px = new Map();
  for (const k of Array.isArray(klineRows) ? klineRows : []) {
    const open = num(k?.[0]), close = num(k?.[4]), closeTime = num(k?.[6]);
    if (finite(open) && finite(close) && close > 0 && finite(closeTime) && closeTime < now) px.set(open + HOUR, close);
  }
  const times = [...oi.keys()].filter((t) => px.has(t)).sort((a, b) => a - b);
  if (!times.length) return { sym, error: 'no aligned hour' };
  const T = times.at(-1);
  if (now - T > MAX_STALE_MS) return { sym, error: `stale ${iso(T)}` };
  const at = (m, t) => (m.has(t) ? m.get(t) : null);
  const ch = (m, h) => { const a = at(m, T), b = at(m, T - h * HOUR); return a && b ? Math.log(a / b) : null; };
  const closes = [...px.entries()].sort((a, b) => a[0] - b[0]).filter(([t]) => t <= T).map(([, v]) => v).slice(-169);
  let sd = null;
  if (closes.length >= 49) {
    const rets = closes.slice(1).map((v, i) => Math.log(v / closes[i]));
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
    sd = Math.sqrt(v) * Math.sqrt(24);
  }
  const b24 = ch(oi, 24), b72 = ch(oi, 72), r24 = ch(px, 24), r72 = ch(px, 72);
  const q24 = percentile(b24, c.b24_q, cfg.quantiles), q72 = percentile(b72, c.b72_q, cfg.quantiles);
  const funding = num(prem?.lastFundingRate), mark = num(prem?.markPrice), index = num(prem?.indexPrice);
  const hourly = times.filter((t) => t > T - 80 * HOUR).map((t) => ({ t, oi: oi.get(t), price: px.get(t) }));
  const fresh = (row) => { const t = num(row?.timestamp); return finite(t) && now - t <= PROTOCOL.account_ratio.max_age_hours * HOUR; };
  const globLs = fresh(ls) ? num(ls?.longShortRatio) : null;
  return {
    sym, T, oi: oi.get(T), price: px.get(T), sd, b24, b72, r24, r72, q24, q72,
    side24: sideOf(q24, r24, cfg.build_quantile), side72: sideOf(q72, r72, cfg.build_quantile),
    funding, funding_hours: fundingHours, premium: mark && index ? mark / index - 1 : null,
    glob_ls: globLs, ls_q: accountRank(globLs, c, cfg), top_pos_ls: fresh(topPos) ? num(topPos?.longShortRatio) : null, hourly
  };
}

export function breadthOf(states) {
  // "This hour" counts only coins whose latest bar is the newest hour seen this run; a coin a bar behind is marked stale.
  const b = { 24: { SHORT: [], LONG: [] }, 72: { SHORT: [], LONG: [] } };
  const latest = Math.max(...states.filter((s) => !s.error && finite(s.T)).map((s) => s.T));
  for (const s of states) {
    if (s.error) continue;
    if (finite(latest) && finite(s.T) && s.T < latest) { s.stale = true; continue; }
    if (s.side24) b[24][s.side24].push(s.sym);
    if (s.side72) b[72][s.side72].push(s.sym);
  }
  return b;
}

// One coin, one side under watch. A newer 24h build on the opposite side
// retires any older active build on that coin: on 2026-12-05 HYPE had a short
// build and a later long build both active, and one open-interest drop at 19:14
// satisfied both unwind tests, so a single push said "short squeeze" and "long
// flush" for the same coin at once. Ties keep both (same t0 means same build
// hour; opposite sides cannot come from one 24h window).
export function retireOpposite(active) {
  const newest = new Map();
  for (const a of active) {
    const n = newest.get(a.sym);
    if (!n || a.t0 > n.t0) newest.set(a.sym, a);
  }
  return active.filter((a) => a.side === newest.get(a.sym).side || a.t0 >= newest.get(a.sym).t0);
}

// New builds (24h dedupe per coin, side, window, on data time T) and unwinds of active 24h builds.
export function detect(states, mem, cfg) {
  const memo = { lastEvent: { ...(mem.lastEvent || {}) }, active: retireOpposite((mem.active || []).map((a) => ({ ...a }))), digestDate: mem.digestDate || null, accounts: { ...(mem.accounts || {}) } };
  const breadth = breadthOf(states), events = [], unwinds = [];
  const bySym = new Map(states.filter((s) => !s.error).map((s) => [s.sym, s]));
  // unwinds first, over every hourly point since the build's last processed hour (survives missed runs)
  const still = [];
  for (const a of memo.active) {
    const s = bySym.get(a.sym);
    if (!s) { still.push(a); continue; }
    const c = a.side === 'SHORT' ? 1 : -1, end = a.t0 + cfg.unwind.within_hours * HOUR;
    let done = false;
    for (const h of s.hourly) {
      if (h.t <= a.last || h.t > end) continue;
      a.oiHigh = Math.max(a.oiHigh, h.oi); a.last = h.t;
      if (Math.log(h.oi / a.oiHigh) <= -cfg.unwind.oi_drop && c * Math.log(h.price / a.p0) >= cfg.unwind.against_sd * a.sd0) {
        unwinds.push({ kind: 'unwind', sym: a.sym, side: a.side, t: h.t, t0: a.t0, p0: a.p0, price: h.price, oi_off_high: Math.log(h.oi / a.oiHigh), move: Math.log(h.price / a.p0) });
        done = true; break;
      }
    }
    if (!done && s.T < end) still.push(a);
  }
  memo.active = still;
  for (const s of states) {
    if (s.error) continue;
    for (const w of [24, 72]) {
      const side = s[`side${w}`];
      if (!side) continue;
      const key = `${s.sym}|${side}|${w}`, last = memo.lastEvent[key];
      if (last && s.T - last < PROTOCOL.dedupe_hours * HOUR) continue;
      memo.lastEvent[key] = s.T;
      const peers = states.filter((v) => !v.error && v.T === s.T);
      const sameSide = peers.filter((v) => v[`side${w}`] === side);
      events.push({ kind: 'build', sym: s.sym, side, window: w, t: s.T, price: s.price, oi: s.oi, b: s[`b${w}`], r: s[`r${w}`], q: s[`q${w}`], sd: s.sd,
        funding: s.funding, funding_hours: s.funding_hours, premium: s.premium, glob_ls: s.glob_ls, ls_q: s.ls_q, breadth: sameSide.length, breadth_coins: sameSide.map((v) => short(v.sym)), breadth_observed: peers.length, breadth_asof_ms: s.T });
      if (w === 24 && finite(s.sd) && s.sd > 0) {   // every 24h build gets its own unwind search, as in E028
        memo.active.push({ sym: s.sym, side, t0: s.T, p0: s.price, oiHigh: s.oi, sd0: s.sd, last: s.T });
        memo.active = retireOpposite(memo.active);   // a newer opposite build replaces the older one
      }
    }
  }
  // account-ratio extremes: one push on entry to the top or bottom 1%, re-armed after leaving the 2% band
  const AR = PROTOCOL.account_ratio, accounts = [];
  for (const s of states) {
    if (s.error || !AR.coins.includes(s.sym) || !finite(s.ls_q)) continue;
    const zone = s.ls_q >= 1 - AR.extreme ? 'HIGH' : s.ls_q <= AR.extreme ? 'LOW' : null;
    const prev = memo.accounts[s.sym] || { zone: null, t: null };
    if (zone && prev.zone !== zone) {
      const recent = prev.t && prev.lastZone === zone && s.T - prev.t < AR.dedupe_hours * HOUR;
      memo.accounts[s.sym] = { zone, t: recent ? prev.t : s.T, lastZone: zone };
      if (!recent) accounts.push({ kind: 'accounts', sym: s.sym, zone, t: s.T, ratio: s.glob_ls, q: s.ls_q, top_pos_ls: s.top_pos_ls, price: s.price, r24: s.r24 });
    } else if (!zone && prev.zone && s.ls_q > AR.rearm && s.ls_q < 1 - AR.rearm) {
      memo.accounts[s.sym] = { ...prev, zone: null };
    }
  }
  return { events, unwinds, accounts, mem: memo, breadth };
}

const pct = (logv, d = 1) => (finite(logv) ? `${logv >= 0 ? '+' : '-'}${Math.abs(100 * (Math.exp(logv) - 1)).toFixed(d)}%` : 'n/a');
const pctRaw = (v, d = 1) => (finite(v) ? `${v >= 0 ? '+' : '-'}${Math.abs(100 * v).toFixed(d)}%` : 'n/a');
const fmtPrice = (v) => (!finite(v) ? 'n/a' : v >= 1000 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v >= 0.1 ? v.toFixed(4) : v.toPrecision(4));
const hhmm = (t) => iso(t).slice(11, 16);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const since = (c) => (c?.ls_from ? `${MONTHS[Number(c.ls_from.slice(5, 7)) - 1]} ${c.ls_from.slice(0, 4)}` : 'listing');
const share = (x) => { const v = 100 * x; return v < 1 ? `${Math.max(0.1, v).toFixed(1)}%` : `${Math.round(v)}%`; };
const ordinal = (n) => { const m = n % 100; return `${n}${m >= 11 && m <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`; };

// "top 0.2%", "bottom 4%" or "61st percentile" of the coin's hours since its history starts.
export function rankText(q) {
  if (!finite(q)) return 'no history';
  if (q >= 0.9) return `top ${share(1 - q)}`;
  if (q <= 0.1) return `bottom ${share(q)}`;
  return `${ordinal(Math.round(100 * q))} percentile`;
}

export function accountsPhrase(sym, ratio, q, cfg) {
  if (!finite(ratio)) return 'accounts long/short n/a';
  const c = cfg.coins[sym];
  return `accounts ${ratio.toFixed(2)} long per short${finite(q) ? ` (${rankText(q)} since ${since(c)})` : ''}`;
}

function topShare(q) {
  if (!finite(q)) return '';
  const top = Math.max(0.5, Math.round((1 - q) * 100));
  return `top ${top}%`;
}

function historyLine(sym, side, cfg) {
  const br = cfg.coins[sym]?.base_rates?.[side];
  if (!br) return `${short(sym)} has no build history in the study (E028).`;
  const n = br.events, sq = Math.round(100 * br.p_squeeze_first), co = Math.round(100 * br.p_continuation_first);
  if (side === 'SHORT') {
    return `${short(sym)}'s ${n} past short builds (2021-26): price rose one 3-day SD before falling one in ${sq}%, fell first in ${co}%, neither in ${100 - sq - co}%. Median 3-day high ${pctRaw(br.med_against_72h)}, low ${pctRaw(-br.med_with_72h)}.`;
  }
  return `${short(sym)}'s ${n} past long builds (2021-26): price fell one 3-day SD before rising one in ${sq}%, rose first in ${co}%, neither in ${100 - sq - co}%. Median 3-day low ${pctRaw(-br.med_against_72h)}, high ${pctRaw(br.med_with_72h)}.`;
}

export function formatBuild(ev, cfg) {
  const who = ev.side === 'SHORT' ? 'shorts' : 'longs';
  // Facts in the title; open interest cannot show which side opened the new positions (Codex E028 review).
  const title = `${short(ev.sym)}: open interest ${pct(ev.b)} as price ${ev.r < 0 ? 'fell' : 'rose'} ${pct(ev.r).replace(/^[+-]/, '')} (${ev.window}h)`;
  const lines = [
    `Open interest ${pct(ev.b)} in ${ev.window}h (${topShare(ev.q)} for ${short(ev.sym)} over 180 days) while price ${ev.r < 0 ? 'fell' : 'rose'} ${pct(ev.r).replace(/^[+-]/, '')} (now ${fmtPrice(ev.price)}).`,
    `Funding ${pctRaw(ev.funding, 4)}/${finite(ev.funding_hours) ? `${ev.funding_hours}h` : 'unknown interval'}, premium ${pctRaw(ev.premium, 2)}, ${accountsPhrase(ev.sym, ev.glob_ls, ev.ls_q, cfg)}.`,
    `Usually read as ${who} adding; the data cannot show who opened the positions.`,
    `${ev.breadth} coin${ev.breadth === 1 ? '' : 's'} with the same pattern${finite(ev.breadth_asof_ms) ? ` at ${iso(ev.breadth_asof_ms).slice(0, 16).replace('T', ' ')} UTC (${ev.breadth_observed} coins reporting)` : ' this hour'}${ev.breadth > 1 ? `: ${ev.breadth_coins.slice(0, 10).join(', ')}${ev.breadth > 10 ? ', ...' : ''}` : ''}.`,
    historyLine(ev.sym, ev.side, cfg),
    ev.side === 'SHORT'
      ? 'E028: no reliable squeeze after short builds. Not a direction call.'
      : 'E028: next-day moves after long builds have been about 10% bigger than after the same rise without one. Not a direction call.'
  ];
  return { title, message: lines.join('\n') };
}

export function formatUnwind(u) {
  const title = `${short(u.sym)}: ${u.side === 'SHORT' ? 'short squeeze' : 'long flush'} under way`;
  const lines = [
    `Since the ${u.side === 'SHORT' ? 'short' : 'long'} build at ${hhmm(u.t0)} UTC ${iso(u.t0).slice(5, 10)}: open interest ${pct(u.oi_off_high)} off its high, price ${pct(u.move)} (${fmtPrice(u.p0)} to ${fmtPrice(u.price)}).`,
    u.side === 'SHORT'
      ? 'E028: no follow-through either way over the next 4-24h on average. Not a direction call.'
      : 'E028: a small bounce over the next 4h on average (0.2%, weaker since 2025). Not a direction call.'
  ];
  return { title, message: lines.join('\n') };
}

// ---- The accounts push's own record (L46 (d)) --------------------------------------------------------------------
export const ACCOUNTS_LOG_START = '2026-12';
const ACCOUNTS_LOG_MAX = 100;

/** Pushed accounts extremes from the monthly event ledgers (the first run after deploy only). */
export function seedAccountsLog(dir, now) {
  const out = [];
  for (let m = ACCOUNTS_LOG_START; m <= iso(now).slice(0, 7); m = iso(Date.parse(`${m}-01T00:00:00Z`) + 32 * 86_400_000).slice(0, 7)) {
    const f = join(dir, `events-${m}.ndjson`);
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      let e; try { e = line ? JSON.parse(line) : null; } catch { e = null; }
      if (e?.kind === 'accounts' && e.pushed && finite(e.t) && finite(e.price)) out.push({ sym: e.sym, zone: e.zone, t: e.t, price: e.price, p24: null });
    }
  }
  return out.slice(-ACCOUNTS_LOG_MAX);
}

/** Price 24 h after the signal snapshot, before delivery lag is considered: the open of the hourly candle that starts then. Unscored rows wait for the next run. */
export async function scoreAccountsLog(entries, fetchJson, now) {
  for (const e of entries) {
    if (finite(e.p24) || now < e.t + 25 * HOUR) continue;
    try {
      const k = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${e.sym}&interval=1h&startTime=${e.t + 24 * HOUR}&limit=1`);
      const row = Array.isArray(k) ? k.find((r) => Number(r[0]) === e.t + 24 * HOUR) : null;
      if (row && num(row[1]) > 0) e.p24 = num(row[1]);
    } catch { /* next run */ }
  }
  return entries;
}

export function accountsRecord(entries) {
  const scored = (entries || []).filter((e) => finite(e.p24) && e.price > 0);
  const against = (e) => (e.zone === 'HIGH' ? e.p24 < e.price : e.p24 > e.price);
  return { n: scored.length, against: scored.filter(against).length, since: scored.length ? iso(scored[0].t).slice(0, 10) : null,
    recent: scored.slice(-3).map((e) => `${short(e.sym)} ${iso(e.t).slice(5, 10)} ${e.zone === 'HIGH' ? 'long' : 'short'} ${pctRaw(e.p24 / e.price - 1)}`) };
}

export function accountsRecordLine(r) {
  if (!r.n) return 'No scored alerts yet. Measurement starts at the hourly snapshot.';
  return `Since ${r.since}, price was against the crowd 24 h after the hourly snapshot in ${r.against} of ${r.n} (${r.recent.join(', ')})${r.n < 10 ? ', too few to judge' : ''}.`;
}

export function formatAccounts(a, cfg, record = null) {
  const c = cfg.coins[a.sym] || {};
  const lean = a.zone === 'HIGH' ? 'long' : 'short';
  const high = a.zone === 'HIGH', recV = high ? c.ls_max : c.ls_min, recT = (high ? c.ls_max_t : c.ls_min_t) || '';
  const beyond = finite(recV) && (high ? a.ratio > recV : a.ratio < recV);
  const rec = !finite(recV) ? '' : beyond ? `, beyond the ${high ? 'record' : 'record low'} of ${recV.toFixed(2)} on ${recT.slice(0, 10)}` : `, ${high ? 'record' : 'record low'} ${recV.toFixed(2)} on ${recT.slice(0, 10)}`;
  const mi = Array.isArray(cfg.ls_levels) ? cfg.ls_levels.indexOf(0.5) : -1;
  const med = Array.isArray(c.ls_q) && mi >= 0 ? Math.exp(c.ls_q[mi]) : null;
  const lines = [
    `Binance accounts on ${short(a.sym)} perpetuals: ${a.ratio.toFixed(2)} long for every short, ${rankText(a.q)} of hours since ${since(c)} (typical ${finite(med) ? med.toFixed(2) : 'n/a'}${rec}).`,
    `By position size, the top 20% of accounts by margin: ${finite(a.top_pos_ls) ? `${a.top_pos_ls.toFixed(2)} long per short` : 'n/a'}. Price ${pct(a.r24)} over 24h (now ${fmtPrice(a.price)}).`,
    ...(record ? [accountsRecordLine(record)] : []),
    `This counts accounts, not money: many small accounts lean ${lean}. Not a direction call.`
  ];
  return { title: `${short(a.sym)}: accounts unusually ${lean} (${a.ratio.toFixed(2)} long per short)`, message: lines.join('\n') };
}

export function formatDigest(states, breadth, cfg) {
  const ok = states.filter((s) => !s.error), by = new Map(ok.map((s) => [s.sym, s]));
  const row = (sym, w) => { const s = by.get(sym); return `${short(sym)} OI ${pct(s[`b${w}`])} / px ${pct(s[`r${w}`])}`; };
  const n24s = breadth[24].SHORT.length, n24l = breadth[24].LONG.length;
  const lines = [];
  for (const [side, label] of [['SHORT', 'Shorts building'], ['LONG', 'Longs building']]) {
    const s24 = breadth[24][side], s72only = breadth[72][side].filter((x) => !s24.includes(x));
    lines.push(`${label} (24h): ${s24.length ? s24.map((x) => row(x, 24)).join('; ') : 'none'}.`);
    if (s72only.length) lines.push(`${label} (72h only): ${s72only.map((x) => row(x, 72)).join('; ')}.`);
  }
  const tracked = TRACKED.filter((x) => by.has(x)).map((x) => { const s = by.get(x); return `${short(x)} ${pct(s.b24)}/${pct(s.r24)}${s.side24 ? ` ${s.side24.toLowerCase()} build` : ''}`; });
  lines.push(`Tracked (OI/price 24h): ${tracked.join(', ')}.`);
  const acc = TRACKED.filter((x) => by.has(x) && finite(by.get(x).glob_ls)).map((x) => { const s = by.get(x); return `${short(x)} ${s.glob_ls.toFixed(2)} (${rankText(s.ls_q)})`; });
  if (acc.length) lines.push(`Accounts long per short, rank in each coin's history: ${acc.join(', ')}.`);
  lines.push(`${ok.length} coins checked. Positioning describes risk, not direction (E028).`);
  const ext = PROTOCOL.account_ratio.coins.filter((x) => by.has(x) && finite(by.get(x).ls_q) && (by.get(x).ls_q >= 1 - PROTOCOL.account_ratio.extreme || by.get(x).ls_q <= PROTOCOL.account_ratio.extreme));
  return { title: `Positioning digest: ${n24s} short build${n24s === 1 ? '' : 's'}, ${n24l} long${ext.length ? `; accounts extreme: ${ext.map(short).join(', ')}` : ''}`, message: lines.join('\n') };
}

function monthFile(dir, kind, ms) { return join(dir, `${kind}-${iso(ms).slice(0, 7)}.ndjson`); }
function loadMem(dir) {
  const p = join(dir, 'state.json');
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; }
}
function saveMem(dir, mem) {
  const p = join(dir, 'state.json'), tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(mem)); renameSync(tmp, p);
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

export async function runWatch({ fetchJson, post, dataDir, now = Date.now(), pushMode = 'tracked', builds = true, dailyDigest = true, cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')), log = console.log, maCross = true, swing = maCross, cycle = maCross, story = cycle, marketLogDir = process.env.MARKET_LOG_DIR || '/var/lib/fcs-market-log' }) {
  mkdirSync(dataDir, { recursive: true });
  const started = Date.now();
  const venueContext = async (endpoint) => {
    try { return await fetchJson(`${FAPI}/fapi/v1/${endpoint}`); }
    catch (e) { log(`positioning-watch ${endpoint}: ${e.message || e}`); return null; }
  };
  const premAll = await venueContext('premiumIndex');
  const prem = new Map((Array.isArray(premAll) ? premAll : []).map((x) => [x.symbol, x]));
  const finfo = await venueContext('fundingInfo');
  const fhours = new Map((Array.isArray(finfo) ? finfo : []).map((x) => [x.symbol, num(x.fundingIntervalHours)]));
  let btcHourly = Promise.resolve([]);
  const syms = Object.keys(cfg.coins).sort();
  const states = await pool(syms, CONCURRENCY, async (sym) => {
    if (Date.now() - started > MAX_RUN_MS) return { sym, error: 'run deadline' };
    try {
      // Price and OI are required; the account feeds are context, and a failure there must not drop the build (Codex E028 review).
      const missing = [];
      const optional = async (label, url) => {
        try { const r = await fetchJson(url); if (Array.isArray(r) && r.length) return r; } catch { /* recorded below */ }
        missing.push(label); return null;
      };
      const hourlyCandles = Promise.resolve(fetchJson(`${FAPI}/fapi/v1/klines?symbol=${sym}&interval=1h&limit=200`));
      if (sym === 'BTCUSDT') btcHourly = hourlyCandles.catch(() => []);
      const [oiRows, klineRows, lsRows, topRows] = await Promise.all([
        fetchJson(`${FAPI}/futures/data/openInterestHist?symbol=${sym}&period=1h&limit=80`),
        hourlyCandles,
        optional('account_ratio', `${FAPI}/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=1h&limit=1`),
        PROTOCOL.account_ratio.coins.includes(sym) ? optional('top_positions', `${FAPI}/futures/data/topLongShortPositionRatio?symbol=${sym}&period=1h&limit=1`) : null
      ]);
      const st = coinState({ sym, oiRows, klineRows, prem: prem.get(sym), ls: Array.isArray(lsRows) ? lsRows.at(-1) : null, topPos: Array.isArray(topRows) ? topRows.at(-1) : null, fundingHours: Array.isArray(finfo) ? (fhours.get(sym) || 8) : null, cfg, now });
      return missing.length && !st.error ? { ...st, missing: missing.sort() } : st;
    } catch (e) {
      return { sym, error: String(e?.message || e).slice(0, 120) };
    }
  });
  const mem = loadMem(dataDir);
  const { events, unwinds, accounts, mem: next, breadth } = detect(states, mem, cfg);
  // the accounts pushes' own record: seeded once from the event ledgers, scored 24 h from the hourly snapshot
  next.accountsLog = Array.isArray(mem.accountsLog) ? mem.accountsLog : seedAccountsLog(dataDir, now);
  await scoreAccountsLog(next.accountsLog, fetchJson, now);   // fetches only for pushes now 25 h old and unscored
  const accRecord = accountsRecord(next.accountsLog);
  // 50/200-day crosses for the tracked coins and the total market, once per new UTC daily close (Kwame, 2026-12-03).
  let crosses = [];
  next.ma = mem.ma || {};
  // the cross and swing checks read the same daily candles: one request per URL per run
  const daily = new Map();
  const fetchDaily = (url) => { if (!daily.has(url)) daily.set(url, fetchJson(url)); return daily.get(url); };
  if (maCross) {
    try {
      const r = await maCrossCheck({ fetchJson: fetchDaily, prev: next.ma, now, syms: TRACKED });
      next.ma = r.ma; crosses = r.events;
      if (r.errors.length) log(`ma-cross: ${r.errors.slice(0, 4).join('; ')}`);
    } catch (e) { log(`ma-cross failed: ${e?.message || e}`); }
  }
  // 15% swing turns, same daily step (L33, Kwame 2026-12-06): a push when a coin's falling or rising phase is confirmed.
  let swings = [];
  next.swing = mem.swing || {};
  if (swing) {
    try {
      const r = await swingCheck({ fetchJson: fetchDaily, prev: next.swing, now, syms: SWING_SYMS });
      next.swing = r.swing; swings = r.events;
      if (r.errors.length) log(`swing-turns: ${r.errors.slice(0, 4).join('; ')}`);
    } catch (e) { log(`swing-turns failed: ${e?.message || e}`); }
  }
  // Long cycle, same daily step and the same daily candles (Kwame, 2026-12-06): markers crossed, and the Monday card.
  let cycles = [], cycleCard = null;
  next.cycle = mem.cycle || {};
  if (cycle) {
    try {
      const r = await cycleCheck({ fetchJson: fetchDaily, prev: next.cycle, now });
      next.cycle = r.cycle; cycleCard = r.card;
      const snap = next.cycle.BTCUSDT?.snap, previousHourly = mem.cycle?.btcHourly;
      cycles = r.events.filter(e => !(e.type === 'oneThird' && previousHourly?.topDate === snap?.topDate && previousHourly?.[e.stage]));
      const hourly = btcThirdHourly(await btcHourly, snap, previousHourly, now);
      next.cycle.btcHourly = hourly.mem;
      cycles.push(...hourly.events);
      if (r.errors.length) log(`cycle-watch: ${r.errors.slice(0, 4).join('; ')}`);
    } catch (e) { log(`cycle-watch failed: ${e?.message || e}`); }
  }
  // Bitcoin's story in short sentences (lab E051, L40; Codex's wording review): once per new daily close and on the first
  // run, from the same cached daily candles; pushed on the first run, when the headline changes, and on Mondays, at most 2 a day.
  let storyRes = null;
  next.story = mem.story || null;
  if (story && (!mem.story?.date || mem.story.date < new Date(now - 86_400_000).toISOString().slice(0, 10))) {
    try {
      const daily = await binanceDaily(fetchDaily, 'BTCUSDT', now);
      storyRes = storyStep({ prev: mem.story || null, daily, snap: next.cycle?.BTCUSDT?.snap, swing: next.swing?.BTCUSDT,
        hourly: await btcHourly, dvol: latestDvol(marketLogDir, now), now });
      next.story = storyRes.story;
    } catch (e) { log(`market-story failed: ${e?.message || e}`); }
  }
  const pushable = (sym) => builds && (pushMode === 'all' || (pushMode === 'tracked' && TRACKED.includes(sym)));
  const toPush = [
    ...events.filter((e) => e.window === 24 && pushable(e.sym)).map((e) => ({ e, n: formatBuild(e, cfg) })),
    ...unwinds.filter((u, i, all) => pushable(u.sym) && all.findIndex((v) => v.sym === u.sym && v.side === u.side && v.t === u.t) === i).map((u) => ({ e: u, n: formatUnwind(u) })),
    ...accounts.filter((a) => pushable(a.sym)).map((a) => ({ e: a, n: formatAccounts(a, cfg, accRecord) }))
  ];   // overlapping builds can unwind in the same hour: one push
  const pushed = [];
  // Notes whose delivery failed are retried on later runs for PENDING_MAX_MS, then dropped (still in the events ledger).
  // Each carries its kind, so a note saved before its alert was muted is dropped, not delivered late (push-policy.js).
  const allowed = { build: builds, cross: maCross, swing, cycle, story, digest: dailyDigest };
  const pending = (mem.pending || []).filter((p) => now - p.created < PENDING_MAX_MS && allowed[p.kind] !== false);
  const failed = post && pushMode !== 'off' ? [] : [...pending];
  const send = async (n) => { try { await post(n); return true; } catch (e) { log(`push failed: ${e?.message || e}`); return false; } };
  if (post && pushMode !== 'off') {
    for (const p of pending) if (!(await send({ title: p.title, message: p.message }))) failed.push(p);
  }
  if (toPush.length && post) {
    const n = toPush.length === 1 ? toPush[0].n
      : { title: `Positioning: ${toPush.map((x) => x.n.title).join(' | ')}`.slice(0, 180), message: toPush.map((x) => `${x.n.title}\n${x.n.message}`).join('\n\n') };
    if (await send(n)) pushed.push(...toPush.map((x) => x.e));
    else failed.push({ title: n.title, message: `${n.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'build', created: now });
  }
  // a cross is its own push (fact wording, with the tested record); retried like the others if delivery fails
  if (crosses.length && post && pushMode !== 'off') {
    const n = formatCrosses(crosses, next.ma);
    if (await send(n)) pushed.push(...crosses);
    else failed.push({ title: n.title, message: `${n.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'cross', created: now });
  }
  // a swing turn is its own push too (a description of the trend, with the tested record)
  if (swings.length && post && pushMode !== 'off') {
    const n = formatSwings(swings, next.swing);
    if (await send(n)) pushed.push(...swings);
    else failed.push({ title: n.title, message: `${n.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'swing', created: now });
  }
  // long-cycle markers, then the Monday card; each its own push, retried like the others
  if (cycles.length && post && pushMode !== 'off') {
    const n = formatCycleEvents(cycles);
    if (await send(n)) pushed.push(...cycles);
    else failed.push({ title: n.title, message: `${n.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'cycle', created: now });
  }
  if (cycleCard && post && pushMode !== 'off') {
    if (!(await send(cycleCard))) failed.push({ title: cycleCard.title, message: `${cycleCard.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'cycle', created: now });
  }
  // the story: its state is already saved above, so a failed send is retried from pending, never re-composed into a second push
  if (storyRes?.card) {
    const sent = storyRes.push && post && pushMode !== 'off' ? await send({ title: storyRes.card.title, message: storyRes.card.message }) : false;
    if (storyRes.push && post && pushMode !== 'off' && !sent) failed.push({ title: storyRes.card.title, message: `${storyRes.card.message}\n(Delayed: first attempt ${iso(now).slice(11, 16)} UTC failed.)`, kind: 'story', created: now });
    appendFileSync(monthFile(dataDir, 'story', now), JSON.stringify({ run_at: iso(now), key: storyRes.card.key, title: storyRes.card.title, message: storyRes.card.message, push: storyRes.push, sent }) + '\n');
  }
  // daily digest: first run of each UTC day, only when something is building
  let digest = null;
  const today = iso(now).slice(0, 10);
  if (next.digestDate !== today) {
    next.digestDate = today;
    const AR = PROTOCOL.account_ratio;
    const extreme = states.some((s) => !s.error && AR.coins.includes(s.sym) && finite(s.ls_q) && (s.ls_q >= 1 - AR.extreme || s.ls_q <= AR.extreme));
    const any = breadth[24].SHORT.length + breadth[24].LONG.length + breadth[72].SHORT.length + breadth[72].LONG.length + (extreme ? 1 : 0);
    if (any && dailyDigest && post && pushMode !== 'off') {
      digest = formatDigest(states, breadth, cfg);
      if (!(await send(digest))) { failed.push({ title: digest.title, message: digest.message, kind: 'digest', created: now }); digest = { ...digest, error: true }; }
    }
  }
  const runAt = iso(now);
  const pushedSet = new Set(pushed);
  for (const x of [...events, ...unwinds, ...accounts, ...crosses, ...swings, ...cycles]) {
    appendFileSync(monthFile(dataDir, 'events', now), JSON.stringify({ run_at: runAt, protocol: PROTOCOL.id, ...x, t_iso: iso(x.t), tracked: TRACKED.includes(x.sym), pushed: pushedSet.has(x) }) + '\n');
  }
  for (const a of accounts) if (pushedSet.has(a)) next.accountsLog.push({ sym: a.sym, zone: a.zone, t: a.t, price: a.price, p24: null });
  next.accountsLog = next.accountsLog.slice(-ACCOUNTS_LOG_MAX);
  next.pending = failed.slice(-PENDING_MAX);
  const compact = states.map((s) => (s.error ? { sym: s.sym, error: s.error }
    : { sym: s.sym, T: s.T, oi: s.oi, price: s.price, sd: s.sd, b24: s.b24, b72: s.b72, r24: s.r24, r72: s.r72, q24: s.q24, q72: s.q72, s24: s.side24, s72: s.side72, funding: s.funding, premium: s.premium, ls: s.glob_ls, lsq: s.ls_q, top_ls: s.top_pos_ls, ...(s.missing ? { missing: s.missing } : {}), ...(s.stale ? { stale: true } : {}) }));
  appendFileSync(monthFile(dataDir, 'states', now), JSON.stringify({ run_at: runAt, protocol: PROTOCOL.id, config_window_end: cfg.quantile_window_end, coins: compact, breadth: { 24: { SHORT: breadth[24].SHORT, LONG: breadth[24].LONG }, 72: { SHORT: breadth[72].SHORT, LONG: breadth[72].LONG } }, digest: digest ? digest.title : null }) + '\n');
  saveMem(dataDir, next);
  const errs = states.filter((s) => s.error);
  log(`positioning-watch ${runAt}: ${states.length - errs.length}/${states.length} coins, builds ${events.length}, unwinds ${unwinds.length}, account extremes ${accounts.length}${crosses.length ? `, MA crosses ${crosses.map((c) => `${short(c.sym)} ${c.type}`).join(' ')}` : ''}${swings.length ? `, swing turns ${swings.map((x) => `${short(x.sym)} ${x.phase}`).join(' ')}` : ''}${cycles.length ? `, long-cycle ${cycles.map((x) => `${short(x.sym)} ${x.type}`).join(' ')}` : ''}${cycleCard ? ', cycle card' : ''}${storyRes?.card ? `, story ${storyRes.push || 'unchanged'}` : ''}, pushed ${pushed.length}${digest ? ', digest' : ''}${next.pending.length ? `, pending ${next.pending.length}` : ''}${states.some((s) => s.missing) ? `, context missing: ${states.filter((s) => s.missing).map((s) => short(s.sym)).join(' ')}` : ''}${errs.length ? `, errors: ${errs.slice(0, 5).map((s) => `${s.sym} ${s.error}`).join('; ')}` : ''}`);
  return { states, events, unwinds, accounts, crosses, swings, cycles, cycleCard, story: storyRes, pushed, digest, breadth };
}

async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-positioning-watch/1' } });
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  return null;
}

function ntfyPoster(topic) {
  return async ({ title, message }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: message, signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: 'bar_chart' }
      });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    } finally { clearTimeout(t); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dataDir = process.env.POSITIONING_DATA_DIR || '/var/lib/fcs-positioning';
  const pushMode = ['tracked', 'all', 'off'].includes(process.env.POSITIONING_PUSH) ? process.env.POSITIONING_PUSH : 'tracked';
  const topic = process.env.NTFY_TOPIC;
  runWatch({ fetchJson: fetchJsonLive, post: pushMode !== 'off' && topic ? ntfyPoster(topic) : null, dataDir, pushMode,
    builds: phoneOn('positioning-builds'), dailyDigest: phoneOn('positioning-digest') })
    .then(() => process.exit(0))
    .catch((e) => { console.error(`positioning-watch failed: ${e?.stack || e}`); process.exit(1); });
}
