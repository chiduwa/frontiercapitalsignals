// Daily trend turns: the forecasting lab's 15% swing rule on daily closes, pushed when a tracked coin's phase flips.
// Asked by Kwame on 2026-12-06 ("notify me before or as the model realizes their trend will continue (same for daily
// down trends too)"); owner decision L33 (a) in the lab's DECISIONS.md.
// The positioning watch (hourly) calls swingCheck once per new UTC daily close, beside the 50/200 cross check, and
// pushes each turn once:
//   - falling phase confirmed: a close 15% or more under the highest close since the last turn;
//   - rising phase confirmed: a close at least 1/0.85 (17.6%) above the lowest close since the last turn, which makes
//     that low the cycle low.
// The rule is E019 v2 / E020 `zigzag_pivots` (experiments/E020-weekly-streaks-cycles/code/common.py) with f = 0.85,
// as E037 and E038 used it. Comparisons are made as close * 100 against extreme * 85, with floating-point roundoff allowed for
// products that represent the same decimal threshold.
// What it can say (E038, 407 past 15% falling phases): confirmation came with a median 59% of the fall already done,
// the low a median 9 days later, and the next 7, 30 and 90 days were not reliably worse than normal (0 of 9 tests).
// Swing states and turns have not forecast the following weeks in any lab test (E019, E020, E034, E038). It describes
// the trend; it does not call direction.
// Typical phase (lab L46 (b), Kwame 2026-12-19 "deploy what you can/agree on"): each push also gives the coin's own
// median completed phase of the same kind on the same rule and candles, and how far this one already is. E062 found the
// plain all-history median the best-calibrated size (R2: bull/bear splits were worse, 0 of 8) and no turning level at it
// (R1, 0 of 8): about half of moves stop before it. So it is quoted as a distance checkpoint, never as resistance.
import { binanceDaily } from './ma-cross.mjs';

const DAY = 86_400_000;
export const SWING = Object.freeze({ id: 'swing-turns-v1', down: 85, base: 100, minCloses: 60 });
const atMost = (a, b) => a <= b || a - b <= 2 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * E020's zigzag on closes (oldest first). state[t]: 1 rising, 0 falling, null before the first turn.
 * turns: { at (index confirmed), state, pivotAt, pivot } in order.
 */
export function zigzag(closes, { down = SWING.down, base = SWING.base } = {}) {
  const n = closes.length, state = new Array(n).fill(null), turns = [];
  let s = null, hi = null, lo = null, ext = null;
  for (let t = 0; t < n; t++) {
    const d = closes[t];
    if (!finite(d)) continue;
    if (s === null) {
      if (!hi || d > hi.v) hi = { v: d, t };
      if (!lo || d < lo.v) lo = { v: d, t };
      if (atMost(lo.v * base, d * down)) { s = 1; turns.push({ at: t, state: 1, pivotAt: lo.t, pivot: lo.v }); ext = { v: d, t }; }
      else if (atMost(d * base, hi.v * down)) { s = 0; turns.push({ at: t, state: 0, pivotAt: hi.t, pivot: hi.v }); ext = { v: d, t }; }
      else continue;
    } else if (s === 1) {
      if (atMost(d * base, ext.v * down)) { s = 0; turns.push({ at: t, state: 0, pivotAt: ext.t, pivot: ext.v }); ext = { v: d, t }; }
      else if (d > ext.v) ext = { v: d, t };
    } else {
      if (atMost(ext.v * base, d * down)) { s = 1; turns.push({ at: t, state: 1, pivotAt: ext.t, pivot: ext.v }); ext = { v: d, t }; }
      else if (d < ext.v) ext = { v: d, t };
    }
    state[t] = s;
  }
  return { state, turns, ext };
}

export const TYPICAL_MIN_LEGS = 4;

/**
 * Completed phases of one kind (1 rising, 0 falling) from zigzag turns: pivot to the next pivot, as % moves.
 * A phase whose start is the first close of the series is cut off by the data and left out.
 */
