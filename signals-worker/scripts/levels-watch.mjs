// Levels watch: a daily price-levels card for the 8 tracked coins and NEAR, plus a push when price reaches an unusual level.
//
// Kwame, 2026-12-17: "look especially and how to locate and notify me of trade entry levels like the resistance level and
// such so i get an idea of what price ranges to buy or sell and asset. focus on the always tracked and any other coin thats
// most predictable".
//
// Evidence (forecasting lab E059, Binance USD-M 1-minute candles, test period 2025-01 to 2026-11, 9 coins):
//  - The LADDER is calibrated. From the 00:00 UTC close, the price "reached 1 day in 2" sits 0.61 daily moves below (and
//    0.55 above), "1 day in 5" 1.25 below (1.19 above); reached 51% / 21% (buy side) and 50% / 19% (sell side) in 2025-26,
//    every coin within a few points. Same for the next 7 days. A "daily move" is the EWMA (lambda 0.94) of daily returns.
//  - WATCHED LEVELS (yesterday's high/low, last week's high/low, swing highs/lows, 90-day volume nodes) held no more often
//    than any price the same distance away (0 of 8 tests). They are shown with their calibrated chance to be reached, never
//    as a floor, ceiling, buy or sell.
//  - The four v1 trade tests found no reliable edge. A v2 price touch guarantees neither execution nor a reversal.
// So the card gives price levels and odds; the touch push says a coin has reached its "1 day in 5" level for the day.
//
// 2026-12-20 (lab E064): each coin's line now says the move only 1 day in 20 beats, from the same method and the same quantiles.
// A second method, the expected move (expected-move.mjs), is scored silently beside the 24-hour levels in shadow24-YYYY-MM.ndjson.
// It had 2.1% lower error on these nine coins at 00:00 UTC in 2024-26. It replaces nothing until it wins on days still to come
// and Kwame says so (lab experiments/E064-closing-times-one-metric/FORWARD.md).
//
// Runs every 10 minutes (:08). First run after 00:00 UTC sends the card and settles the previous cards' ladders, so the
// card carries its own running record. No D1 writes, no orders.
//
// Kwame 2026-12-21 (lab L52): the card (3.6 KB) and the setups page (1.2 KB) became ONE short message, "Today's map": the 1-in-5 low
// and high per coin, each setup's stage and next step with the chance price trades there today, and what the stages mean. The levels,
// the settling and the silent forward test are unchanged. The other levels (1 in 2, 1 in 20, 7 days, support and resistance) are still
// recorded with every card; LEVELS_STYLE=full sends the long card again. A setups problem never holds the message back.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as reversal from './reversal-watch.mjs';
import { peerSnapshot, peerLines, readPeer } from './alert-peers.mjs';
import { setupSection, shortDay, STAGES } from './setups.mjs';
import { hourlyScale, levelAt } from './expected-move.mjs';

const DAY = 86_400_000, HOUR = 3_600_000;
const FAPI = 'https://fapi.binance.com';
export const COINS = Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HYPE', 'HBAR', 'ARB', 'NEAR']);
export const CFG = Object.freeze({ id: 'levels-watch-v1', lambda: 0.94, swingWindow: 11, swingLookback: 365, volumeHours: 2160, bin: Math.log(1.005),
  minDist: 0.25, maxDist: 3, cardHourUtc: 0, touchPush: true });
const finite = Number.isFinite;

// ---- pure engine (matches lab E059 code/e059.py) -----------------------------------------------------

// sigma[i]: EWMA (lambda) of squared daily log returns through the close of day i, seeded by the sample variance (ddof 1)
// of the first 30 returns. closes oldest first.
export function ewmaSigma(closes, lambda = CFG.lambda) {
  const n = closes.length, out = new Array(n).fill(NaN);
  const r = closes.map((c, i) => (i ? Math.log(c / closes[i - 1]) : NaN));
  const i0 = r.findIndex((x) => finite(x));
  if (i0 < 0 || n - i0 < 31) return out;
  const first = r.slice(i0, i0 + 30); const m = first.reduce((a, b) => a + b, 0) / 30;
  let v = first.reduce((a, b) => a + (b - m) ** 2, 0) / 29; out[i0 + 29] = Math.sqrt(v);
  for (let i = i0 + 30; i < n; i++) { if (finite(r[i])) v = lambda * v + (1 - lambda) * r[i] ** 2; out[i] = Math.sqrt(v); }
  return out;
}

// 11-day centred local extrema of daily lows/highs (pandas rolling(11, center=True) == value).
export function localExtrema(lows, highs, w = CFG.swingWindow) {
  const n = lows.length, h = (w - 1) / 2, mins = new Array(n).fill(false), maxs = new Array(n).fill(false);
  for (let i = h; i < n - h; i++) {
    let mn = Infinity, mx = -Infinity, ok = true;
    for (let j = i - h; j <= i + h; j++) { if (!finite(lows[j]) || !finite(highs[j])) { ok = false; break; } mn = Math.min(mn, lows[j]); mx = Math.max(mx, highs[j]); }
    if (!ok) continue;
    mins[i] = lows[i] === mn; maxs[i] = highs[i] === mx;
  }
  return { mins, maxs };
}

