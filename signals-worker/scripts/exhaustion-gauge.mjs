// Volume exhaustion across the whole market, plus the recent prints behind it.
// User-requested 2026-09-26: "volume exhaustion seems to be a good metric to
// let me know when to sell. lets try tracking that more accurately for all the
// assets and market in general if possible."
//
// Pure. The live scanner hands this every coin's hourly bars and gets numbers
// back; nothing here fetches or writes. What the numbers MEAN was measured
// before any of it was built (docs/research-2026-09-26/EXHAUSTION.md, 478
// Binance pairs, Jan 2024 - Sep 2026), and the answer is different at the two
// scales, which is the most useful thing this module can say:
//
//   ONE SMALLER COIN printing exhaustion has been followed by underperformance:
//   about -3% against the market over 24h, holding in both halves of the
//   history. That is a sell signal, and SURGE_CONFIGS carries it.
//
//   THE MARKET AS A WHOLE surging on volume in a rally has been followed by
//   MORE upside, not less: +2.7% over 3 days and +4.8% over a week for the
//   equal-weight market (both halves positive, 30 days in the sample). And a
//   crowd of coins printing exhaustion at the same time has not marked market
//   tops either way. So the market gauge is context, never a sell alert.
//
// The same split shows up by coin size: in the deepest books (BTC, ETH, SOL,
// XRP, HBAR, ARB and ~40 more) a volume surge has been continuation, not a top.
import { surgeFeatures, surgeConfigMatches, SURGE_CONFIGS } from '../worker.js';
import { changeLadder, formatLadder, formatPct, formatPrice } from './price-change.mjs';

export const GAUGE_LOOKBACK_HOURS = 24;
export const MAJOR_LIQUIDITY_30D = 400_000;   // median hourly quote volume, USD
// A coin this large is treated as major however thin its Binance book is
// (2026-10-01, docs/research-2026-10-01/EXHAUSTION_SQUEEZES.md): the same
// ceiling SURGE_CONFIGS puts on the per-coin rule.
export const MAJOR_MARKET_CAP = 500_000_000;

// Measured reference levels for the breadth reading (share of scanned coins
// with a print in the trailing 24h), so a reader can tell a busy day from an
// ordinary one.
export const BREADTH_REFERENCE = Object.freeze({ median: 0.031, p90: 0.089, p97: 0.157 });
export const MARKET_SURGE = Object.freeze({ minVolumeZ: 1.5, minRun72Z: 1.5 });

// The headline numbers the dashboard and alerts quote. Every one is an
// out-of-sample-checked measurement from the research above, not a target.
export const EXHAUSTION_EVIDENCE = Object.freeze({
  period: 'Jan 2024 to Sep 2026, 478 Binance pairs, hourly',
  byTier: {
    thin: { excess24: -5.32, excess72: -6.54, fellShare24: 0.78, note: 'hourly volume under about $33K' },
    mid: { excess24: -2.82, excess72: -3.02, fellShare24: 0.70, note: 'the middle of the market' },
    major: { excess24: -0.27, excess72: 0.59, fellShare24: 0.55, note: 'no reliable effect; surges here have tended to continue' }
  },
  bothRules: { excess24: -4.62, excess72: -5.42, fellShare24: 0.76, medianMove24: -7.35, pokedHigherShare24: 0.66, medianPokeHigher24: 7.9 },
  // What an alert quotes: the record for exactly its case, which rules fired
  // and the coin's size. Every cell held in both halves of the history.
  byCase: {
    'both|thin': { n: 2288, excess24: -6.65, fellShare24: 0.80, pokedHigherShare24: 0.63, medianPokeHigher24: 7.6 },
    'both|mid': { n: 2857, excess24: -3.91, fellShare24: 0.73, pokedHigherShare24: 0.67, medianPokeHigher24: 8.3 },
    'perCoinOnly|thin': { n: 2052, excess24: -3.50, fellShare24: 0.75, pokedHigherShare24: 0.72, medianPokeHigher24: 5.8 },
    'perCoinOnly|mid': { n: 4415, excess24: -1.95, fellShare24: 0.65, pokedHigherShare24: 0.80, medianPokeHigher24: 6.8 },
    'rule20Only|thin': { n: 938, excess24: -2.86, fellShare24: 0.74, pokedHigherShare24: 0.63, medianPokeHigher24: 5.4 },
    'rule20Only|mid': { n: 1208, excess24: -2.71, fellShare24: 0.70, pokedHigherShare24: 0.70, medianPokeHigher24: 6.3 }
  },
  market: { surgeInRally72: 2.74, surgeInRally168: 4.83, days: 30 },
  // 2026-10-01 (docs/research-2026-10-01/EXHAUSTION_SQUEEZES.md), 456 coins
  // with a Binance perpetual incl. delisted, Jan 2024 - Oct 2026, prints that
  // live-scan could push. Large coins by market cap but thin on Binance:
  largeCap: { n: 719, excess24: -1.7, fellShare24: 0.61 },
  // Where a print sits in the coin's run: how many prints it had in the 72h
  // before. Later prints faded MORE and also ran away more often; both held in
  // each half of the history, which is why repeats are still pushed.
  byRunPosition: {
    first: { n: 4326, medianExcess24: -5.0, ripShare24: 0.049 },
    early: { n: 3513, medianExcess24: -7.5, ripShare24: 0.077 },   // 2nd to 4th
    late: { n: 983, medianExcess24: -11.4, ripShare24: 0.122 }     // 5th onward
  }
});