export function completedLegs(turns, state) {
  const out = [];
  for (let i = 0; i + 1 < turns.length; i++) {
    if (turns[i].state !== state || turns[i].pivotAt <= 0) continue;
    out.push({ fromAt: turns[i].pivotAt, pct: (turns[i + 1].pivot / turns[i].pivot - 1) * 100 });
  }
  return out;
}

/** Median completed phase of the same kind, and how many past ones ended no further than |movePct|. Null under 4. */
export function typicalPhase(turns, state, movePct, dates) {
  const legs = completedLegs(turns, state);   // the last turn's phase is still running, so it has no next pivot
  if (legs.length < TYPICAL_MIN_LEGS) return null;
  const sizes = legs.map((l) => Math.abs(l.pct)).sort((x, y) => x - y), n = sizes.length;
  const median = (sizes[Math.floor((n - 1) / 2)] + sizes[Math.floor(n / 2)]) / 2;
  return { n, medianPct: state === 1 ? median : -median, endedWithin: sizes.filter((v) => v <= Math.abs(movePct)).length, from: dates[legs[0].fromAt] };
}

/**
 * The swing state at a series' last close, and the turn to push if the state changed since the last check (prev)
 * or, with no earlier check, at the last close. s: { key, label, dates (YYYY-MM-DD), closes }. Null if too short.
 */
export function evaluateSwing(s, prev) {
  const { dates, closes } = s;
  if (!Array.isArray(dates) || dates.length !== closes.length) return null;
  // the last unbroken run of consecutive days with usable closes
  let start = 0;
  for (let i = 0; i < closes.length; i++) {
    if (!finite(closes[i]) || closes[i] <= 0) { start = i + 1; continue; }
    if (i > start && Date.parse(`${dates[i]}T00:00:00Z`) - Date.parse(`${dates[i - 1]}T00:00:00Z`) !== DAY) start = i;
  }
  const c = closes.slice(start), d = dates.slice(start), n = c.length;
  if (n < SWING.minCloses) return null;
  const { turns, ext } = zigzag(c);
  const last = turns.at(-1) || null;
  const mem = { date: d[n - 1], state: last ? last.state : null, since: last ? d[last.at] : null,
    pivotDate: last ? d[last.pivotAt] : null, pivot: last ? last.pivot : null, ext: ext ? ext.v : null, extDate: ext ? d[ext.t] : null };
  const known = prev && prev.date ? prev : null;
  if (known && known.date >= mem.date) return { mem: known, turn: null };
  if (!last) return { mem, turn: null };
  const since = known ? known.date : d[n - 2];
  if (d[last.at] <= since || (known && known.state === last.state)) return { mem, turn: null };
  const before = turns.length > 1 ? turns.at(-2) : null;
  const close = c[last.at];
  const turn = {
    kind: 'swing_turn', sym: s.key, label: s.label, phase: last.state === 1 ? 'rising' : 'falling', date: d[last.at],
    t: Date.parse(`${d[last.at]}T00:00:00Z`), close, pivotDate: d[last.pivotAt], pivot: last.pivot,
    movePct: (close / last.pivot - 1) * 100, lastClose: c[n - 1], lastDate: d[n - 1],
    // the phase that just ended, pivot to pivot
    prior: before && before.pivotAt > 0 ? { from: d[before.pivotAt], to: d[last.pivotAt], days: last.pivotAt - before.pivotAt, movePct: (last.pivot / before.pivot - 1) * 100 } : null,
    dataFrom: d[0],
    typical: typicalPhase(turns, last.state, (close / last.pivot - 1) * 100, d)
  };
  return { mem, turn };
}