// 90-day volume profile nodes: bins of 0.5% in log price, typical price x quote volume; a node is a bin at least 1.5x the
// median non-empty bin and no smaller than either neighbour. Bin centres returned ascending.
export function volumeNodes(tp, qv, W = CFG.bin) {
  const b = [], v = [];
  for (let i = 0; i < tp.length; i++) if (finite(tp[i]) && finite(qv[i]) && qv[i] > 0) { b.push(Math.floor(Math.log(tp[i]) / W)); v.push(qv[i]); }
  if (b.length < 100) return [];
  const b0 = Math.min(...b), bins = new Array(Math.max(...b) - b0 + 1).fill(0);
  for (let i = 0; i < b.length; i++) bins[b[i] - b0] += v[i];
  const nz = bins.filter((x) => x > 0).sort((x, y) => x - y);
  const med = nz.length % 2 ? nz[(nz.length - 1) / 2] : (nz[nz.length / 2 - 1] + nz[nz.length / 2]) / 2;
  const out = [];
  for (let i = 0; i < bins.length; i++) {
    const l = i ? bins[i - 1] : 0, r = i < bins.length - 1 ? bins[i + 1] : 0;
    if (bins[i] >= 1.5 * med && bins[i] >= l && bins[i] >= r) out.push(Math.exp((i + b0 + 0.5) * W));
  }
  return out;
}

export function nearest(levels, ref, s, side) {
  let best = NaN;
  for (const L of levels) {
    if (side === 'down' && L >= ref * Math.exp(-CFG.maxDist * s) && L <= ref * Math.exp(-CFG.minDist * s)) best = finite(best) ? Math.max(best, L) : L;
    if (side === 'up' && L >= ref * Math.exp(CFG.minDist * s) && L <= ref * Math.exp(CFG.maxDist * s)) best = finite(best) ? Math.min(best, L) : L;
  }
  return best;
}
export function inWindow(L, ref, s, side) {
  if (!finite(L)) return NaN;
  const d = Math.log(L / ref) / s;
  return (side === 'down' && d >= -CFG.maxDist && d <= -CFG.minDist) || (side === 'up' && d >= CFG.minDist && d <= CFG.maxDist) ? L : NaN;
}

const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
// Monday-Sunday week (UTC) key of a day: the Monday's date.
const weekKey = (t) => { const d = new Date(t); const back = (d.getUTCDay() + 6) % 7; return isoDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - back * DAY); };

// daily: [{t (open ms), l, h, c}] closed days, oldest first, the last one is the day just closed (issue = its close).
// hourly: [{t, h, l, c, qv}] the 2160 closed hours before issue.
export function namedLevels(daily, hourly) {
  const n = daily.length, last = daily[n - 1], issueT = last.t + DAY;
  const sig = ewmaSigma(daily.map((x) => x.c)), s = sig[n - 1], ref = last.c;
  if (!(s > 0)) return null;
  // last COMPLETED Monday-Sunday week before the issue day
  const issueWeek = weekKey(issueT); const prevWeek = isoDay(Date.parse(issueWeek + 'T00:00:00Z') - 7 * DAY);
  const wk = daily.filter((x) => weekKey(x.t) === prevWeek);
  const { mins, maxs } = localExtrema(daily.map((x) => x.l), daily.map((x) => x.h));
  // E059: lo_i = max(0, di-365), hi_i = di-5 where di = issue day's index (= n): indices n-365 .. n-6
  const lo = Math.max(0, n - CFG.swingLookback), hi = n - 5;
  const swLo = [], swHi = [];
  for (let i = lo; i < hi; i++) { if (mins[i]) swLo.push(daily[i].l); if (maxs[i]) swHi.push(daily[i].h); }
  const vn = hourly.length > 200 ? volumeNodes(hourly.map((x) => (x.h + x.l + x.c) / 3), hourly.map((x) => x.qv)) : [];
  return {
    ref, s, issueDay: isoDay(issueT),
    levels: {
      'DAY-down': inWindow(last.l, ref, s, 'down'), 'DAY-up': inWindow(last.h, ref, s, 'up'),
      'WEEK-down': wk.length === 7 ? inWindow(Math.min(...wk.map((x) => x.l)), ref, s, 'down') : NaN,
      'WEEK-up': wk.length === 7 ? inWindow(Math.max(...wk.map((x) => x.h)), ref, s, 'up') : NaN,
      'SWING-down': nearest(swLo, ref, s, 'down'), 'SWING-up': nearest(swHi, ref, s, 'up'),
      'VOLUME-down': nearest(vn, ref, s, 'down'), 'VOLUME-up': nearest(vn, ref, s, 'up')
    }
  };
}