// What breadth counts: the per-coin rule's feature test on EVERY tier, exactly
// as the research defined it. The liquidity cut is a decision about alerting,
// not about what counts as a print.
const BREADTH_TEST = Object.freeze({ minRatio: 0, minVolZ: 3, minBarZ: 3, minRun24Z: 1.5, requireRising: true });

const EXHAUSTION_CONFIGS = SURGE_CONFIGS.filter((c) => c.dir === -1 && c.proven);

export function tierOf(liquidity30d, marketCap = null) {
  if (Number.isFinite(marketCap) && marketCap >= MAJOR_MARKET_CAP) return 'major';
  if (!Number.isFinite(liquidity30d)) return null;
  return liquidity30d >= MAJOR_LIQUIDITY_30D ? 'major' : liquidity30d < 33_000 ? 'thin' : 'mid';
}

// Every print in the last `lookback` CLOSED bars of one coin. The final bar is
// still forming and is never read, the same rule scanSurgeConfigs follows.
export function recentPrints(symbol, bars, { lookback = GAUGE_LOOKBACK_HOURS, marketCap = null } = {}) {
  const out = [];
  if (!Array.isArray(bars) || bars.length < 3) return out;
  const last = bars.length - 2;
  for (let i = last; i > last - lookback && i >= 0; i--) {
    const f = surgeFeatures(bars, i);
    if (!f) continue;
    f.marketCap = Number.isFinite(marketCap) ? marketCap : null;
    const configs = EXHAUSTION_CONFIGS.filter((c) => surgeConfigMatches(c, f)).map((c) => c.id);
    const breadthHit = surgeConfigMatches(BREADTH_TEST, f);
    if (!configs.length && !breadthHit) continue;
    out.push({
      symbol, at: f.at, close: f.close, ratio: f.ratio, tradeRatio: f.tradeRatio, barPct: f.barPct,
      volZ: f.volZ, barZ: f.barZ, run24Z: f.run24Z, liquidity30d: f.liquidity30d,
      marketCap: f.marketCap, tier: tierOf(f.liquidity30d, f.marketCap), configs, breadthHit
    });
  }
  return out;
}

