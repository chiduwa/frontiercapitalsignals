// Long-cycle watch: where BTC, ETH, XLM and the total crypto market stand against their own past cycles.
// Asked by Kwame on 2026-12-06, after BTC fell from $124,659 to about $43,000: "why did you and codex miss an obvious
// pattern like the coming down to about a third after ATH? just makes sure we never miss obvious patterns like that
// again and going forward". The lab had the history (E002, 2026-10-25; E049) but showed it nowhere live, because three
// cycles cannot pass a test. This watch shows it anyway, with the number of past cases on every line.
//
// The positioning watch (hourly) calls cycleCheck once per new UTC daily close. It pushes when a marker is crossed:
//   - depth: the fall from the cycle high passes 50%, 60%, 70% or the depth of any past cycle's fall;
//   - timing: the days since the high pass the earliest or the latest day a past cycle made its low;
//   - the 200-week average: the close moves below or back above it (past cycle lows sat at 0.66x to 1.02x of it);
//   - the halving clock (BTC): entering or leaving the days after a halving on which past tops came (371 to 546).
// Every Monday (and on the first run) it sends one card with all four. First sight of a cycle is recorded silently.
// History, not tested odds: nothing here calls direction, feeds a bot or claims a forecast.
// Sources: Binance USD-M daily candles (closed bars only, the same requests as the cross check) and CoinMarketCap's
// keyless global-metrics history (as the Overview card). Past cycles: scripts/cycle-evidence.json, pinned from lab E049.
import { readFileSync } from 'node:fs';
import { binanceDaily, totalDaily, smaAt, TOTAL_RECHECK_MS } from './ma-cross.mjs';

export const EVIDENCE = JSON.parse(readFileSync(new URL('./cycle-evidence.json', import.meta.url), 'utf8'));
export const CYCLE_KEYS = Object.freeze(['BTCUSDT', 'ETHUSDT', 'XLMUSDT', 'TOTAL']);
export const CW = Object.freeze({
  id: 'cycle-watch-v1',
  window: 1400,            // daily closes needed: the 200-week average, and the cycle high is the highest close in them
  baseLevels: [0.5, 0.6, 0.7]
});
const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Depth markers for an asset: 50/60/70% and each past cycle's fall, ascending. */
export function depthLevels(key) {
  const past = EVIDENCE.assets[key]?.past || [];
  return [...new Set([...CW.baseLevels, ...past.map((p) => +p.fall.toFixed(4))])].sort((a, b) => a - b);
}
/** Timing markers: the earliest and latest day after the top on which a past cycle made its low. */
export function timingMarks(key) {
  const d = (EVIDENCE.assets[key]?.past || []).map((p) => p.days);
  return d.length ? [...new Set([Math.min(...d), Math.max(...d)])] : [];
}

/** The contiguous, valid tail of a daily series (as the cross check reads it). */
function contiguousTail(s) {
  if (!s || s.dates.length !== s.closes.length) return null;
  let start = 0, prior = null;
  for (let i = 0; i < s.dates.length; i++) {
    const t = dayMs(s.dates[i]);
    if (!finite(t) || isoDay(t) !== s.dates[i] || (prior !== null && t <= prior)) return null;
    if (prior !== null && t - prior !== DAY) start = i;
    if (!finite(s.closes[i]) || s.closes[i] <= 0) start = i + 1;
    prior = t;
  }
  return { dates: s.dates.slice(start), closes: s.closes.slice(start) };
}

// A new high starts a new record. Daily lows establish touches; only completed closes can confirm or reclaim.
function thirdOfHigh(top, topDate, dates, closes, lows, previous) {
  const level = top / 3;
  const seen = previous?.topDate === topDate ? { ...previous.third, level } : { level };
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i], close = closes[i];
    if (date <= topDate) continue;
    if (close <= level * 1.05) seen.approach ??= date;
    if (close <= level || (finite(lows?.[i]) && lows[i] > 0 && lows[i] <= level)) seen.touch ??= date;
    if (close <= level) seen.closeBelow ??= date;
    if (seen.closeBelow && date > seen.closeBelow && close > level) seen.reclaim ??= date;
  }
  return seen;
}