// Chance a level at distance d (in daily moves) is reached, from the pooled excursion CDF (99 quantiles, E059 v2).
export function reachProb(dist, side, cdf) {
  const ps = cdf.map((_, i) => (i + 1) / 100);
  const interp = (x) => {
    if (x < cdf[0]) return 0; if (x > cdf[98]) return 1;
    for (let i = 0; i < 98; i++) if (x <= cdf[i + 1]) return ps[i] + (x - cdf[i]) / ((cdf[i + 1] - cdf[i]) || 1) * (ps[i + 1] - ps[i]);
    return 1;
  };
  return side === 'down' ? interp(-dist) : 1 - interp(dist);
}

export function ladderFor(ref, s, Q) {
  const L = (z) => ref * Math.exp(z * s);
  const out = {};
  for (const h of ['24h', '7d']) out[h] = { buy50: L(Q[h].low['0.5']), buy20: L(Q[h].low['0.2']), sell50: L(Q[h].high['0.5']), sell80: L(Q[h].high['0.8']) };
  // the 24-hour move beaten on 1 day in 20, each side (2024-26: 2.6% to 5.6% of days on these coins)
  out['24h'].buy05 = L(Q['24h'].low_cdf[4]); out['24h'].sell95 = L(Q['24h'].high_cdf[94]);
  return out;
}

// The same four 24-hour levels from the expected move. Scored, never shown. Null on any problem: the card does not depend on it.
export function shadowLadder(ref, hourly) {
  try {
    const m = hourlyScale(hourly.slice(-721).map((x) => x.c)); if (!(m > 0)) return null;
    const at = (p, side) => levelAt(ref, m, p, side, 24);
    return { method: 'expected-move-v1', scale: m, buy50: at(0.5, 'low'), buy20: at(0.2, 'low'), sell50: at(0.5, 'high'), sell80: at(0.2, 'high') };
  } catch { return null; }
}
// Pinball loss of four levels against the day's low and high, in log points: lower is better. Lab E064's loss4.
export function ladderLoss(l, ref, lo, hi) {
  const pin = (y, f, q) => (y >= f ? q * (y - f) : (q - 1) * (y - f)), d = Math.max(0, Math.log(ref / lo)), u = Math.max(0, Math.log(hi / ref));
  return (pin(d, Math.log(ref / l.buy50), 0.5) + pin(d, Math.log(ref / l.buy20), 0.8) + pin(u, Math.log(l.sell50 / ref), 0.5) + pin(u, Math.log(l.sell80 / ref), 0.8)) / 4;
}

export function coinCard(coin, daily, hourly, ev) {
  const nl = namedLevels(daily, hourly); if (!nl) return null;
  const Q = ev.ladder.quantiles;
  const lad = ladderFor(nl.ref, nl.s, Q);
  const watched = [];
  for (const [k, L] of Object.entries(nl.levels)) {
    if (!finite(L)) continue;
    const side = k.endsWith('down') ? 'down' : 'up', d = Math.abs(Math.log(L / nl.ref)) / nl.s;
    watched.push({ key: k, level: L, dist: d, p24: reachProb(d, side, Q['24h'][side === 'down' ? 'low_cdf' : 'high_cdf']),
      p7: reachProb(d, side, Q['7d'][side === 'down' ? 'low_cdf' : 'high_cdf']) });
  }
  return { coin, issueDay: nl.issueDay, ref: nl.ref, s: nl.s, ladder: lad, watched, shadow: shadowLadder(nl.ref, hourly) };
}

// ---- wording --------------------------------------------------------------------------------------

export function fmtP(x) {
  if (!finite(x)) return '?';
  if (x >= 1000) return Math.round(x).toLocaleString('en-US');
  if (x >= 100) return x.toFixed(1);
  if (x >= 10) return x.toFixed(2);
  if (x >= 1) return x.toFixed(3);
  return x.toPrecision(4);
}
const NAME = { 'DAY-down': 'yday low', 'DAY-up': 'yday high', 'WEEK-down': 'last-wk low', 'WEEK-up': 'last-wk high', 'SWING-down': 'swing low', 'SWING-up': 'swing high', 'VOLUME-down': 'vol node', 'VOLUME-up': 'vol node' };
const pc = (p) => `${Math.round(100 * p)}%`;