// The latest closed bar's calibrated reading for one coin, printed or not, so
// a coin you hold can show "quiet" as well as "exhausted".
export function latestReading(symbol, bars, { marketCap = null } = {}) {
  if (!Array.isArray(bars) || bars.length < 3) return null;
  const f = surgeFeatures(bars, bars.length - 2);
  if (!f) return null;
  const price = bars[bars.length - 1].close;
  return {
    symbol, at: f.at, price, barPct: f.barPct, volZ: f.volZ, barZ: f.barZ, run24Z: f.run24Z,
    liquidity30d: f.liquidity30d, marketCap: Number.isFinite(marketCap) ? marketCap : null, tier: tierOf(f.liquidity30d, marketCap)
  };
}

function meanSd(xs) {
  const n = xs.length;
  if (n < 2) return { mean: null, sd: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  return { mean, sd: Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) };
}

// Market-wide reading at the last closed hour, built the way the research built
// it: an equal-weight index of every coin with a full window (a listing's first
// month is its own regime and stays out), aggregate quote volume across every
// coin, and breadth from each coin's recent prints.
export function marketGauge(barsBySymbol, printsBySymbol = {}, { minCoins = 30, window = 720 } = {}) {
  const byHour = new Map();
  let indexCoins = 0;
  for (const bars of Object.values(barsBySymbol || {})) {
    if (!Array.isArray(bars) || bars.length < 3) continue;
    const closed = bars.slice(0, -1);
    const inIndex = closed.length >= window;
    if (inIndex) indexCoins++;
    for (let i = 0; i < closed.length; i++) {
      const b = closed[i];
      let h = byHour.get(b.openTime);
      if (!h) { h = { qv: 0, retSum: 0, retN: 0 }; byHour.set(b.openTime, h); }
      if (Number.isFinite(b.quoteVolume) && b.quoteVolume > 0) h.qv += b.quoteVolume;
      if (inIndex && i > 0 && closed[i - 1].close > 0 && b.close > 0) {
        h.retSum += Math.max(-0.5, Math.min(0.5, b.close / closed[i - 1].close - 1));
        h.retN++;
      }
    }
  }
  const times = [...byHour.keys()].sort();
  const n = times.length;
  const empty = { at: times[n - 1] || null, scanned: 0, breadth: null, prints24h: 0, aggVolumeZ: null, marketRun72Z: null, marketRet24Pct: null, indexCoins };
  if (n < 2) return empty;
  const logRet = times.map((t) => { const h = byHour.get(t); return h.retN >= minCoins ? Math.log1p(h.retSum / h.retN) : 0; });
  const logIdx = new Array(n).fill(0);
  for (let i = 1; i < n; i++) logIdx[i] = logIdx[i - 1] + logRet[i];
  const lqv = times.map((t) => { const q = byHour.get(t).qv; return q > 0 ? Math.log(q) : null; });
  const lqv24 = lqv.map((_, i) => {
    if (i < 23) return null;
    const w = lqv.slice(i - 23, i + 1);
    return w.every((x) => x != null) ? w.reduce((a, b) => a + b, 0) / 24 : null;
  });
  const t = n - 1;
  const ref = lqv24.slice(Math.max(0, t - 24 - window + 1), Math.max(0, t - 24 + 1)).filter((x) => x != null);
  const v = meanSd(ref);
  const aggVolumeZ = ref.length >= window / 2 && v.sd > 0 && lqv24[t] != null ? (lqv24[t] - v.mean) / v.sd : null;
  const sigWin = logRet.slice(Math.max(1, t - window), t);
  const s = meanSd(sigWin);
  const marketRun72Z = t >= 72 && sigWin.length >= window / 2 && s.sd > 0 ? (logIdx[t] - logIdx[t - 72]) / (s.sd * Math.sqrt(72)) : null;
  const marketRet24Pct = t >= 24 ? (Math.exp(logIdx[t] - logIdx[t - 24]) - 1) * 100 : null;

  let scanned = 0, hitCoins = 0, prints24h = 0;
  for (const [sym, bars] of Object.entries(barsBySymbol || {})) {
    if (!Array.isArray(bars) || bars.length < 400) continue;   // calibrated features need half a window
    scanned++;
    const p = (printsBySymbol[sym] || []).filter((x) => x.breadthHit);
    if (p.length) { hitCoins++; prints24h += p.length; }
  }
  return {
    at: times[t], scanned, indexCoins,
    breadth: scanned ? hitCoins / scanned : null, prints24h,
    aggVolumeZ, marketRun72Z, marketRet24Pct
  };
}

