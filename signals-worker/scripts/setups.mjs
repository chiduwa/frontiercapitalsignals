// Setups building: which bullish chart setups are in progress on daily closes, and the prices that move them to the next stage.
// One section of the daily price-levels card (levels-watch.mjs). Display only: no push of its own, no D1, no orders.
//
// Kwame, 2026-12-19: "can we look at what i/we call setup. like a bullish setup is building (have the ability to identify
// such patterns early) and the resistance level to expect".
//
// Evidence (forecasting lab E063, reviewed by Codex the same day): 0 of 11 setups beat similar coins over 14 days, and 0 of
// 8 setup targets turned price more often than nearby prices. A setup here is a map (what confirms it, completes it, ends
// it), never a forecast. The chance by distance alone is kept in the research ledger and is not shown.
//
// Kwame, 2026-12-21: "for the setups, create it like how you did with the first time ... gave me the stage, next, etc, with a
// brief explanation of the stages. put that on the site and in the alerts." setupRows() is that table, one source for both. The
// chance beside a step is the chance price TRADES there in 24 hours (the expected move), checked beside open setups in lab E066 on the
// curves in use. Not the chance it closes there.
//
// Rules are E063's, on UTC daily closes only:
//  - swings: a low is confirmed by the first close 10% above it, a high by the first close 10% below it;
//  - double bottom: two lows within 3%, 10+ days apart. higher low: the second low at least 1% above the first;
//  - stages: shape (the second low is still running), early (a close 5% above it), low confirmed (10%), complete (a close
//    above the high between the two lows, within 60 days and before another swing high is confirmed);
//  - tight base: the 30-day close range is in the bottom 20% of the coin's own history; it completes on a close above the
//    range with turnover at least 1.5x the 30-day median.
// Everything is recomputed from the bars each day, so a missed run loses nothing and the record cannot drift from the rules.
const DAY = 86_400_000;
const finite = Number.isFinite;

export const SETUPS = Object.freeze({
  id: 'setups-v1', theta: 0.10, early: 0.05, dblTol: 0.03, dblDays: 10, hlMin: 1.01, window: 60,
  baseDays: 30, baseQ: 0.2, baseMinHist: 90, baseVol: 1.5, showDays: 7, highDays: 365, minBars: 120,
  since: '2026-12-19'                         // first daily close scored in the live record
});
// The 8 tracked coins, NEAR and the rest of the top 10 (E063's list). HYPE is not on Binance spot.
export const SETUP_COINS = Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'HYPE', 'NEAR', 'BNB', 'TRX', 'ZEC', 'DOGE', 'LINK']);
export const sourceOf = (coin) => (coin === 'HYPE' ? 'binance-perp' : 'binance-spot');

const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// E062 common.py zigzag, close for close. Pivots: { i, kind, ci (confirmed at), p }.
export function swingPivots(c, theta = SETUPS.theta) {
  const piv = []; let state = 0, hi = 0, lo = 0;
  const add = (i, kind, ci) => piv.push({ i, kind, ci, p: c[i] });
  for (let t = 1; t < c.length; t++) {
    if (state === 0) {
      if (c[t] > c[hi]) hi = t;
      if (c[t] < c[lo]) lo = t;
      if (c[t] >= c[lo] * (1 + theta) && lo < t) { add(lo, 'L', t); state = 1; hi = t; }
      else if (c[t] <= c[hi] * (1 - theta) && hi < t) { add(hi, 'H', t); state = -1; lo = t; }
    } else if (state === 1) {
      if (c[t] > c[hi]) hi = t;
      if (c[t] <= c[hi] * (1 - theta)) { add(hi, 'H', t); state = -1; lo = t; }
    } else {
      if (c[t] < c[lo]) lo = t;
      if (c[t] >= c[lo] * (1 + theta)) { add(lo, 'L', t); state = 1; hi = t; }
    }
  }
  return { piv, state };
}

function kindOf(L1, i1, L2, i2) {
  if (Math.abs(L2 / L1 - 1) <= SETUPS.dblTol && i2 - i1 >= SETUPS.dblDays) return 'double bottom';
  return L2 >= SETUPS.hlMin * L1 ? 'higher low' : null;
}

