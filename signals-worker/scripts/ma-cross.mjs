// 50/200-day moving-average crosses (golden and death) for the eight tracked coins and the total crypto market.
// Asked by Kwame on 2026-12-03: "check the death and golden crosses and give a brief explanation when it comes up".
// The positioning watch (hourly) calls maCrossCheck once per new UTC daily close and pushes each cross once,
// with a brief explanation in fact wording:
//   - the close, both averages and the gap, and whether they cross back if the price holds;
//   - the coin's own earlier crosses of the same kind and what followed 90 days later (few; listed, not averaged);
//   - the tested record (market-trend research 2026-10-14, scripts/market-trend-evidence.json): on BTC and the total
//     market a golden-cross state was followed by much better 90 days until 2018, and by no difference since 2019.
// A cross describes a move that has already happened. Nothing here calls direction.
// Sources: Binance USD-M daily candles (closed bars only) and CoinMarketCap's keyless global-metrics history, dated the
// way the Overview card dates it (scripts/market-trend.mjs), so the two agree.
import { readFileSync } from 'node:fs';

const FAPI = 'https://fapi.binance.com';
const CMC = 'https://api.coinmarketcap.com/data-api/v3/global-metrics/quotes/historical';
const DAY = 86_400_000;
export const FLIP_HORIZON_DAYS = 120;
export const TOTAL_RECHECK_MS = 6 * 3_600_000;       // CMC history is ~1 MB: at most every 6 hours until the new day lands
const EVIDENCE = JSON.parse(readFileSync(new URL('./market-trend-evidence.json', import.meta.url), 'utf8'));
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

export function smaAt(c, n, i) {
  if (i - n + 1 < 0 || i >= c.length) return NaN;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += c[k];
  return s / n;
}
const goldenAt = (c, i) => smaAt(c, 50, i) > smaAt(c, 200, i);

/** Every 50/200 cross in the series: { i, date, type }. */
export function crossHistory(dates, c) {
  const out = [];
  for (let i = 200; i < c.length; i++) {
    const a = goldenAt(c, i), b = goldenAt(c, i - 1);
    if (a !== b) out.push({ i, date: dates[i], type: a ? 'golden' : 'death' });
  }
  return out;
}

/** Days until the averages cross back if every future close equals the last one; null if not within the horizon. */
export function flipIfFlat(c, horizon = FLIP_HORIZON_DAYS) {
  const n = c.length, golden = goldenAt(c, n - 1), ext = c.slice(), last = c[n - 1];
  for (let k = 1; k <= horizon; k++) { ext.push(last); if (goldenAt(ext, ext.length - 1) !== golden) return k; }
  return null;
}

/**
 * The series' state at its last close, and a cross event if the state changed since the last check (prev) or,
 * with no earlier check, between the last two closes. Returns null if the series is too short or broken.
 */