// Plain-language state for the dashboard. It describes what is happening and
// what has historically followed, and it never calls a market top: the
// research found no market-level reading that did.
export function describeGauge(g) {
  if (!g || g.breadth == null) return { state: 'unknown', headline: 'Not enough history yet to read the market.', detail: '' };
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const surge = Number.isFinite(g.aggVolumeZ) && Number.isFinite(g.marketRun72Z)
    && g.aggVolumeZ >= MARKET_SURGE.minVolumeZ && g.marketRun72Z >= MARKET_SURGE.minRun72Z;
  const busy = g.breadth >= BREADTH_REFERENCE.p90;
  const breadthLine = `${pct(g.breadth)} of ${g.scanned} coins printed exhaustion in the last 24 hours (a typical day is ${pct(BREADTH_REFERENCE.median)}).`;
  if (surge) {
    return {
      state: 'surge-in-rally',
      headline: 'The whole market is surging on heavy volume.',
      detail: `${breadthLine} Across the history tested, days like this were followed by more upside for the market as a whole (+${EXHAUSTION_EVIDENCE.market.surgeInRally72}% over 3 days on average), not a top. Exhaustion on individual smaller coins still means what it means.`
    };
  }
  if (busy) {
    return {
      state: 'crowded',
      headline: 'Lots of smaller coins are printing exhaustion at once.',
      detail: `${breadthLine} Each print is a warning for that coin. A crowd of them has not reliably marked a top for the market as a whole.`
    };
  }
  return { state: 'normal', headline: 'Ordinary conditions.', detail: breadthLine };
}

// Hourly closes as a price series, stamped at each bar's CLOSE, plus the
// forming bar's latest price as "now", for the anchored change ladder.
export function priceSeries(bars, nowTs) {
  const s = bars.slice(0, -1).map((b) => ({ ts: Date.parse(b.openTime) + 3_600_000, price: b.close }));
  if (bars.length) s.push({ ts: nowTs, price: bars[bars.length - 1].close });
  return s;
}

export function hourLabel(openTime) {
  return `${new Date(openTime).toISOString().slice(11, 13)}:00 UTC hour`;
}

function runPct(bars, idx, hours) {
  const a = bars[idx - hours];
  return a && a.close > 0 ? (bars[idx].close / a.close - 1) * 100 : null;
}

// Market caps (CoinGecko rows or the D1 supply snapshot) matched to Binance
// symbols for live-scan. A match must agree with the Binance price within
// `tolerance`, so a coin sharing a ticker with a different one is skipped.
// Binance lists some tokens per 1,000 or 1,000,000 units (1000SATS, 1MBABYDOGE).
export function binanceDenomination(sym) {
  const m = /^(1000000|1000|1M)(.+)$/.exec(sym);
  return m ? { base: m[2], mult: m[1] === '1000' ? 1e3 : 1e6 } : { base: sym, mult: 1 };
}

export function matchMarketCaps(rows, priceBySymbol, { priceKey = 'current_price', capKey = 'market_cap', tolerance = 0.2, rescale = false } = {}) {
  const bySymbol = new Map();
  for (const r of rows || []) {
    const k = String(r.symbol || '').toUpperCase();
    if (!bySymbol.has(k)) bySymbol.set(k, []);
    bySymbol.get(k).push(r);
  }
  const out = {};
  for (const [sym, binPrice] of Object.entries(priceBySymbol || {})) {
    const { base, mult } = binanceDenomination(sym);
    for (const r of bySymbol.get(base) || []) {
      const ref = Number(r[priceKey]) * mult, cap = Number(r[capKey]);
      if (!(ref > 0) || !(cap > 0) || !(binPrice > 0)) continue;
      const ratio = binPrice / ref;
      if (ratio < 1 - tolerance || ratio > 1 / (1 - tolerance)) continue;
      out[sym] = rescale ? cap * ratio : cap;
      break;
    }
  }
  return out;
}