/** Once per new daily close: fetch the coins not yet checked for yesterday, evaluate, return the memory and the turns. */
export async function swingCheck({ fetchJson, prev = {}, now, syms }) {
  const yesterday = isoDay(now - DAY), swing = { ...prev }, events = [], errors = [];
  for (const sym of syms) {
    if (prev[sym]?.date >= yesterday) continue;
    let s;
    try { s = await binanceDaily(fetchJson, sym, now); } catch (e) { errors.push(`${sym} ${String(e?.message || e).slice(0, 80)}`); continue; }
    const r = evaluateSwing(s, prev[sym]);
    if (!r) { errors.push(`${sym} short or broken series (${s.closes.length} closes)`); continue; }
    swing[sym] = r.mem;
    if (r.turn) events.push(r.turn);
  }
  return { swing, events, errors };
}

export function fmtPrice(v) {
  if (v >= 1000) return Math.round(v).toLocaleString('en-US');
  if (v >= 1) return v.toFixed(2);
  return v >= 0.1 ? v.toFixed(4) : v.toPrecision(4);
}
const md = (iso) => iso.slice(5);
const short = (k) => k.replace(/USDT$/, '');

/** One push for the turns found in one run. swing: the memory after the check (for the "Now:" line). */
export function formatSwings(events, swing = {}) {
  const title = events.length === 1
    ? `${events[0].label}: ${events[0].phase} phase confirmed (15% swing)`
    : `Swing turns: ${events.map((e) => `${e.label} ${e.phase}`).join(', ')}`;
  const lines = [];
  for (const e of events) {
    const pct = Math.abs(e.movePct).toFixed(1);
    lines.push(e.phase === 'falling'
      ? `${e.label}: falling phase confirmed. Close ${fmtPrice(e.close)} on ${md(e.date)} is ${pct}% below the ${md(e.pivotDate)} high of ${fmtPrice(e.pivot)}.`
      : `${e.label}: rising phase confirmed. Close ${fmtPrice(e.close)} on ${md(e.date)} is ${pct}% above the ${md(e.pivotDate)} low of ${fmtPrice(e.pivot)}, now the cycle low.`);
    if (e.prior) lines.push(`The ${e.phase === 'falling' ? 'rising' : 'falling'} phase before it ran ${e.prior.days} days (${md(e.prior.from)} to ${md(e.prior.to)}), ${e.prior.movePct >= 0 ? '+' : ''}${e.prior.movePct.toFixed(0)}%.`);
    if (e.typical) {
      const t = e.typical, up = e.phase === 'rising', level = fmtPrice(e.pivot * (1 + t.medianPct / 100));
      lines.push(up
        ? `Typical rising phase on ${e.label}: +${t.medianPct.toFixed(0)}% from low to high (median of ${t.n} since ${t.from.slice(0, 7)}), about ${level} from this low. This one is +${pct}% so far; ${t.endedWithin} of ${t.n} past rises ended no higher than that.`
        : `Typical falling phase on ${e.label}: ${t.medianPct.toFixed(0)}% from high to low (median of ${t.n} since ${t.from.slice(0, 7)}), about ${level} from this high. This one is -${pct}% so far; ${t.endedWithin} of ${t.n} past falls ended no lower than that.`);
    }
    if (e.lastDate !== e.date) lines.push(`Last close ${fmtPrice(e.lastClose)} on ${md(e.lastDate)}.`);
  }
  lines.push('');
  if (events.some((e) => e.phase === 'falling')) {
    lines.push('Past falling phases were confirmed with a median 59% of the fall already done; the low came a median 9 days later.');
  }
  if (events.some((e) => e.typical)) lines.push('The typical phase is a distance checkpoint, not resistance or support: about half of moves stop before it (lab E062).');
  lines.push('This describes the trend so far. In the lab\'s tests a confirmed turn did not predict the next 7, 30 or 90 days (E038, 0 of 9); it is not a call on direction.');
  const by = (st) => Object.entries(swing).filter(([, v]) => v && v.state === st).map(([k]) => short(k)).sort();
  const falling = by(0), rising = by(1);
  if (falling.length + rising.length) lines.push(`Now: falling ${falling.join(', ') || 'none'}; rising ${rising.join(', ') || 'none'}.`);
  return { title: title.slice(0, 180), message: lines.join('\n') };
}