export function cardLines(c) {
  const a = c.ladder['24h'], w = c.ladder['7d'];
  const lines = [`${c.coin} ${fmtP(c.ref)} (1 day in 20: -${(100 * (1 - a.buy05 / c.ref)).toFixed(1)}% or +${(100 * (a.sell95 / c.ref - 1)).toFixed(1)}%)`,
    ` today lower ${fmtP(a.buy50)} | ${fmtP(a.buy20)}  upper ${fmtP(a.sell50)} | ${fmtP(a.sell80)}`,
    ` 7 days lower ${fmtP(w.buy50)} | ${fmtP(w.buy20)}  upper ${fmtP(w.sell50)} | ${fmtP(w.sell80)}`];
  // the same price named twice (a swing high that is also last week's high) is shown once with both names
  const merge = (xs) => {
    const out = [];
    for (const x of xs.sort((a, b) => a.dist - b.dist)) {
      const m = out.find((y) => Math.abs(y.level / x.level - 1) < 1e-9);
      if (m) { m.names.push(NAME[x.key]); m.daily = m.daily && x.key.startsWith('DAY'); } else out.push({ ...x, names: [NAME[x.key]], daily: x.key.startsWith('DAY') });
    }
    return out;
  };
  const down = merge(c.watched.filter((x) => x.key.endsWith('down')));
  const up = merge(c.watched.filter((x) => x.key.endsWith('up')));
  const fmtW = (x) => `${x.names.join(' = ')} ${fmtP(x.level)} (${pc(x.p24)}${x.daily ? '' : `/${pc(x.p7)}`})`;
  if (down.length) lines.push(` support watch: ${down.map(fmtW).join(', ')}`);
  if (up.length) lines.push(` resistance watch: ${up.map(fmtW).join(', ')}`);
  return lines;
}

export function formatCard(cards, record, ev, issueDay, missing = []) {
  const head = `Binance USDT perpetuals, ${issueDay} from 00:00 UTC. Lower = buy side, upper = sell side; each pair shows prices reached about 1 in 2 | 1 in 5 times over that horizon. A touch does not guarantee a fill or reversal.`;
  const body = cards.flatMap(cardLines);
  if (missing.length) body.unshift(`Waiting for data on ${missing.join(', ')}. Retrying separately.`);
  const rates = (t) => `lower ${pc(t.buy50)} | ${pc(t.buy20)}, upper ${pc(t.sell50)} | ${pc(t.sell80)}`;
  const foot = [
    'Watch levels show estimated chances of a touch from midnight (today / within 7 days). None of 8 support or resistance tests showed a reliable bounce advantage over nearby prices.',
    `2025-26 touch rates (E059) over 24h, ${rates(ev.test_rates)}. Over 7 days, ${rates(ev.test_rates_7d)}. No reliable trading edge in the original ladder tests.`
  ];
  if (record && record.n24 > 0) {
    const w = record.w, n7 = record.n7;
    foot.unshift(`Live record since ${record.since}: 24h levels reached ${record.b50}/${record.n24} (1-in-2 lower), ${record.b20}/${record.n24} (1-in-5 lower), ${record.s50}/${record.n24} (1-in-2 upper), ${record.s80}/${record.n24} (1-in-5 upper)` +
      (n7 > 0 ? `; 7-day levels ${w.b50}/${n7}, ${w.b20}/${n7}, ${w.s50}/${n7}, ${w.s80}/${n7}.` : '.'));
  }
  return { title: `Price levels ${issueDay}`, message: [head, ...body, ...foot].join('\n') };
}

// The daily phone message (Kwame 2026-12-21, "not so cluttered so its not overwhelming"): one line per coin, then the setups, then what
// the stages mean. formatCard above is the long version it replaces (LEVELS_STYLE=full brings it back); both show the same levels.
export const MAP_ORDER = Object.freeze(['XLM', 'NEAR', 'BTC', 'ETH', 'SOL', 'XRP', 'HBAR', 'ARB', 'HYPE']);
export function formatMap(cards, { day, record = null, missing = [], setups = null, update = false }) {
  const by = Object.fromEntries(cards.map((c) => [c.coin, c])), out = [];
  if (cards.length) {
    out.push('LOW AND HIGH FOR TODAY', 'Each is reached about 1 day in 5.');
    for (const coin of [...MAP_ORDER, ...cards.map((c) => c.coin).filter((x) => !MAP_ORDER.includes(x))]) {
      const c = by[coin]; if (c) out.push(`${coin} ${fmtP(c.ref)}: ${fmtP(c.ladder['24h'].buy20)} to ${fmtP(c.ladder['24h'].sell80)}`);
    }
  }
  if (missing.length) out.push(`Waiting for data on ${missing.join(', ')}.`);
  if (record?.n24 > 0) out.push(`So far: lows reached ${record.b20} of ${record.n24} times, highs ${record.s80}. Expected about ${Math.round(record.n24 / 5)} each.`);
  if (setups) {
    out.push('', 'SETUPS', '% = chance price trades there today, not that it closes there.');
    out.push(...(setups.lines.length ? setups.lines : [setups.reads?.length ? 'None building.' : 'No reading today.']));
    if (setups.missing?.length && setups.reads?.length) out.push(`No reading for ${setups.missing.join(', ')}.`);
    out.push('', 'STAGES', ...STAGES.map(([name, what]) => `${name}: ${what}`), 'Only the 00:00 UTC close counts. A setup is a map, not a forecast.');
  }
  const news = (setups?.rows || []).filter((r) => r.isNew).map((r) => `${r.coin} ${r.stage}`), extra = news.length - 3;
  return { title: `Today's map ${shortDay(day)}${update ? ' (update)' : ''}${news.length ? `: ${news.slice(0, 3).join(', ')}${extra > 0 ? ` +${extra}` : ''}` : ''}`, message: out.join('\n').trim() };
}
// The chance a price trades in the next 24 hours, on the card's own method, from a coin's daily closes (lab E066: checked on all 14 setup coins).
export function chanceFrom(closes, ev) {
  const s = ewmaSigma(closes).at(-1), ref = closes.at(-1), Q = ev.ladder.quantiles['24h'];
  return (price) => (s > 0 && price > 0 && price !== ref ? reachProb(Math.abs(Math.log(price / ref)) / s, price < ref ? 'down' : 'up', price < ref ? Q.low_cdf : Q.high_cdf) : NaN);
}