// Binance "bStocks": tokenized US stocks and ETFs (TSLAB, NVDAB, SPYB, 3x
// ETFs like SOXLB), listed as ordinary USDT spot pairs since June 2026. They
// are not crypto: they follow stock prices and the US session, so they stay
// out of every crypto scan, index and record (found 2026-10-01, when 65 silent
// candidate casts had already landed on 13 of them). Binance marks them no
// differently from coins, so live-scan asks CoinGecko's tokenized-stock list
// each run and falls back to these, every one current on 2026-10-01.
export const KNOWN_TOKENIZED_STOCKS = new Set(['AAOIB', 'AAPLB', 'ADBEB', 'AMATB', 'AMDB', 'AMZNB', 'ARMB', 'ASMLB', 'ASTSB', 'AVGOB',
  'AXTIB', 'BABAB', 'BEB', 'BMNRB', 'BNCB', 'CBRSB', 'COHRB', 'COINB', 'CRCLB', 'CRDOB', 'CRWVB', 'CYPHB', 'DELLB', 'DJTB', 'DRAMB',
  'EWYB', 'FLNCB', 'GLWB', 'GMEB', 'GOOGLB', 'HOODB', 'INTCB', 'INTWB', 'IRENB', 'KORUB', 'LITEB', 'METAB', 'MRVLB', 'MSFTB', 'MSTRB',
  'MUB', 'NBISB', 'NFLXB', 'NOKB', 'NVDAB', 'ORCLB', 'PLTRB', 'QCOMB', 'RKLBB', 'SKHYB', 'SNDKB', 'SNXXB', 'SOXLB', 'SOXSB', 'SPCXB',
  'SPYB', 'TQQQB', 'TSLAB', 'TSMB', 'USARB', 'WDCB']);

// Symbols CoinGecko lists as tokenized stocks, from its tokenized-stock
// category rows. The name check keeps a coin that merely shares a ticker out.
export function tokenizedStockSymbols(rows) {
  const out = new Set(KNOWN_TOKENIZED_STOCKS);
  for (const r of rows || []) {
    if (/tokenized stock|bstocks/i.test(String(r.name || ''))) out.add(String(r.symbol || '').toUpperCase());
  }
  return out;
}

function formatCap(x) {
  return x >= 1e9 ? `$${(x / 1e9).toFixed(1)}B` : `$${Math.round(x / 1e6)}M`;
}

// Where this print sits in the coin's current run, read from the bars already
// in hand: every exhaustion print in the 72 hours before it. A repeat is still
// pushed, because later prints have faded more, not less; what changes is that
// they have also run away more often, and the reader should know which this is.
export function runPosition(symbol, bars, f) {
  const earlier = recentPrints(symbol, bars, { lookback: 73, marketCap: f.marketCap })
    .filter((p) => p.configs.length && p.at < f.at);
  const r = EXHAUSTION_EVIDENCE.byRunPosition;
  const oneIn = (share) => Math.max(2, Math.round(1 / share));
  if (!earlier.length) {
    return `This is the first exhaustion print on ${symbol} in 72 hours. First prints have faded least (median ${formatPct(r.first.medianExcess24)} against the market over a day), and about 1 in ${oneIn(r.first.ripShare24)} instead ran 20% or more past it.`;
  }
  const first = earlier[earlier.length - 1];
  const nth = earlier.length + 1;
  const ev = nth >= 5 ? r.late : r.early;
  const now = bars[bars.length - 1].close;
  const since = first.close > 0 ? ` at ${formatPrice(first.close)}, ${formatPct((now / first.close - 1) * 100)} since` : '';
  return `This is exhaustion print ${nth} on ${symbol} in 72 hours (not every print is pushed); the first was the ${hourLabel(first.at)} on ${new Date(first.at).toISOString().slice(5, 10)}${since}. `
    + `Prints this deep into a run have faded more (median ${formatPct(ev.medianExcess24)} against the market over a day) but about 1 in ${oneIn(ev.ripShare24)} kept running 20% or more past it.`;
}