export function evaluateSeries(s, prev) {
  const { closes, dates: inputDates } = s;
  if (inputDates.length !== closes.length) return null;
  let start = 0, prior = null;
  for (let i = 0; i < closes.length; i++) {
    const stamp = Date.parse(`${inputDates[i]}T00:00:00Z`);
    if (!finite(stamp) || isoDay(stamp) !== inputDates[i] || (prior !== null && stamp <= prior)) return null;
    if (prior !== null && stamp - prior !== DAY) start = i;
    if (!finite(closes[i]) || closes[i] <= 0) start = i + 1;
    prior = stamp;
  }
  const c = closes.slice(start), dates = inputDates.slice(start), n = c.length;
  if (n < 201) return null;
  const date = dates[n - 1], s50 = smaAt(c, 50, n - 1), s200 = smaAt(c, 200, n - 1);
  const state = s50 > s200 ? 'golden' : 'death', mem = { date, state, gapPct: (s50 / s200 - 1) * 100 };
  const known = prev && prev.date && prev.state ? prev : null;
  if (known && known.date >= date) return { mem: known, cross: null, crosses: [] };
  if (known && known.date < dates[199]) return null;  // intervening cross history cannot yet be reconstructed
  const since = known ? known.date : dates[n - 2];
  let lastState = known ? known.state : (goldenAt(c, n - 2) ? 'golden' : 'death');
  const hist = crossHistory(dates, c), changes = [];
  for (const change of hist) {
    if (change.date <= since || change.type === lastState) continue;
    changes.push(change);
    lastState = change.type;
  }
  function eventAt(change, asOf) {
    const price = c[asOf], fast = smaAt(c, 50, asOf), slow = smaAt(c, 200, asOf);
    const earlier = hist.filter((x) => x.type === change.type && x.i < change.i).slice(-4)
      .map((x) => ({ date: x.date, after90Pct: x.i + 90 <= asOf ? (c[x.i + 90] / c[x.i] - 1) * 100 : null }));
    return { kind: 'ma_cross', sym: s.key, label: s.label, type: change.type, date: change.date, closeDate: dates[asOf],
      t: Date.parse(`${change.date}T00:00:00Z`), price, s50: fast, s200: slow, gapPct: (fast / slow - 1) * 100,
      pctFrom200: (price / slow - 1) * 100, flipDays: flipIfFlat(c.slice(0, asOf + 1)), earlier, dataFrom: dates[0], source: s.source };
  }
  const crosses = changes.map((e) => eventAt(e, e.i));
  // Existing callers can still request the latest summary marked to the newest close.
  return { mem, crosses, cross: changes.length ? eventAt(changes.at(-1), n - 1) : null };
}