// Of the days that touched the 1-in-5 price, the share that went on to the 1-in-20 price by the end of the UTC day
// (lab E066, the curves in use, 14 coins, 2025-26: 404 of 2,022 lows and 434 of 1,882 highs).
const FURTHER = { buy: '1 in 5', sell: '1 in 4' };
export function formatTouches(hits) {
  const lines = hits.map((h) => {
    const buy = h.side === 'buy', side = buy ? 'low' : 'high', past = finite(h.next) && (buy ? h.extreme <= h.next : h.extreme >= h.next);
    return `${h.coin} hit ${fmtP(h.level)}, its 1-in-5 ${side} for today. Now ${fmtP(h.price)}, day ${side} ${fmtP(h.extreme)}.` +
      (!finite(h.next) ? '' : past ? ` That is past ${fmtP(h.next)}, reached 1 day in 20.` : ` Next ${fmtP(h.next)}: about ${FURTHER[h.side]} of these days get there.`);
  });
  lines.push('A touch does not mean price turns here.');
  if (hits.length === 1) {
    const { coin, side, price, level } = hits[0];
    const lower = side === 'buy';
    const where = price === level ? 'at' : price > level ? (lower ? 'back above' : 'above') : (lower ? 'below' : 'back below');
    return { title: `${coin} ${where} 1-in-5 ${lower ? 'low' : 'high'} ${fmtP(level)}`, message: lines.join('\n') };
  }
  const sides = [...new Set(hits.map((h) => h.side))];
  return { title: `Unusual ${sides.length === 2 ? 'moves' : sides[0] === 'buy' ? 'fall' : 'rise'}: ${[...new Set(hits.map((h) => h.coin))].join(', ')}`, message: lines.join('\n') };
}

// Settle a card's 24h ladder from the day's high/low, and a 7-day ladder from the next 7 days.
export function settleLadder(ladder, lo, hi) {
  return { b50: lo <= ladder.buy50, b20: lo <= ladder.buy20, s50: hi >= ladder.sell50, s80: hi >= ladder.sell80 };
}

// ---- job --------------------------------------------------------------------------------------------

const kl = (x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], qv: +x[7], T: +x[6] });