/** Where one series stands: its cycle high, the fall, the days, the low so far, the 200-week average. Null if short. */
export function cycleState(key, s, P = CW, previous = null) {
  const t = contiguousTail(s);
  if (!t || t.closes.length < P.window) return null;
  const c = t.closes.slice(-P.window - 400), dates = t.dates.slice(-P.window - 400), n = c.length;
  let hi = 0;
  for (let i = 1; i < n; i++) if (c[i] > c[hi]) hi = i;
  // Once an observed high rolls off the exchange history, keep using it until a higher close.
  const retainTop = previous?.topDate < dates[0] && previous.top >= c[hi];
  const top = retainTop ? previous.top : c[hi], topDate = retainTop ? previous.topDate : dates[hi];
  let lo = retainTop ? 0 : hi;
  for (let i = lo; i < n; i++) if (c[i] <= c[lo]) lo = i;
  const previousLow = previous?.low ?? previous?.top * (1 - previous?.maxFall);
  const retainLow = previous?.topDate === topDate && previous.lowDate < dates[0] && previousLow < c[lo];
  const low = retainLow ? previousLow : c[lo], lowDate = retainLow ? previous.lowDate : dates[lo];
  const date = dates[n - 1], price = c[n - 1], w200 = smaAt(c, P.window, n - 1);
  const st = {
    key, date, price, topDate, top, fall: 1 - price / top, maxFall: 1 - low / top, lowDate, low,
    days: Math.round((dayMs(date) - dayMs(topDate)) / DAY), daysSinceLow: Math.round((dayMs(date) - dayMs(lowDate)) / DAY),
    w200: finite(w200) ? w200 : null, x200w: finite(w200) ? price / w200 : null, dataFrom: dates[0]
  };
  if (key === 'BTCUSDT') {
    st.third = thirdOfHigh(top, topDate, dates, c, s.lows?.slice(-n), previous);
    const last = [...EVIDENCE.halvings].reverse().find((h) => h <= date);
    st.halving = last; st.halvingDay = Math.round((dayMs(date) - dayMs(last)) / DAY);
    const w = EVIDENCE.topDaysAfterHalving; st.inTopWindow = st.halvingDay >= Math.min(...w) && st.halvingDay <= Math.max(...w);
  }
  return st;
}

/**
 * Compare a state with the memory of the same cycle. Returns { mem, events }. A new cycle high, or no memory,
 * records every marker already passed without an event: only crossings seen live are pushed.
 */
export function cycleEvents(st, prev) {
  const levels = depthLevels(st.key).filter((l) => st.maxFall >= l - 1e-9);
  const marks = timingMarks(st.key).filter((m) => st.days >= m);
  const below = st.x200w != null ? st.x200w < 1 : null;
  const snap = { date: st.date, price: st.price, top: st.top, topDate: st.topDate, fall: st.fall, maxFall: st.maxFall, days: st.days,
    third: st.third, low: st.low, lowDate: st.lowDate, daysSinceLow: st.daysSinceLow, w200: st.w200, x200w: st.x200w, halvingDay: st.halvingDay ?? null };
  const mem = { date: st.date, topDate: st.topDate, levels, marks, below200w: below, inTopWindow: st.inTopWindow ?? null, snap };
  const same = prev && prev.topDate === st.topDate;
  if (!same) return { mem, events: [], fresh: true };
  const base = { kind: 'cycle', sym: st.key, t: dayMs(st.date), date: st.date, state: st };
  const events = [];
  if (st.third) {
    for (const stage of ['approach', 'touch', 'closeBelow', 'reclaim']) {
      const observed = st.third[stage];
      if (observed && observed > prev.date && !prev.snap?.third?.[stage]) events.push({ ...base, type: 'oneThird', stage, observed });
    }
  }
  const newLevels = levels.filter((l) => !(prev.levels || []).some((x) => Math.abs(x - l) < 1e-9));
  if (newLevels.length) events.push({ ...base, type: 'depth', level: Math.max(...newLevels) });
  const newMarks = marks.filter((m) => !(prev.marks || []).includes(m));
  if (newMarks.length) events.push({ ...base, type: 'timing', mark: Math.max(...newMarks) });
  if (below != null && prev.below200w != null && below !== prev.below200w) events.push({ ...base, type: 'w200', below });
  if (st.inTopWindow != null && prev.inTopWindow != null && st.inTopWindow !== prev.inTopWindow) events.push({ ...base, type: 'halving', inside: st.inTopWindow });
  return { mem, events, fresh: false };
}