// First close above the neckline inside the window that starts at the second low's confirmation.
function completion(c, ci, neck, nextConf = Infinity) {
  for (let t = ci; t < c.length && t <= ci + SETUPS.window && t < nextConf; t++) if (c[t] > neck) return t;
  return null;
}

function describe(c, kind, a, h, i2, confirmed, complete) {
  const low = c[i2], fail = kind === 'double bottom' ? Math.min(a.p, low) : low;
  let early = null;
  for (let t = i2 + 1; t < c.length; t++) if (c[t] >= low * (1 + SETUPS.early)) { early = t; break; }
  const stage = complete != null ? 'complete' : confirmed != null ? 'low confirmed' : early != null ? 'early' : 'shape';
  return { kind, stage, first: { i: a.i, p: a.p }, second: { i: i2, p: low }, neck: h.p, neckI: h.i, fail,
    earlyAt: low * (1 + SETUPS.early), confirmAt: low * (1 + SETUPS.theta), measured: h.p + (h.p - fail), early, confirmed, complete };
}

// The swing structure in progress at the last close, or null. Uses only closes up to the end of the array.
export function structureAt(c) {
  const { piv, state } = swingPivots(c), n = c.length;
  if (state === -1 && piv.length >= 2 && piv.at(-2).kind === 'L') {
    const a = piv.at(-2), h = piv.at(-1);
    let j = h.i; for (let t = h.i; t < n; t++) if (c[t] < c[j]) j = t;
    const kind = kindOf(a.p, a.i, c[j], j); if (!kind) return null;
    const s = describe(c, kind, a, h, j, null, null);
    return kind === 'higher low' && s.stage === 'shape' ? null : s;       // any dip above the last low is a "shape": wait for the 5%
  }
  if (state === 1 && piv.length >= 3) {
    const [a, h, b] = piv.slice(-3), kind = kindOf(a.p, a.i, b.p, b.i); if (!kind) return null;
    const done = completion(c, b.ci, h.p);
    if (done != null ? n - 1 - done > SETUPS.showDays : n - 1 - b.ci > SETUPS.window) return null;
    return describe(c, kind, a, h, b.i, b.ci, done);
  }
  return null;
}

// How yesterday's unfinished structure ended, if today's close ended it.
export function endedToday(c) {
  const y = structureAt(c.slice(0, -1)); if (!y || y.stage === 'complete') return null;
  const now = structureAt(c), last = c.at(-1);
  if (last < y.fail) return { ...y, why: 'failed' };
  if (now && sameSetup(y, now)) return null;
  return { ...y, why: y.confirmed != null && c.length - 1 - y.confirmed > SETUPS.window ? 'expired' : 'replaced' };
}

function quantile(xs, q) {                                              // pandas linear interpolation
  const s = [...xs].sort((a, b) => a - b), k = (s.length - 1) * q, i = Math.floor(k);
  return i + 1 < s.length ? s[i] + (s[i + 1] - s[i]) * (k - i) : s[i];
}
const median = (xs) => quantile(xs, 0.5);

// Tight base: the 30 closes ending at index e (inclusive), judged against every earlier 30-day range.
function baseAt(c, qv, e, ranges) {
  const N = SETUPS.baseDays; if (e - N + 1 < 0) return null;
  const hist = ranges.slice(0, e).filter(finite);
  if (hist.length < SETUPS.baseMinHist || !(ranges[e] <= quantile(hist, SETUPS.baseQ))) return null;
  const w = c.slice(e - N + 1, e + 1), hi = Math.max(...w);
  return { hi, lo: Math.min(...w), range: ranges[e], turnover: SETUPS.baseVol * median(qv.slice(e - N + 1, e + 1)), measured: hi * (1 + ranges[e]) };
}
export function tightBase(c, qv) {
  const N = SETUPS.baseDays, n = c.length, ranges = new Array(n).fill(NaN);
  // E063 lets a 30-day window miss 10% of its days, which at the start of a coin's history means 27 closes are enough
  for (let t = Math.ceil(0.9 * N) - 1; t < n; t++) { const w = c.slice(Math.max(0, t - N + 1), t + 1); ranges[t] = Math.max(...w) / Math.min(...w) - 1; }
  for (let t = n - 1; t >= Math.max(N, n - SETUPS.showDays); t--) {      // a breakout in the last week is shown before a new base
    const b = baseAt(c, qv, t - 1, ranges);
    if (b && c[t] > b.hi && qv[t] >= b.turnover) return { ...b, broke: t };
  }
  const b = baseAt(c, qv, n - 1, ranges);
  return b ? { ...b, broke: null } : null;
}