// ---- strength --------------------------------------------------------------
// Owner decision L42 (2026-12-11; fcs-forecasting-lab E054 and E056): how many of
// five warning signs an exhaustion alert carries. One point each for volume 100x
// normal, an hour up 10%, a thin coin, a market that is not already up 2.5% on the
// day, and futures at least 0.69% below spot; one point off when futures sit above
// spot. The gap cutoffs are 2023-24's lowest and highest fifths.
//
// It grades how often the coin is lower three days later. It does NOT say how far
// the coin may run first: about 4 in 10 trade 20% higher within two weeks at every
// strength, which is why the text says so and never calls it a short.
// Deepest-book coins ('major') get no grade: there were too few to grade.
export const STRENGTH_RULES = Object.freeze({ hugeVolume: 100, bigHourPct: 10, thinLiquidity: 33_000, marketRise24: 0.025, gapBelow: -0.00686, gapAbove: 0.00048 });
// Every alert the current rules would have pushed on thin and mid-size coins,
// delisted included, index = strength. Coins with a futures reading grade 0 to 5
// (0 and 1 behave alike and are pooled), the rest 0 to 4.
export const STRENGTH_EVIDENCE = Object.freeze({
  period: 'Jan 2023 to Oct 2026', ordinaryLower72: 0.55, run20: 0.41,
  withFutures: [{ n: 2959, lower72: 0.66 }, { n: 2959, lower72: 0.66 }, { n: 1855, lower72: 0.74 }, { n: 1573, lower72: 0.80 }, { n: 988, lower72: 0.83 }, { n: 401, lower72: 0.87 }],
  spotOnly: [{ n: 527, lower72: 0.64 }, { n: 2584, lower72: 0.72 }, { n: 3693, lower72: 0.75 }, { n: 1953, lower72: 0.82 }, { n: 793, lower72: 0.85 }]
});

// The typical coin's move over the 24 hours to the close of the bar that opened at
// `at`: the median coin that traded $20k+ in both hours, as a fraction.
export function marketMedian24(barsBySymbol, at, { minCoins = 20, minVolume = 20_000 } = {}) {
  const t = Date.parse(at);
  const from = new Date(t - 24 * 3_600_000).toISOString();
  const moves = [];
  for (const bars of Object.values(barsBySymbol || {})) {
    if (!Array.isArray(bars)) continue;
    let a = null, b = null;
    for (let i = bars.length - 1; i >= 0 && !(a && b); i--) {
      if (bars[i].openTime === at) b = bars[i];
      else if (bars[i].openTime === from) a = bars[i];
      else if (bars[i].openTime < from) break;
    }
    if (a && b && a.close > 0 && b.close > 0 && a.quoteVolume >= minVolume && b.quoteVolume >= minVolume) moves.push(b.close / a.close - 1);
  }
  if (moves.length < minCoins) return null;
  moves.sort((x, y) => x - y);
  const m = moves.length >> 1;
  return moves.length % 2 ? moves[m] : (moves[m - 1] + moves[m]) / 2;
}

export function exhaustionStrength(f, { marketMove24 = null, futuresGap = null } = {}) {
  const tier = tierOf(f?.liquidity30d, f?.marketCap);
  if (!f || tier == null || tier === 'major') return null;
  const R = STRENGTH_RULES;
  const hasGap = Number.isFinite(futuresGap);
  const parts = {
    volume: f.ratio >= R.hugeVolume,
    hour: f.barPct >= R.bigHourPct,
    thin: f.liquidity30d < R.thinLiquidity,
    market: Number.isFinite(marketMove24) ? marketMove24 <= R.marketRise24 : null,
    gap: hasGap ? (futuresGap <= R.gapBelow ? 1 : futuresGap >= R.gapAbove ? -1 : 0) : null
  };
  const max = hasGap ? 5 : 4;
  const score = Math.max(0, [parts.volume, parts.hour, parts.thin, parts.market].filter(Boolean).length + (parts.gap ?? 0));
  const record = (hasGap ? STRENGTH_EVIDENCE.withFutures : STRENGTH_EVIDENCE.spotOnly)[score];
  return { score, max, parts, futuresGap: hasGap ? futuresGap : null, marketMove24: Number.isFinite(marketMove24) ? marketMove24 : null, record };
}