// Use the positioning watch's existing hourly BTC candles to report an approach or touch before the daily close.
export function btcThirdHourly(rows, snap, prev, now) {
  if (!snap?.third) return { mem: prev, events: [] };
  const mem = prev?.topDate === snap.topDate ? { ...prev } : { topDate: snap.topDate };
  const events = [];
  const firstHour = dayMs(snap.date) + DAY;
  for (const row of Array.isArray(rows) ? rows : []) {
    const open = Number(row[0]), end = Number(row[6]), low = Number(row[3]);
    if (!finite(open) || end !== open + 3600000 - 1 || open < firstHour || end >= now || !(low > 0)) continue;
    for (const [stage, price] of [['approach', snap.third.level * 1.05], ['touch', snap.third.level]]) {
      if (mem[stage] || snap.third[stage] || low > price) continue;
      const observed = new Date(end + 1).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      mem[stage] = observed;
      events.push({ kind: 'cycle', type: 'oneThird', sym: 'BTCUSDT', stage, observed,
        date: isoDay(open), t: end + 1, state: snap, hourlyLow: low });
    }
  }
  return { mem, events };
}

/**
 * Once per new daily close: evaluate what is due, return the new memory, events, and the weekly card if one is due.
 * prev: { [key]: mem, TOTAL: { ..., checkedAt }, cardDate }.
 */
export async function cycleCheck({ fetchJson, prev = {}, now, keys = CYCLE_KEYS }) {
  const yesterday = isoDay(now - DAY), today = isoDay(now), cycle = { ...prev }, events = [], errors = [];
  let evaluated = 0;
  for (const key of keys) {
    if (prev[key]?.date >= yesterday) continue;
    if (key === 'TOTAL' && now - (prev.TOTAL?.checkedAt || 0) < TOTAL_RECHECK_MS) continue;
    let s;
    try { s = key === 'TOTAL' ? await totalDaily(fetchJson, now) : await binanceDaily(fetchJson, key, now); }
    catch (e) { errors.push(`${key} ${String(e?.message || e).slice(0, 80)}`); if (key === 'TOTAL') cycle.TOTAL = { ...(cycle.TOTAL || {}), checkedAt: now }; continue; }
    const st = cycleState(key, s, CW, prev[key]?.snap);
    if (!st) {
      // too short or broken: this close is checked (no hourly refetch); the cycle memory is kept as it was
      errors.push(`${key} short or broken series (${s?.closes?.length ?? 0} closes)`);
      const lastDate = s?.dates?.at(-1);
      cycle[key] = { ...(cycle[key] || {}), ...(lastDate && lastDate > (cycle[key]?.date || '') ? { date: lastDate } : {}),
        ...(key === 'TOTAL' ? { checkedAt: now } : {}) };
      continue;
    }
    if (st.date <= (prev[key]?.snap?.date || '')) {
      if (key === 'TOTAL') cycle[key] = { ...cycle[key], checkedAt: now };
      continue;
    }
    const r = cycleEvents(st, prev[key]);
    cycle[key] = key === 'TOTAL' ? { ...r.mem, checkedAt: now } : r.mem;
    events.push(...r.events);
    evaluated++;
  }
  const snaps = keys.filter((k) => cycle[k]?.snap);
  const monday = new Date(now).getUTCDay() === 1;
  let card = null;
  if (evaluated && snaps.length && (!prev.cardDate || (monday && prev.cardDate < today))) {
    card = formatCard(Object.fromEntries(snaps.map((k) => [k, cycle[k].snap])), now);
    cycle.cardDate = today;
  }
  return { cycle, events, card, errors };
}