export async function runLevels({ fetchJson, post, dataDir, evidence, now = Date.now(), log = console.log, touchPush = CFG.touchPush, cardLimit = 3900, setups = null, style = 'map', peers = false, clock = Date.now }) {
  mkdirSync(dataDir, { recursive: true });
  const statePath = join(dataDir, 'state.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { cardDay: null, cards: {}, touched: {}, record: null, history: [] };
  const today = isoDay(now), errors = [];
  const sent = [];
  // A dry run returns the candidate state without consuming deliveries or changing the record.
  const save = () => {
    if (!post) return;
    writeFileSync(statePath + '.tmp', JSON.stringify(state));
    renameSync(statePath + '.tmp', statePath);
  };
  // Legacy state could hold an uncompleted delivery without the original message parts.
  if (state.cardsDay === today && !state.pending && state.cardDay !== today) state.cards = {};
  delete state.cardParts;
  if (state.cardsDay !== today) {
    state.cards = {};
    state.touched = {};
    state.cardsDay = today;
    delete state.pending;
  }
  // A retry must use the identical parts, even if a missing coin has since recovered.
  const missing = COINS.filter((coin) => !state.cards[coin]);
  if (!state.pending && missing.length && new Date(now).getUTCHours() >= CFG.cardHourUtc) {
    const cards = [], dailyBy = {};
    // read beside the cards, so slow setups do not add their time to the message
    const reading = setups && state.setupsDay !== today
      ? Promise.resolve().then(() => setups({ fetchJson, now, log, fmt: fmtP, chanceFrom: (closes) => chanceFrom(closes, evidence) }))
        .catch((e) => { log(`setups section failed: ${e.message || e}`); return null; }) : null;
    for (const coin of missing) {
      try {
        const d = (await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${coin}USDT&interval=1d&limit=500`)).map(kl).filter((x) => x.T < now);
        if (!d.length || isoDay(d.at(-1).t + DAY) !== today) throw new Error('daily bars not up to the close');
        if (d.length < 90 || d.some((x, i) => !(x.l > 0 && x.l <= x.c && x.c <= x.h && finite(x.h)) ||
          (i && x.t !== d[i - 1].t + DAY))) throw new Error('incomplete daily history');
        dailyBy[coin] = d;
        const endH = Date.parse(today + 'T00:00:00Z') - 1;
        const h1 = (await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${coin}USDT&interval=1h&endTime=${endH}&limit=1500`)).map(kl);
        const h0 = (await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${coin}USDT&interval=1h&endTime=${h1[0].t - 1}&limit=${CFG.volumeHours - h1.length}`)).map(kl);
        const hourly = [...h0, ...h1].filter((x) => x.T < now).slice(-CFG.volumeHours);
        if (hourly.length !== CFG.volumeHours || hourly.some((x, i) => x.t !== endH + 1 - (CFG.volumeHours - i) * HOUR ||
          !(x.l > 0 && x.l <= x.c && x.c <= x.h && finite(x.h) && finite(x.qv)))) throw new Error('incomplete hourly history');
        const c = coinCard(coin, d, hourly, evidence);
        if (!c) throw new Error('daily scale unavailable');
        cards.push(c);
      } catch (e) { errors.push(`${coin}: ${e.message || e}`); log(`card ${coin} failed: ${e.message || e}`); }
    }
    // settle earlier cards: 24h ladders of their own day, 7-day ladders once all 7 days have closed. Each entry is settled
    // once (its flag is stored), so the running record counts every ladder exactly once even when a run is retried.
    const rec = state.record || { since: today, n24: 0, b50: 0, b20: 0, s50: 0, s80: 0, n7: 0, w: { b50: 0, b20: 0, s50: 0, s80: 0 } };
    // One row per ladder even if a run stops between writing a row and saving the state: rows already on file are not written again.
    const once = (name) => {
      const file = join(dataDir, `${name}-${today.slice(0, 7)}.ndjson`), id = (r) => `${r.coin}|${r.issueDay}|${r.horizon || ''}`, seen = new Set();
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      for (const l of text.split('\n')) { try { if (l) seen.add(id(JSON.parse(l))); } catch { /* a half-written last line */ } }
      if (post && text && !text.endsWith('\n')) appendFileSync(file, '\n');
      return (row) => { if (!post || seen.has(id(row))) return; seen.add(id(row)); appendFileSync(file, JSON.stringify(row) + '\n'); };
    };
    const settledRow = once('settled'), shadowRow = once('shadow24');
    for (const [coin, d] of Object.entries(dailyBy)) {
      const byDay = new Map(d.map((x) => [isoDay(x.t), x]));
      for (const h of state.history.filter((x) => x.coin === coin)) {
        if (!h.settled24 && byDay.has(h.issueDay)) {
          const bar = byDay.get(h.issueDay); h.settled24 = settleLadder(h.ladder['24h'], bar.l, bar.h);
          rec.n24++; for (const k of ['b50', 'b20', 's50', 's80']) rec[k] += h.settled24[k] ? 1 : 0;
          settledRow({ coin, issueDay: h.issueDay, horizon: '24h', ...h.settled24 });
          if (h.shadow) shadowRow({ coin, issueDay: h.issueDay, ref: h.ref, low: bar.l, high: bar.h, live: h.ladder['24h'], shadow: h.shadow,
            hits: { live: h.settled24, shadow: settleLadder(h.shadow, bar.l, bar.h) }, loss: { live: ladderLoss(h.ladder['24h'], h.ref, bar.l, bar.h), shadow: ladderLoss(h.shadow, h.ref, bar.l, bar.h) } });
        }
        const days = Array.from({ length: 7 }, (_, i) => isoDay(Date.parse(h.issueDay + 'T00:00:00Z') + i * DAY));
        if (!h.settled7 && days.every((x) => byDay.has(x))) {
          const bars = days.map((x) => byDay.get(x));
          h.settled7 = settleLadder(h.ladder['7d'], Math.min(...bars.map((b) => b.l)), Math.max(...bars.map((b) => b.h)));
          rec.n7++; for (const k of ['b50', 'b20', 's50', 's80']) rec.w[k] += h.settled7[k] ? 1 : 0;
          settledRow({ coin, issueDay: h.issueDay, horizon: '7d', ...h.settled7 });
        }
      }
    }
    const cutoff = isoDay(Date.parse(today + 'T00:00:00Z') - 30 * DAY);
    state.history = state.history.filter((x) => !(x.settled24 && x.settled7) && x.issueDay >= cutoff);
    for (const c of cards) if (!state.history.some((x) => x.coin === c.coin && x.issueDay === c.issueDay)) state.history.push({ coin: c.coin, issueDay: c.issueDay, ref: c.ref, ladder: c.ladder, shadow: c.shadow || undefined });
    state.record = rec;
    if (cards.length) {
      const supplement = Object.keys(state.cards).length > 0;
      for (const c of cards) state.cards[c.coin] = { ref: c.ref, ladder: c.ladder['24h'], watched: c.watched };
      const late = COINS.filter((coin) => !state.cards[coin]);
      const x = await reading;
      if (x) {
        state.setupsDay = today;
        // the readings as issued, with the distance score that is kept for research and not shown
        try { if (post) appendFileSync(join(dataDir, `setups-${today.slice(0, 7)}.ndjson`), JSON.stringify({ day: today, at: new Date(now).toISOString(), missing: x.missing, record: x.record, reads: x.reads, lines: x.lines }) + '\n'); }
        catch (e) { log(`setups record not written: ${e.message || e}`); }
      }
      let parts;
      if (style === 'full') {
        const msg = formatCard(cards, rec, evidence, today, late);
        if (supplement) msg.title += ' (update)';
        parts = splitMessage(msg, cardLimit);
        if (x) parts.push(...splitMessage(formatMap([], { day: today, setups: x }), cardLimit).map((m) => ({ ...m, title: m.title.replace("Today's map", 'Setups'), priority: 'low' })));
      } else {
        const about = { day: today, record: rec, missing: late, update: supplement }; let msg;
        try { msg = formatMap(cards, { ...about, setups: x }); }                 // damaged setups are left out, not allowed to stop the message
        catch (e) { log(`setups not shown: ${e.message || e}`); msg = formatMap(cards, about); }
        parts = splitMessage(msg, cardLimit);
      }
      state.pending = { cards, parts, sent: 0 };
      save();
    }
  }
  if (state.pending) {
    const batch = state.pending;
    while (post && batch.sent < batch.parts.length) {
      const part = batch.parts[batch.sent];
      try { await post(part); sent.push(part); }
      catch (e) { errors.push(`ntfy card: ${e.message || e}`); break; }
      batch.sent++;
      save();
    }
    if (batch.sent === batch.parts.length) {
      appendFileSync(join(dataDir, `cards-${today.slice(0, 7)}.ndjson`), JSON.stringify({ day: today, cards: batch.cards }) + '\n');
      state.cardDay = today;
      delete state.pending;
      save();
    }
  }
  // 2. touches of today's 1-in-5 levels
  if (touchPush && state.cardsDay === today) {
    const hits = [], cache = {};
    // Optional watch failures never cancel or consume the original level notification.
    const watch = peers && post ? reversal : null;
    const read = typeof peers==='function' ? peers : readPeer;
    const record = entry => {
      appendFileSync(join(dataDir, 'reversals-'+today.slice(0,7)+'.ndjson'),
        JSON.stringify({version:'reversals-v1',run:now,...entry})+'\n',{mode:0o600});
      if (entry.type==='notification') {
        if(entry.ok) sent.push('reversal');
        else errors.push('reversal push unconfirmed');
      }
    };
    for (const [coin, c] of Object.entries(state.cards)) {
      const done = state.touched[coin] || {};
      if (done.buy && done.sell) continue;
      try {
        const start = Date.parse(today + 'T00:00:00Z'), step = 300_000;
        // The active candle's high/low are already traded prices. Exclude later bars and reject stale snapshots.
        const raw = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${coin}USDT&interval=5m&startTime=${start}&limit=300`);
        const k = raw.map(kl).filter((x) => x.t >= start && x.t <= now);
        if (!k.length || k.at(-1).t + step <= now || k.some((x, i) => x.t !== start + i * step ||
          !(x.l > 0 && x.l <= x.c && x.c <= x.h && finite(x.h)))) throw new Error('stale or incomplete bars');
        if (watch) cache[coin] = raw;
        const price = k.at(-1).c;
        for (const [side, level, next] of [['buy', c.ladder.buy20, c.ladder.buy05], ['sell', c.ladder.sell80, c.ladder.sell95]]) {
          if (done[side]) continue;
          const first = k.find((x) => side === 'buy' ? x.l <= level : x.h >= level);
          if (!first) continue;
          const extreme = side === 'buy' ? Math.min(...k.map((x) => x.l)) : Math.max(...k.map((x) => x.h));
          hits.push({ coin, side, level, extreme, firstBar: first.t, price, move: price / c.ref - 1, next });
        }
      } catch (e) { errors.push(`${coin} 5m: ${e.message || e}`); }
    }
    let snapshot = null, extra = [];
    const trackable = watch && hits.length>0 && hits.length<=9;
    const order = trackable ? watch.sequence(hits,state.touched) : null;
    if (trackable) {
      try {
        snapshot = await peerSnapshot({coins:COINS, hits, touched:state.touched, now, read});
        if (peers !== 'record') extra = peerLines(snapshot);
      } catch { log('Optional peer context unavailable'); }
    }
    // Bound the longest possible nine-coin alert.
    for (let i = 0; post && i < hits.length; i += 9) {
      const group = hits.slice(i, i + 9);
      let ok = false, acceptedAt = null;
      const msg = formatTouches(group);
      const combined = [msg.message, ...extra].join('\n');
      const attached = !i && extra.length > 0 && Buffer.byteLength(combined) <= 3900;
      if (attached) msg.message = combined;
      try { await post(msg); ok = true; acceptedAt = new Date(clock()).toISOString(); sent.push('touches'); }
      catch (e) { errors.push(`ntfy touch: ${e.message || e}`); }
      if (ok) {
        for (const h of group) (state.touched[h.coin] ||= {})[h.side] = new Date(now).toISOString();
        if (trackable) {
          try {
            const book = state.reversalV1 ??= watch.newBook();
            const starts = watch.register(book,{hits,order,accepted:Date.parse(acceptedAt),started:now,coins:COINS});
            for (const entry of starts) record(entry);
          } catch { errors.push('reversal start record failed'); }
        }
        save();
      }
      appendFileSync(join(dataDir, `touches-${today.slice(0, 7)}.ndjson`), JSON.stringify({ at: new Date(now).toISOString(), hits: group, pushed: ok, ...(watch ? {acceptedAt,order,peers:snapshot,attached} : {}) }) + '\n');
    }
    if (watch && state.reversalV1?.tracks?.length) {
      try {
        await watch.monitor({book:state.reversalV1,now,clock,cache,read,post,save,record,quiet:peers==='record'});
      } catch { errors.push('optional reversal check failed'); }
    }
  }
  save();
  return { state, sent, errors };
}