export const strengthLabel = (s) => `strength ${s.score}/${s.max}`;
export const strengthShort = (s) => `${strengthLabel(s)} (past alerts like it: lower in 3 days ${Math.round(s.record.lower72 * 100)}% of the time)`;

export function strengthLines(s) {
  const E = STRENGTH_EVIDENCE;
  const yes = (v) => (v == null ? 'not known' : v ? 'yes' : 'no');
  const g = s.futuresGap;
  const gap = g == null ? 'futures well below spot (no futures reading)'
    : `futures well below spot (${s.parts.gap === 1 ? 'yes' : s.parts.gap === -1 ? 'no, above it, which takes one off' : 'no'}${s.parts.gap === -1 ? '' : `: ${Math.abs(g * 100).toFixed(2)}% ${g < 0 ? 'below' : 'above'}`})`;
  return [
    `Strength ${s.score} of ${s.max}. Past alerts like it were lower three days later ${Math.round(s.record.lower72 * 100)}% of the time (${s.record.n.toLocaleString('en-US')} since 2023; an ordinary hour: ${Math.round(E.ordinaryLower72 * 100)}%). About ${Math.round(E.run20 * 10)} in 10 still traded 20% higher at some point within two weeks.`,
    `The signs: volume 100x normal (${yes(s.parts.volume)}), hour up 10% (${yes(s.parts.hour)}), thinly traded (${yes(s.parts.thin)}), market not up 2.5% on the day (${yes(s.parts.market)}), ${gap}.`
  ];
}

// The message every exhaustion alert carries: the print with its anchors
// stated, the move since then as a ladder, and what has followed prints like
// it, taken from the measured record for coins of the same size.
export function exhaustionAlertBody(h, bars, gateWhy, { rulesFired = [], nowTs = Date.now(), strength = null } = {}) {
  const f = h.features;
  const idx = bars.length - 2;
  const tier = tierOf(f.liquidity30d, f.marketCap) || 'mid';
  const r24 = runPct(bars, idx, 24);
  const lines = [];
  lines.push(`${h.symbol} ${formatPrice(bars[bars.length - 1].close)} now.`);
  if (strength && tier !== 'major') lines.push(...strengthLines(strength), '');
  lines.push(`The ${hourLabel(f.at)} closed ${formatPct(f.barPct)} (open to close)`
    + (Number.isFinite(f.volZ) ? ` on volume ${f.volZ.toFixed(1)} standard deviations above its own 30-day norm` : '')
    + ` and ${f.ratio.toFixed(1)}x its 48h median`
    + (r24 != null ? `, after ${formatPct(r24)} over the 24 hours to that close.` : '.'));
  const ladder = formatLadder(changeLadder(priceSeries(bars, nowTs), { nowTs, horizonsMin: [60, 360, 1440] }));
  if (ladder.length) lines.push('Since then and before:', ...ladder);
  lines.push('');
  const both = rulesFired.includes('exhaustion20') && rulesFired.includes('exhaustion_calibrated');
  const kind = both ? 'both' : rulesFired.includes('exhaustion_calibrated') ? 'perCoinOnly' : 'rule20Only';
  if (tier === 'major' && !(f.liquidity30d >= MAJOR_LIQUIDITY_30D)) {
    const ev = EXHAUSTION_EVIDENCE.largeCap;
    lines.push(`This is a large coin (about ${formatCap(f.marketCap)} market cap) even though it trades thinly on Binance. On coins this size a print like this has only weakly been followed by weakness (${formatPct(ev.excess24)} against the market over a day; the coin fell in ${Math.round(ev.fellShare24 * 100)}% of ${ev.n.toLocaleString('en-US')} past cases). Treat it as a caution, not a sell signal.`);
    lines.push(pathRiskSentence(EXHAUSTION_PATH_RISK.all, { pooled: true }));
  } else if (tier === 'major') {
    lines.push(`This is one of the most liquid coins, and on those a print like this has not reliably been followed by weakness (${formatPct(EXHAUSTION_EVIDENCE.byTier.major.excess24)} against the market over a day). Treat it as a caution, not a sell signal.`);
    lines.push(pathRiskSentence(EXHAUSTION_PATH_RISK.byCase.major));
  } else {
    const ev = EXHAUSTION_EVIDENCE.byCase[`${kind}|${tier}`];
    const size = tier === 'thin' ? 'thin-volume' : 'mid-size';
    const lead = both ? `Both exhaustion rules fired. On ${size} coins that combination` : `On ${size} coins a print like this`;
    lines.push(`${lead} has been followed by trailing the market by ${Math.abs(ev.excess24).toFixed(1)}% over the next day, and the coin fell outright in ${Math.round(ev.fellShare24 * 100)}% of ${ev.n.toLocaleString('en-US')} past cases.`);
    lines.push('This is a 24-hour weakness warning, not a short entry.');
    const path = EXHAUSTION_PATH_RISK.byCase[`${kind}|${tier}`];
    lines.push(pathRiskSentence(path || EXHAUSTION_PATH_RISK.all, { pooled: !path }));
    const run = runPosition(h.symbol, bars, f);
    if (run) lines.push(run);
  }
  lines.push(`Basis: ${gateWhy}. Not financial advice.`);
  return lines.join('\n');
}