// ---------------------------------------------------------------- wording ----------
export function money(v) {
  if (v >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (v >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
}
const pc = (x) => `${Math.round(x * 100)}%`;
const name = (k) => EVIDENCE.assets[k]?.label || k;
const yr = (d) => d.slice(0, 4);

/** The lines that put one asset against its past cycles. */
export function contextLines(key, s) {
  const past = EVIDENCE.assets[key].past, n = past.length;
  const deeper = past.filter((p) => p.fall > s.maxFall + 1e-9);
  const ties = past.filter((p) => Math.abs(p.fall - s.maxFall) <= 1e-9).length;
  const lines = [];
  lines.push(`${name(key)} ${money(s.price)} (${s.date}): ${pc(s.fall)} below its cycle high (${money(s.top)}, ${s.topDate}), day ${s.days}; ${pc(1 - s.fall)} of the high.`);
  if (s.third) {
    const v = s.third;
    lines.push(`One third of the BTC high: ${money(v.level)} (daily candles to ${s.date}). `
      + (v.approach ? `First daily close within 5% of it: ${v.approach}. ` : `No daily close within 5% of it yet (${money(v.level * 1.05)}). `)
      + (v.touch ? `First touched: ${v.touch}. ` : 'Not touched yet. ')
      + (v.closeBelow ? `First daily close at or below it: ${v.closeBelow}.` : 'No daily close at or below it yet.')
      + (v.reclaim ? ` First daily close back above it: ${v.reclaim}.` : ''));
  }
  if (key === 'XLMUSDT') {
    const ath = EVIDENCE.assets.XLMUSDT.allTimeHigh;
    const ref = `The historical all-time closing high was ${money(ath.price)} on ${ath.date}`;
    lines.push(s.price >= ath.price ? `${ref}. This close is at or above it.`
      : `${ref}. This close is ${pc(1 - s.price / ath.price)} below it. The cycle-high comparison uses the monitored daily closes.`);
  }
  lines.push(`Past falls of 70%+ (n=${n}): ${past.map((p) => `${pc(p.fall)} (${yr(p.low)}, low on day ${p.days})`).join(', ')}. Those lows were ${past.map((p) => pc(1 - p.fall)).join(', ')} of the high.`);
  lines.push(deeper.length === n
    ? `All ${n} went deeper than this fall has so far (deepest close ${pc(s.maxFall)} down, ${s.lowDate}).`
    : deeper.length === 0 && !ties
      ? `This fall (deepest close ${pc(s.maxFall)} down) is now deeper than all ${n}.`
      : `${deeper.length} of ${n} went deeper than this fall has so far (deepest close ${pc(s.maxFall)} down, ${s.lowDate}).`);
  const dmin = Math.min(...past.map((p) => p.days)), dmax = Math.max(...past.map((p) => p.days));
  lines.push(s.days > dmax
    ? `Every past low came ${dmin}-${dmax} days after the high; this is day ${s.days}, later than all ${n}${s.daysSinceLow <= 7 ? (s.daysSinceLow === 0 ? ', and this close is the lowest since the high' : `, and the lowest close since the high came ${s.daysSinceLow} day${s.daysSinceLow === 1 ? '' : 's'} before this one`) : ''}.`
    : `Past lows came ${dmin}-${dmax} days after the high; this is day ${s.days}.`);
  if (s.x200w != null) {
    const at = past.filter((p) => p.lowX200w != null).map((p) => `${p.lowX200w.toFixed(2)}x (${yr(p.low)})`);
    lines.push(`200-week average ${money(s.w200)}; price ${s.x200w.toFixed(2)}x of it.${at.length ? ` Past lows: ${at.join(', ')}.` : ''}`);
  }
  if (key === 'BTCUSDT' && s.halvingDay != null) {
    const w = EVIDENCE.topDaysAfterHalving, nh = EVIDENCE.nextHalving;
    lines.push(`Halving clock: day ${s.halvingDay} after the ${EVIDENCE.halvings.at(-1)} halving. Past tops came on days ${Math.min(...w)}-${Math.max(...w)} (2025's on day ${w.at(-1)}). Next halving about ${nh.early.slice(0, 7)} to ${nh.late.slice(0, 7)}.`);
  }
  return lines;
}

const FOOT = 'History, not tested odds: three past cycles each, and it does not say when. The lab found no timing rule that beat steady buying (E012, E020, E035).';

/** One push for the markers crossed in one run. */
export function formatCycleEvents(events) {
  const what = (e) => {
    const s = e.state, nm = name(e.sym);
    if (e.type === 'oneThird') {
      const stage = { approach: 'approached', touch: 'touched', closeBelow: 'closed at or below', reclaim: 'closed back above' };
      return `BTC ${stage[e.stage]} one-third of its high (${money(s.third.level)}, ${e.observed})`;
    }
    if (e.type === 'depth') {
      const p = EVIDENCE.assets[e.sym].past.find((x) => Math.abs(+x.fall.toFixed(4) - e.level) < 1e-9);
      return `${nm} reached the ${Number((e.level * 100).toFixed(2))}% drawdown marker${p ? `, as deep as the ${yr(p.low)} low` : ''}`;
    }
    if (e.type === 'timing') {
      const dmax = Math.max(...EVIDENCE.assets[e.sym].past.map((p) => p.days));
      if (s.days === dmax) return `${nm} day ${s.days} since its high, matching the latest past cycle low`;
      return e.mark >= dmax ? `${nm} day ${s.days} since its high, later than every past cycle low` : `${nm} day ${s.days} since its high, inside the days past lows came`;
    }
    if (e.type === 'w200') return `${nm} ${e.below ? 'closed below' : 'closed back above'} its 200-week average`;
    return `BTC ${e.inside ? 'entered' : 'left'} the halving-clock window where past tops came`;
  };
  const title = `Long cycle: ${events.map(what).join('; ')}`.slice(0, 180);
  const lines = [];
  for (const k of [...new Set(events.map((e) => e.sym))]) {
    const e = events.find((x) => x.sym === k);
    for (const h of events.filter(x => x.sym === k && x.hourlyLow)) {
      lines.push(`Hour ending ${h.observed}: low ${money(h.hourlyLow)}, ${h.stage === 'touch' ? 'touched the one-third level' : 'within the 5% approach band'}. Last daily close is dated ${e.state.date}.`);
    }
    lines.push(...contextLines(k, e.state), '');
  }
  lines.push(FOOT);
  return { title, message: lines.join('\n') };
}

/** The weekly card: every asset in two or three lines. */
export function formatCard(snaps, now) {
  const keys = CYCLE_KEYS.filter((k) => snaps[k]);
  const title = `Long cycle, week of ${isoDay(now)}: ${keys.map((k) => `${k === 'TOTAL' ? 'market' : name(k)} -${pc(snaps[k].fall)}`).join(', ')}`.slice(0, 180);
  const lines = [];
  for (const k of keys) lines.push(...contextLines(k, snaps[k]), '');
  lines.push(FOOT);
  return { title, message: lines.join('\n') };
}