// Confirmed swing highs of the past year above a price, nearest first.
export function highsAbove(c, price) {
  const n = c.length;
  return swingPivots(c).piv.filter((x) => x.kind === 'H' && n - 1 - x.i <= SETUPS.highDays && x.p > price).sort((a, b) => a.p - b.p);
}

const sameSetup = (a, b) => !!b && a.first.i === b.first.i && a.neckI === b.neckI;

// bars: [{ t, c, qv }] closed UTC days, oldest first, no gaps.
export function readCoin(coin, bars) {
  const c = bars.map((b) => b.c), qv = bars.map((b) => b.qv), day = (i) => (i == null ? null : isoDay(bars[i].t));
  const s = structureAt(c), e = endedToday(c), b = tightBase(c, qv), close = c.at(-1);
  const dated = (x) => x && { ...x, first: { ...x.first, day: day(x.first.i) }, second: { ...x.second, day: day(x.second.i) }, neckDay: day(x.neckI),
    early: day(x.early), confirmed: day(x.confirmed), complete: day(x.complete) };
  const next = (from) => { const h = highsAbove(c, Math.max(close, from))[0]; return h ? { p: h.p, day: day(h.i) } : null; };
  return { coin, source: sourceOf(coin), lastClose: isoDay(bars.at(-1).t), close, swingHigh: next(0),
    structure: s && { ...dated(s), isNew: s.stage === 'shape' && !sameSetup(s, structureAt(c.slice(0, -1))), next: next(s.neck), distance: s.stage === 'complete' ? 1 : Math.log(close / s.fail) / Math.log(s.neck / s.fail) },
    ended: dated(e), base: b && { ...b, broke: day(b.broke), next: next(b.hi) } };
}

// Live record: every double bottom whose second low was confirmed on or after SETUPS.since.
export function setupRecord(barsBy) {
  const r = { since: SETUPS.since, confirmed: 0, complete: 0, ended: 0, open: 0, scored7: 0, up7: 0 };
  for (const bars of Object.values(barsBy)) {
    const c = bars.map((b) => b.c), { piv } = swingPivots(c), n = c.length;
    for (let k = 2; k < piv.length; k++) {
      const [a, h, b] = [piv[k - 2], piv[k - 1], piv[k]];
      if (b.kind !== 'L' || kindOf(a.p, a.i, b.p, b.i) !== 'double bottom' || isoDay(bars[b.ci].t) < SETUPS.since) continue;
      r.confirmed++;
      const nextConf = piv[k + 1] ? piv[k + 1].ci : Infinity, done = completion(c, b.ci, h.p, nextConf);
      if (done == null) { if (n - 1 > b.ci + SETUPS.window || nextConf < n) r.ended++; else r.open++; continue; }
      r.complete++;
      if (done + 7 < n) { r.scored7++; if (c[done + 7] > c[done]) r.up7++; }
    }
  }
  return r;
}

// ---- wording ----------------------------------------------------------------------------------------

const usd = (x) => (x >= 1e9 ? `$${(x / 1e9).toFixed(1)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}K`);

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const shortDay = (d) => `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}`;
const RANK = { complete: 0, 'low confirmed': 1, early: 2, shape: 3, base: 4, ended: 5 };