export function splitMessage(msg, limit = 3900) {
  if (Buffer.byteLength(msg.message) <= limit) return [msg];
  const lines = msg.message.split('\n'), parts = []; let cur = [];
  for (const l of lines) {
    if (Buffer.byteLength([...cur, l].join('\n')) > limit && cur.length) { parts.push(cur); cur = []; }
    cur.push(l);
  }
  if (cur.length) parts.push(cur);
  return parts.map((p, i) => ({ title: `${msg.title} (${i + 1}/${parts.length})`, message: p.join('\n') }));
}

// ---- CLI ---------------------------------------------------------------------------------------------

// LEVELS_PEERS=off reverts to the old alerts. Unknown values fail closed.
export function peerMode(value = 'context') {
  return ['record','context'].includes(value) ? value : false;
}

async function fetchJsonLive(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-levels-watch/1' } });
      if (res.ok) return await res.json();
      if (res.status < 500 && res.status !== 429) throw new Error(`HTTP ${res.status}`);
    } catch (e) { if (i === tries - 1) throw e; } finally { clearTimeout(t); }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw new Error('fetch failed');
}
function ntfyPoster(topic) {
  return async ({ title, message, priority }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: message, signal: ctrl.signal,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: 'triangular_ruler', Click: 'https://frontiercapitalsignals.com/signals/', ...(priority ? { Priority: priority } : {}) }
      });
      if (!res.ok) throw Object.assign(new Error(`ntfy HTTP ${res.status}`), { rejected:true });
    } finally { clearTimeout(t); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const here = dirname(fileURLToPath(import.meta.url));
  const evidence = JSON.parse(readFileSync(join(here, 'levels-evidence.json'), 'utf8'));
  const topic = process.env.NTFY_TOPIC;
  runLevels({ fetchJson: fetchJsonLive, peers: peerMode(process.env.LEVELS_PEERS), post: process.env.LEVELS_PUSH !== 'off' && topic ? ntfyPoster(topic) : null,
    dataDir: process.env.LEVELS_DATA_DIR || '/var/lib/fcs-levels-watch', evidence, touchPush: process.env.LEVELS_TOUCH_PUSH !== 'off',
    setups: process.env.LEVELS_SETUPS !== 'off' ? setupSection : null, style: process.env.LEVELS_STYLE === 'full' ? 'full' : 'map' })
    .then(({ sent, errors }) => { console.log(`sent ${sent.length}, errors ${errors.length}${errors.length ? ': ' + errors.join('; ') : ''}`); process.exit(errors.length > 4 ? 1 : 0); })
    .catch((e) => { console.error(`levels-watch failed: ${e?.stack || e}`); process.exit(1); });
}