export async function binanceDaily(fetchJson, sym, now) {
  const k = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${sym}&interval=1d&limit=1500`);
  const closed = (Array.isArray(k) ? k : []).filter((r) => Number(r[6]) < now);
  return { key: sym, label: sym.replace(/USDT$/, ''), dates: closed.map((r) => isoDay(Number(r[0]))), closes: closed.map((r) => Number(r[4])), lows: closed.map((r) => Number(r[3])), source: 'Binance futures' };
}
export async function totalDaily(fetchJson, now) {
  const end = Math.floor(now / 1000), start = end - 1500 * 86400;
  const d = await fetchJson(`${CMC}?format=chart_crypto_details&interval=1d&timeStart=${start}&timeEnd=${end}`);
  const by = new Map();
  for (const q of d?.data?.quotes || []) {
    const u = q?.quote?.[0], t = Date.parse(q?.timestamp);
    if (u && Number.isFinite(t) && t <= now && u.totalMarketCap > 0) by.set(isoDay(t - DAY), u.totalMarketCap);   // market-trend.mjs dating
  }
  const today = isoDay(now), rows = [...by].filter(([day]) => day < today).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { key: 'TOTAL', label: 'Total crypto market', dates: rows.map((r) => r[0]), closes: rows.map((r) => r[1]), source: 'CoinMarketCap' };
}

/**
 * Once per new daily close: fetch what is due, evaluate, and return the new memory and any crosses.
 * prev: { [key]: { date, state, gapPct, checkedAt? } } from the last run.
 */
export async function maCrossCheck({ fetchJson, prev = {}, now, syms }) {
  const yesterday = isoDay(now - DAY), ma = { ...prev }, events = [], errors = [];
  const due = syms.filter((sym) => !(prev[sym]?.date >= yesterday));
  const series = [];
  for (const sym of due) {
    try { series.push(await binanceDaily(fetchJson, sym, now)); } catch (e) { errors.push(`${sym} ${String(e?.message || e).slice(0, 80)}`); }
  }
  if (!(prev.TOTAL?.date >= yesterday) && !(now - (prev.TOTAL?.checkedAt || 0) < TOTAL_RECHECK_MS)) {
    try { series.push(await totalDaily(fetchJson, now)); } catch (e) { errors.push(`TOTAL ${String(e?.message || e).slice(0, 80)}`); }
    ma.TOTAL = { ...(ma.TOTAL || {}), checkedAt: now };
  }
  for (const s of series) {
    const r = evaluateSeries(s, prev[s.key]);
    if (!r) { errors.push(`${s.key} short or broken series (${s.closes.length} closes)`); continue; }
    ma[s.key] = s.key === 'TOTAL' ? { ...r.mem, checkedAt: now } : r.mem;
    events.push(...r.crosses);
  }
  return { ma, events, errors };
}

const pct = (v, d = 0) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
export function fmtLevel(v) {
  if (v >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  return v >= 1000 ? v.toFixed(0) : v.toPrecision(4);
}
const shortName = (k) => (k === 'TOTAL' ? 'total market' : k.replace(/USDT$/, ''));

/** One push for the crosses found in one run. ma: the memory after the check (for the "Now:" line). */
export function formatCrosses(events, ma) {
  const word = (t) => (t === 'golden' ? 'golden cross' : 'death cross');
  const title = events.length === 1
    ? `${events[0].label} ${word(events[0].type)}: 50-day average ${events[0].type === 'golden' ? 'rose above' : 'fell below'} the 200-day`
    : `Moving averages: ${events.map((e) => `${shortName(e.sym)} ${word(e.type)}`).join(', ')}`;
  const lines = [];
  for (const e of events) {
    const name = e.sym === 'TOTAL' ? 'The total crypto market' : e.label;
    lines.push(`${name} closed ${e.closeDate} at ${fmtLevel(e.price)}. 50-day average ${fmtLevel(e.s50)}, 200-day ${fmtLevel(e.s200)}; price ${Math.abs(e.pctFrom200).toFixed(0)}% ${e.pctFrom200 >= 0 ? 'above' : 'below'} the 200-day.`);
    lines.push(e.flipDays ? `If the price holds at ${fmtLevel(e.price)}, they cross back in ${e.flipDays} day${e.flipDays === 1 ? '' : 's'}.` : `If the price holds, they stay this way for at least ${FLIP_HORIZON_DAYS} days.`);
    lines.push(e.earlier.length
      ? `Earlier ${word(e.type)}es (${e.source} data from ${e.dataFrom.slice(0, 7)}), 90 days later: ${e.earlier.map((x) => `${x.date} ${x.after90Pct == null ? 'n/a' : pct(x.after90Pct)}`).join(', ')}. Too few to rely on.`
      : `No earlier ${word(e.type)} in the ${e.source} data (from ${e.dataFrom.slice(0, 7)}).`);
    if (events.length > 1) lines.push('');
  }
  const types = [...new Set(events.map((e) => e.type))];
  for (const t of types) {
    lines.push(t === 'golden'
      ? 'What it means: the last 50 days averaged higher than the last 200. It lags the price by weeks and describes a rise that has already happened. It is not a forecast.'
      : 'What it means: the last 50 days averaged lower than the last 200. It lags the price by weeks and describes a fall that has already happened. It is not a forecast.');
  }
  const g = EVIDENCE.btc.states.golden, m = (x) => pct(x * 100);
  lines.push(`Tested on BTC (the total market is similar): until 2018, 90 days in a golden-cross state had a median ${m(g.early90.trueMedian)} against ${m(g.early90.falseMedian)} otherwise; since 2019, ${m(g.late90.trueMedian)} against ${m(g.late90.falseMedian)}, no real difference.`);
  const by = (st) => Object.entries(ma).filter(([, v]) => v && v.state === st).sort(([a], [b]) => (a === 'TOTAL') - (b === 'TOTAL')).map(([k]) => shortName(k));
  const golden = by('golden'), death = by('death');
  if (golden.length + death.length) lines.push(`Now: golden ${golden.join(', ') || 'none'}; death ${death.join(', ') || 'none'}.`);
  return { title: title.slice(0, 180), message: lines.join('\n') };
}