// One row per thing in progress: { coin, stage, kind, isNew, day, steps: [{ name, price }], ends, turnover, why }.
// `steps` are daily closes still to come. isNew = the stage was reached at the last close.
export function setupRows(reads) {
  const rows = [];
  for (const r of reads) {
    const s = r.structure, b = r.base, e = r.ended;
    if (s) {
      const steps = [], done = s.stage === 'complete', past = done && [s.next, { p: s.measured, target: true }].filter((x) => x && x.p > r.close).sort((x, y) => x.p - y.p)[0];
      if (s.stage === 'shape') steps.push({ name: 'early', price: s.earlyAt });
      // a neckline under the 10% price is passed by the same close that confirms the low
      if (s.stage === 'shape' || (s.stage === 'early' && s.confirmAt < s.neck)) steps.push({ name: 'low confirmed', price: s.confirmAt });
      if (s.stage === 'low confirmed') steps.push({ name: 'complete', price: s.neck });
      else if (!done && !(s.stage === 'shape' && s.neck <= s.confirmAt)) steps.push({ name: 'complete', price: Math.max(s.neck, s.confirmAt) });
      if (past) steps.push({ name: past.target ? 'measured move' : 'past high', price: past.p });
      const day = { early: s.early, 'low confirmed': s.confirmed, complete: s.complete }[s.stage] || null;
      rows.push({ coin: r.coin, stage: s.stage, kind: s.kind, isNew: s.stage === 'shape' ? s.isNew === true : day === r.lastClose, day, steps, ends: done ? null : s.fail });
    }
    if (b) rows.push(b.broke ? { coin: r.coin, stage: 'complete', kind: 'tight base', isNew: b.broke === r.lastClose, day: b.broke, steps: b.next ? [{ name: 'past high', price: b.next.p }] : [], ends: null }
      : { coin: r.coin, stage: 'base', kind: 'tight base', isNew: false, day: null, steps: [{ name: 'complete', price: b.hi }], ends: null, turnover: b.turnover });
    if (e) rows.push({ coin: r.coin, stage: 'ended', kind: e.kind, isNew: true, day: r.lastClose, steps: [], ends: e.fail, why: e.why });
  }
  return rows.sort((x, y) => RANK[x.stage] - RANK[y.stage]);
}

// The stages, in the words used on the phone and the site (worker.js TM_STAGES repeats them; test-dashboard.mjs compares the two).
export const STAGES = Object.freeze([
  ['Shape', 'a second low is forming near or above the first.'],
  ['Early', 'a daily close 5% above that low.'],
  ['Low confirmed', 'a daily close 10% above it.'],
  ['Complete', 'a daily close above the high between the two lows.'],
  ['Tight base', '30 quiet days in a narrow range. Completes on a close above it with heavy volume.'],
  ['Ends', 'a daily close below the lows, or no finish in 60 days.']
].map(Object.freeze));
export const sayChance = (p) => (!finite(p) ? '' : p < 0.01 ? 'under 1%' : p > 0.99 ? 'about 99%' : `${Math.round(100 * p)}%`);

// chanceOf(coin, price) -> chance price trades there in the next 24 hours, or NaN when unknown (then no number is shown).
export function setupLines(rows, fmt, chanceOf = () => NaN) {
  // no number on a mark beyond a completed setup: those were reached more often than the curve says (lab E066, 14 and 19% over)
  const at = (r, x) => { const p = r.stage === 'complete' ? '' : sayChance(chanceOf(r.coin, x.price)); return `${fmt(x.price)}${p ? ` (${p})` : ''}`; };
  return rows.map((r) => {
    if (r.stage === 'ended') return `${r.coin} ended: ${r.why === 'failed' ? `closed below ${fmt(r.ends)}` : r.why === 'expired' ? 'not finished in 60 days' : 'a new swing formed first'}.`;
    if (r.stage === 'base') return `${r.coin} tight base. Completes above ${at(r, r.steps[0])} with ${usd(r.turnover)}+ traded that day.`;
    if (r.stage === 'complete') return `${r.coin} ${r.kind === 'tight base' ? 'tight base ' : ''}complete ${r.isNew ? '(new)' : `since ${shortDay(r.day)}`}.` +
      (r.steps[0] ? ` Next ${r.steps[0].name} ${at(r, r.steps[0])}.` : '');
    const say = { early: 'early at', 'low confirmed': 'low confirmed at', complete: 'completes above' };
    const t = r.steps.map((x) => `${say[x.name]} ${at(r, x)}`).join(', ');
    return `${r.coin} ${r.stage}${r.isNew ? ' (new)' : ''}. ${t[0].toUpperCase()}${t.slice(1)}. Ends below ${fmt(r.ends)}.`;
  });
}