// The path before the fade, measured 2026-10-12/13 (NEAR/RED liquidation review,
// reports/scenarios/2026-10-12-near-red): every alert the CURRENT rules would have
// pushed, Jan 2023 - Oct 2026 (9,902 of them on coins with a USDT perpetual), entry
// at the perp price 5 minutes after the alert hour closed, highest MARK price over
// the next 24 hours. "ran85" is the share that went at least 8.5% above that price at
// some point (the study's 10x proxy, not an account liquidation level); "ran15"
// is the share that went 15%+. It is
// any-time, not "before the fall": against a 5% profit target the 8.5% move came
// first in about 3 alerts in 10. Similar in 2023-24 and 2025-26 (39% / 44%).
export const EXHAUSTION_PATH_RISK = Object.freeze({
  period: 'Jan 2023 to Oct 2026, futures mark price, 24h after the alert',
  all: { n: 9902, ran85: 0.42, ran15: 0.26 },
  byCase: {
    'both|thin': { n: 2535, ran85: 0.47, ran15: 0.32 },
    'both|mid': { n: 2851, ran85: 0.45, ran15: 0.28 },
    'perCoinOnly|thin': { n: 673, ran85: 0.39, ran15: 0.24 },
    'perCoinOnly|mid': { n: 1241, ran85: 0.38, ran15: 0.22 },
    'rule20Only|thin': { n: 758, ran85: 0.40, ran15: 0.24 },
    'rule20Only|mid': { n: 1395, ran85: 0.38, ran15: 0.21 },
    major: { n: 449, ran85: 0.34, ran15: 0.18 }
  }
});

// Ten-based wording a phone notification can be read at a glance by.
export function pathRiskSentence(p, { pooled = false } = {}) {
  const frequency = (x) => x > 0 && x < 0.05 ? 'fewer than 1 in 10' : `about ${Math.round(x * 10)} in 10`;
  const cohort = pooled ? 'the pooled historical sample' : 'this historical comparison group';
  return `Upside can continue. In ${frequency(p.ran85)} events in ${cohort}, the futures mark price rose 8.5% or more above a modeled entry at some point within 24 hours, `
    + `and 15% or more in ${frequency(p.ran15)}. `
    + `Reference: the futures open five minutes after the signal hour closed. These are historical frequencies, not the odds for this alert or the chance of rising before a decline.`;
}