// ---- data -------------------------------------------------------------------------------------------

const kl = (x) => ({ t: +x[0], c: +x[4], qv: +x[7], T: +x[6] });

// Every closed daily bar since listing: the tight-base rule compares against the coin's whole history.
// hyperliquid: used for a perpetual when Binance futures refuses the caller (GitHub's runners), over the same dates.
export async function loadBars(coin, fetchJson, now, { hyperliquid = null } = {}) {
  const perp = sourceOf(coin) === 'binance-perp', base = perp ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://data-api.binance.vision/api/v3/klines';
  let all = [], end = '';
  try {
    for (let page = 0; page < 8; page++) {
      const k = (await fetchJson(`${base}?symbol=${coin}USDT&interval=1d&limit=1000${end}`)).map(kl);
      all = [...k, ...all];
      if (k.length < 1000) break;
      end = `&endTime=${k[0].t - 1}`;
    }
  } catch (e) { if (!perp || !hyperliquid) throw e; all = await hyperliquid(coin, PERP_SINCE[coin] ?? 0, now); }
  const bars = all.filter((x) => x.T < now), today = isoDay(now);
  if (!bars.length || isoDay(bars.at(-1).t + DAY) !== today) throw new Error('daily bars not up to the close');
  if (bars.length < SETUPS.minBars || bars.some((x, i) => !(x.c > 0) || !(x.qv >= 0) || (i && x.t !== bars[i - 1].t + DAY))) throw new Error('incomplete daily history');
  return bars;
}
async function publicJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const PERP_SINCE = { HYPE: Date.parse('2025-05-30T00:00:00Z') };         // first Binance perpetual day, so both venues judge the same history
export async function hyperliquidDaily(coin, startMs, endMs, fetcher = fetch) {
  const res = await fetcher('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: startMs, endTime: endMs } }) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).map((k) => ({ t: +k.t, c: +k.c, qv: +k.v * +k.c, T: +k.t + DAY - 1 }));
}

async function readAll({ fetchJson, now, log, coins, budgetMs, hyperliquid }) {
  const barsBy = {}, failed = {};
  let timer;
  const work = Promise.all(coins.map(async (coin) => {
    try { barsBy[coin] = await loadBars(coin, fetchJson, now, { hyperliquid }); } catch (e) { failed[coin] = e.message || String(e); }
  }));
  await Promise.race([work, new Promise((r) => { timer = setTimeout(r, budgetMs); })]);
  clearTimeout(timer);
  const got = { ...barsBy }, reads = [], missing = [];                  // a fetch that lands after the budget is ignored
  for (const coin of coins) {
    try {
      if (!got[coin]) throw new Error(failed[coin] || 'timed out');
      reads.push(readCoin(coin, got[coin]));
    } catch (e) { missing.push(coin); log(`setups ${coin} failed: ${e.message || e}`); }
  }
  return { got, reads, missing };
}

// Daily phone text only. Keep the historical setup rows, site and score ledger intact.
// Read the last closed candle on the setup's venue, never the intraday price on the ladder.
export function phoneSetupLines(rows, reads, got, fmt, chanceOf, replaced = new Set()) {
  const byCoin = new Map(reads.map(x => [x.coin, x]));
  const lines = setupLines(rows, fmt, chanceOf);
  function describeClose(read, kind, day, level, floor) {
    const age = (Date.parse(read.lastClose) - Date.parse(day)) / DAY;
    const close = read.close;
    if (!Number.isInteger(age) || age < 0 || age > SETUPS.showDays ||
        ![level, close].every(x => finite(x) && x > 0) || (!age && close <= level)) {
      return read.coin + ' breakout status unavailable.';
    }
    const label = kind === 'tight base' ? 'base high' : 'breakout level';
    const previous = got[read.coin]?.at(-2)?.c;
    const state = close < level ? 'below' : close === level ? 'at' :
      age && finite(previous) && previous <= level ? 'back above' : 'above';
    const when = age ? shortDay(day) + ' (' + age + 'd ago)' : shortDay(day) + ' (new)';
    const print = x => close !== level && fmt(close) === fmt(level) ? String(x) : fmt(x);
    const detail = finite(floor) && close < floor ?
      (kind === 'tight base' ? ' Below base low.' : kind === 'higher low' ? ' Below second low.' : ' Below both lows.') : '';
    return read.coin + ' ' + kind + ' ' + when + '. ' + shortDay(read.lastClose) + ' close ' + print(close) + ' ' + state + ' ' + label + ' ' + print(level) + '.' + detail;
  }
  rows.forEach((row, i) => {
    if (row.stage !== 'complete') return;
    const read = byCoin.get(row.coin);
    const base = row.kind === 'tight base';
    const pattern = base ? read?.base : read?.structure;
    if (!pattern || (base ? pattern.broke : pattern.complete) !== row.day) {
      lines[i] = row.coin + ' breakout status unavailable.';
      return;
    }
    lines[i] = describeClose(read, row.kind, row.day, base ? pattern.hi : pattern.neck, base ? pattern.lo : pattern.fail);
  });
  const carry = [];
  // Replay the original closed prefix. A subsequent swing must not erase the old breakout.
  // No new storage or event. The latest actual swing completion stays visible for seven days.
  for (const read of reads) {
    const bars = got[read.coin];
    if (!bars || read.structure?.stage === 'complete') continue;
    const closes = bars.map(b => b.c);
    for (let age = 1; age <= SETUPS.showDays && closes.length - age >= SETUPS.minBars; age++) {
      const prior = structureAt(closes.slice(0, -age));
      if (prior?.stage !== 'complete' || prior.complete !== closes.length - age - 1) continue;
      if (read.close < prior.neck) {
        const j = rows.findIndex(x => x.coin === read.coin && x.stage === 'shape' && x.isNew);
        if (j >= 0) {
          replaced.add(rows[j]);
          lines[j] = 'Separate pattern. ' + setupLines([{ ...rows[j], isNew: false }], fmt, chanceOf)[0];
        }
      }
      carry.push(describeClose(read, prior.kind, isoDay(bars[prior.complete].t), prior.neck, prior.fail));
      break;
    }
  }
  return [...carry, ...lines];
}

// The phone's setups. Never throws and never takes longer than `budgetMs`: the daily message goes out with or without them.
// chanceFrom(closes) -> (price) => chance; the caller supplies the method, so this file has none of its own.
export async function setupSection({ fetchJson, fmt, now, log = () => {}, coins = SETUP_COINS, budgetMs = 60_000, chanceFrom = null }) {
  const { got, reads, missing } = await readAll({ fetchJson, now, log, coins, budgetMs });
  const rows = setupRows(reads), by = {};
  const chanceOf = (coin, price) => {
    if (!chanceFrom || !got[coin]) return NaN;
    try { return (by[coin] ||= chanceFrom(got[coin].map((b) => b.c)))(price); } catch { return NaN; }
  };
  const replaced = new Set(), lines = phoneSetupLines(rows, reads, got, fmt, chanceOf, replaced);
  // Keep an overlapping shape in the body, but do not headline it over a lost breakout.
  const phoneRows = rows.map(row => replaced.has(row) ? { ...row, isNew: false } : row);
  return { reads, missing, record: setupRecord(got), rows: phoneRows, lines };
}

// The site's block, built hourly. Stages change only at the daily close, so a coin already read for that close is kept.
export const SETUPS_BLOCK = 'setups-block-v1';
export async function buildSetups(now = Date.now(), { previous = null, fetchJson = publicJson, hyperliquid = hyperliquidDaily, coins = SETUP_COINS, log = console.warn, budgetMs = 40_000 } = {}) {
  const asOf = isoDay(now - DAY), old = previous?.version === SETUPS_BLOCK && previous.asOf === asOf ? previous : null;
  const have = new Set(old?.coins || []), need = coins.filter((c) => !have.has(c));
  const { reads, missing } = need.length ? await readAll({ fetchJson, now, log, coins: need, budgetMs, hyperliquid }) : { reads: [], missing: [] };
  const rows = [...(old?.rows || []).filter((r) => have.has(r.coin)), ...setupRows(reads)];
  return { version: SETUPS_BLOCK, asOf, coins: coins.filter((c) => !missing.includes(c)), missing, rows: rows.sort((x, y) => RANK[x.stage] - RANK[y.stage]) };
}
