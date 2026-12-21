// Cross-sectional expected-return lane: coefficient fitting, forecast logging,
// maturity scoring, and the economic-edge evidence the publication gate reads.
//
// WHY THIS EXISTS
//
// The production confluence model scores each asset against absolute constants
// ("RSI >= 70 is bearish") with hand-assigned weights. Over the first 9,524
// independent outcomes of the v7 ledger it scored below its own no-skill
// baseline in both asset classes, and its bearish calls carried a HIGHER mean
// forward return than its bullish ones. Two of its hard-coded rules were
// measured against this project's own 8-year daily archive and found inverted
// (see the deletion note in worker.js's confluence()).
//
// The failure is structural, not a matter of tuning. Three things were wrong:
//
//   1. Absolute thresholds. A constant cannot mean the same thing in a bull
//      and a bear tape. Peer rank can.
//   2. Hard-coded signs. A rule file cannot notice that it has become
//      backwards. A rolling regression can, and does so without anyone
//      editing anything.
//   3. Direction as the target. On our archive the top cross-sectional
//      momentum quintile earned +2.11%/week against a +1.26% universe mean
//      while its hit rate, 46%, matched every other quintile's. The edge is
//      entirely in magnitude. A direction-accuracy scoreboard is blind to it.
//
// This module fixes all three, and reuses data the hourly build has already
// paid for: it reads asset_daily_bars and nothing else. No new supplier, no
// new API budget, no new rate limit. The fit is a few seconds of arithmetic
// in the daily GitHub Actions job.
//
// WHAT IS DELIBERATELY NOT CLAIMED
//
// The design follows Fieberg, Liedtke, Poddig, Walker & Zaremba (JFQA 2025),
// whose long-short factor reports ~3.9%/week gross. That magnitude is NOT
// reproduced here and is not the basis for anything below. Their sample runs
// 2015-2022, includes micro-caps, and depends on a short leg that our own
// archive shows losing money in 2018, 2022 and 2024. What replicated on our
// data is the shape only: top quintile over the equal-weighted universe,
// positive in 8 of 9 calendar years, ~+0.85%/week before costs. Everything in
// this file is sized for that number, not the paper's.
//
// The lane publishes nothing on its own. Forecasts are logged, matured, folded
// into decile evidence, and only then may the gate expose them.
import { d1, d1Batch, chunk, readBySymbol } from './d1-client.mjs';
import { loadBarQuarantine } from './bar-quarantine.mjs';
import {
  buildDerivLookup, buildSupplyLookup, buildLiquidityLookup, buildContextSeries
} from './fundamentals-panel.mjs';
import {
  XS_FEATURES, crossSectionalRanks, XS_MIN_UNIVERSE,
  rsi, macd, bollinger, stochastic, obvSlope, sma, slopePct, rangePos,
  realizedVolPct
} from '../worker.js';

export const XS_METHOD_VERSION = 'fcs-cross-sectional-v1';

// Estimation window, in weekly cross-sections.
//
// CTREND uses 52. That works with their ~3,000-coin cross-sections; it does
// not work with ours. Measured directly (a window sweep over 26/39/52/65/80
// weeks on a 60-symbol slice): no feature's |t| grew with T the way a real
// effect's must, the strongest feature changed identity at every window
// length, and rvol hit t = -3.04 at 39 weeks while sitting between -1.0 and
// -1.7 at every other length. That last one is the whole problem in one
// number — at 52 weeks this lane is underpowered enough that which feature
// "wins" is mostly which noise realisation you sampled.
//
// 156 weeks (3 years) roughly halves the Fama-MacBeth standard error against
// 52, and the archive has depth back to 2014 to pay for it. The cost is
// adaptation speed: a sign flip now takes about a year to show up in the mean.
// That is the correct trade here specifically because this lane publishes
// nothing on its own — a slow, well-estimated coefficient feeding a gate that
// demands its own separate out-of-sample evidence is strictly safer than a
// fast, noisy one.
export const XS_ESTIMATION_WEEKS = 156;
// Below this the window is too thin for a t-stat and the whole class abstains.
export const XS_MIN_ESTIMATION_WEEKS = 78;

// The same two windows expressed in CALENDAR DAYS, which is what they always
// meant. The lane now samples at stride = horizon (see
// buildWeeklyCrossSections), so a fixed anchor COUNT would silently change the
// amount of history used when the stride changed: 156 anchors is three years
// at a 7-day stride but only five months at a 1-day stride. Anchors are
// therefore derived as lookbackDays / stride, which holds the estimation
// window fixed at three years for every horizon and leaves the 7-day fit
// numerically identical to before (156 x 7 = 1092).
export const XS_ESTIMATION_DAYS = XS_ESTIMATION_WEEKS * 7;
export const XS_MIN_ESTIMATION_DAYS = XS_MIN_ESTIMATION_WEEKS * 7;
export const anchorsForStride = (stride) => Math.max(1, Math.floor(XS_ESTIMATION_DAYS / stride));
export const minPeriodsForStride = (stride) => Math.max(1, Math.floor(XS_MIN_ESTIMATION_DAYS / stride));
// Bars of history each weekly observation needs before its features are
// computable at all (sma200 and the 252-bar range position are the binding
// constraints).
export const XS_WARMUP_BARS = 260;
// Family-wise error control. ~20 features are tested per class per horizon and
// the winner is kept, which is the textbook setup for manufacturing a
// significant-looking coefficient out of noise. Ranking is by construction a
// multiple-testing exercise, so the threshold is Bonferroni over the number of
// features actually tested rather than a flat 1.96.
export const XS_FAMILY_ALPHA = 0.05;
// A feature whose per-week betas agree with their own mean less often than
// this is significant because of a handful of outsized weeks, not because it
// persists. Both bars must be cleared.
export const XS_MIN_SIGN_CONSISTENCY = 0.55;

export const XS_HORIZONS_DAYS = [7, 1];

// Two-sided Bonferroni z-threshold for `tests` simultaneous tests. Inverse
// normal via Acklam's rational approximation — same approach as the
// microstructure lane, kept local so this module has no cross-lane dependency.
export function bonferroniZ(tests, familyAlpha = XS_FAMILY_ALPHA) {
  const n = Math.max(1, Math.floor(tests));
  const p = 1 - (familyAlpha / n) / 2;
  return normalInvCdf(p);
}

export function normalInvCdf(p) {
  if (!(p > 0 && p < 1)) return NaN;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pLow = 0.02425, pHigh = 1 - pLow;
  let q, r;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > pHigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
         (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------------------------------------------------------------------------
// Historical feature construction
// ---------------------------------------------------------------------------

// Rebuilds a metrics-shaped object from archive bars, as of bar index `i`,
// using ONLY bars[0..i]. The slicing is the whole point: every window below is
// closed at i, so a feature can never see its own future.
//
// This calls the same exported indicator functions worker.js uses at runtime,
// and the resulting object is handed to the same XS_FEATURES[].get accessors.
// That is deliberate and load-bearing: if the fitter computed its own version
// of RSI, a coefficient fitted on one definition would be applied to another
// and nothing would ever report an error. Sharing the functions makes that
// class of bug impossible rather than merely unlikely.
//
// Fields the archive cannot supply (market cap, funding, open interest) are
// left undefined. Their features then evaluate to null, never get a fitted
// coefficient, and are never selected — which is the correct outcome, not a
// silent degradation.
// `extras` is the fundamentals panel (scripts/fundamentals-panel.mjs): per
// symbol, a Map from date to non-price features. It is looked up by the bar's
// own DATE, so a value can never be read from a day the fit has not reached —
// the same no-lookahead guarantee the price windows get from slicing at i.
//
// Every field it contributes is optional. A symbol or date with no
// derivatives/supply/liquidity row yields undefined, whose feature then
// evaluates to null and is simply absent from that cross-section — the
// abstain-not-guess behaviour used everywhere else here.
export function archiveMetrics(symbol, bars, i, extras = null) {
  if (i < XS_WARMUP_BARS - 1 || i >= bars.length) return null;
  const window = bars.slice(0, i + 1);
  const closes = window.map((b) => b.close);
  const volumes = window.map((b) => b.volume).filter((v) => Number.isFinite(v));
  const haveVolume = volumes.length === window.length;
  const price = closes[closes.length - 1];
  if (!(price > 0)) return null;

  const pct = (nBack) => {
    const prev = closes[closes.length - 1 - nBack];
    return prev > 0 ? (price / prev - 1) * 100 : null;
  };
  const mean7d = closes.slice(-7).reduce((a, b) => a + b, 0) / 7;
  const md = macd(closes);

  return {
    symbol,
    price,
    chg24h: pct(1),
    chg7d: pct(7),
    chg30d: pct(30),
    volPct: realizedVolPct(closes, 30),
    rsi: rsi(closes),
    rangePos: rangePos(closes.slice(-252), price),
    stretch: mean7d > 0 ? ((price / mean7d) - 1) * 100 : null,
    slope: slopePct(closes, 15),
    sma50: sma(closes, 50),
    sma200: closes.length >= 200 ? sma(closes, 200) : null,
    macdHist: md && md.hist,
    bb: bollinger(closes),
    stoch: stochastic(closes),
    obv: haveVolume ? obvSlope(closes, volumes, 15) : null,
    ...nonPriceMetrics(symbol, bars[i].date, extras)
  };
}

// Reads the fundamentals panel for one (symbol, date) and flattens it into the
// metric field names XS_FEATURES' getters expect. Returns an empty object when
// nothing is available, so the spread above is a no-op rather than a crash.
function nonPriceMetrics(symbol, date, extras) {
  if (!extras) return {};
  const d = extras.deriv?.get(symbol)?.get(date);
  const sup = extras.supply?.get(symbol)?.get(date);
  const liq = extras.liquidity?.get(symbol)?.get(date);
  const out = {};
  if (d) {
    out.oiChg1d = d.oi_chg_1d;
    out.oiChg3d = d.oi_chg_3d;
    out.oiPxDivergence = d.oi_px_divergence;
    out.oiLevelPctRoll = d.oi_level_pct;
    out.topTraderLs = d.toptrader_position_ls;
    out.allAccountLs = d.all_account_ls;
  }
  if (sup) {
    out.supplyChange30d = sup.supply_change_30d;
    out.burnRate30d = sup.burn_rate_30d;
    out.lockupRate30d = sup.lockup_rate_30d;
    out.floatRatio = sup.float_ratio;
    out.supplyOverhang = sup.supply_overhang;
  }
  if (liq) {
    out.bookImbalance1pct = liq.book_imbalance_1pct;
    out.logDepth1pct = liq.log_depth_1pct;
    out.depthChange7d = liq.depth_change_7d;
    out.depthToOi = liq.depth_to_oi;
  }
  return out;
}

// True when `to` is `days` calendar days after `from`, within a tolerance that
// absorbs a weekend or a one-off missing bar but not a real gap. Crypto trades
// every day so its bars should be exact; equities skip weekends and holidays,
// which is why the tolerance scales with the horizon rather than being flat.
export const XS_DATE_TOLERANCE_DAYS = 4;
export function spansExpectedDays(from, to, days, tolerance = XS_DATE_TOLERANCE_DAYS) {
  const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const actual = (b - a) / 86400000;
  if (actual <= 0) return false;
  // A 1-day horizon over a weekend is 3 calendar days; a 7-day horizon over a
  // holiday week is 9. Both are legitimate. Twice the horizon plus the flat
  // tolerance is not.
  return actual >= days && actual <= days + tolerance + Math.floor(days * 0.4);
}

// Groups flat archive rows into per-symbol, date-ascending bar arrays.
// `quarantine` is an optional index from loadBarQuarantine (bar-quarantine.mjs,
// migration 0034). When supplied, corrupt bars are dropped and a symbol whose
// ticker was remapped keeps only the history AFTER its most recent identity
// change — otherwise every indicator here (SMA200, range position, stretch)
// would be computed across two different tokens spliced into one series.
//
// Optional rather than mandatory so this function stays usable in tests and in
// any caller that has no D1 handle; callers that fit or trade should pass it.
export function groupBars(rows, quarantine = null) {
  const bySymbol = new Map();
  for (const r of rows) {
    const close = Number(r.close);
    if (!(close > 0)) continue;
    if (quarantine && quarantine.bad.has(`${r.symbol}|${r.date}`)) continue;
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol).push({ date: r.date, close, volume: Number(r.volume) });
  }
  for (const bars of bySymbol.values()) bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (quarantine) {
    for (const [symbol, bars] of bySymbol) {
      const boundaries = quarantine.boundaries.get(symbol);
      if (!boundaries || !boundaries.length) continue;
      const lastBoundary = boundaries[boundaries.length - 1];
      bySymbol.set(symbol, bars.filter((b) => b.date >= lastBoundary));
    }
  }
  return bySymbol;
}

// Builds the weekly cross-sections the regression runs on.
//
// Sampling is every `strideDays` bars anchored at the END of the series, so the
// most recent observation is always a complete one and the spacing between
// observations is exactly the forecast horizon. Non-overlapping sampling is
// not an optimisation here: overlapping weekly windows are the exact defect
// that inflated the v6 ledger's sample sizes, and repeating it in a new lane
// would reproduce the same false confidence with different arithmetic.
export function buildWeeklyCrossSections(barsBySymbol, horizonDays, maxWeeks = null, extras = null) {
  // Sampling stride equals the horizon, so forward windows never overlap.
  //
  // This used to force stride 7 for the 1-day horizon "for independence". That
  // was over-conservative to the point of being the binding constraint on the
  // whole lane: a 1-day forward return measured today and one measured
  // tomorrow do not overlap AT ALL, so weekly sampling discarded six of every
  // seven usable cross-sections for no statistical gain. The cost was not
  // theoretical — oi_px_divergence reached t = 3.00 against a 3.04 threshold on
  // 155 weekly sections, while the same feature on the same data at daily
  // cadence measures t = 8.6 (docs/DERIVATIVES_EVIDENCE.md). A real effect was
  // being rejected by a sampling choice, not by the evidence.
  //
  // What weekly sampling was really guarding against is not overlap but SERIAL
  // CORRELATION in the fitted beta series: factor returns cluster, so
  // consecutive daily betas are not independent draws even when the windows are
  // disjoint. Throwing away data is the wrong remedy for that. The right one is
  // to keep every observation and widen the standard error to account for the
  // dependence, which is what neweyWestSE below does.
  const stride = horizonDays;
  const sections = new Map(); // anchorDate -> [{ symbol, metrics, forward }]
  if (!barsBySymbol || !barsBySymbol.size) return [];

  // Anchors are CALENDAR dates shared by the whole universe, not per-symbol bar
  // indices. Every symbol in asset_daily_bars has gaps — BTC itself has 11
  // missing days in a 827-day window — and different symbols have different
  // ones. Walking back N bars per symbol therefore lands each one on a slightly
  // different day, so the "cross-section" for a given anchor ends up holding
  // whichever subset of symbols happened to share a gap pattern. Measured on a
  // 60-symbol validation slice, index anchoring produced cross-sections 27 wide
  // out of a possible 60. A cross-sectional rank computed over half the
  // universe is a rank against a biased sample of peers, which is exactly the
  // error this lane exists to avoid.
  let maxDate = '';
  for (const bars of barsBySymbol.values()) {
    if (bars.length && bars[bars.length - 1].date > maxDate) maxDate = bars[bars.length - 1].date;
  }
  if (!maxDate) return [];

  const lastAnchorMs = Date.parse(`${maxDate}T00:00:00Z`) - horizonDays * 86400000;
  const anchorCount = maxWeeks == null ? anchorsForStride(stride) : maxWeeks;
  const anchors = [];
  for (let k = 0; k < anchorCount; k++) {
    anchors.push(new Date(lastAnchorMs - k * stride * 86400000).toISOString().slice(0, 10));
  }

  // date -> index, per symbol, so anchor lookup is O(1) rather than a scan.
  const indexBySymbol = new Map();
  for (const [symbol, bars] of barsBySymbol) {
    const idx = new Map();
    for (let i = 0; i < bars.length; i++) idx.set(bars[i].date, i);
    indexBySymbol.set(symbol, idx);
  }

  for (const [symbol, bars] of barsBySymbol) {
    if (bars.length < XS_WARMUP_BARS + horizonDays + 1) continue;
    const idx = indexBySymbol.get(symbol);
    for (const anchor of anchors) {
      // Exact-date match only. Tolerating "the nearest bar within a few days"
      // would silently stagger symbols against each other again and reintroduce
      // the very misalignment this loop was rewritten to remove; a symbol
      // missing that day simply sits this cross-section out.
      const i = idx.get(anchor);
      if (i === undefined || i < XS_WARMUP_BARS - 1) continue;

      // Forward bar located by DATE, then checked. Bar index distance is not
      // calendar distance: stepping i+horizonDays across a gap produces a
      // "7-day" return spanning weeks. Caught during validation, where one
      // symbol that redenominated across a 46-day gap produced a single
      // +120,933% observation that moved every fitted beta by two orders of
      // magnitude and flattened the whole fit to t ~= 1.0.
      const targetDate = new Date(Date.parse(`${anchor}T00:00:00Z`) + horizonDays * 86400000).toISOString().slice(0, 10);
      let j = idx.get(targetDate);
      if (j === undefined) {
        // Equities have no weekend bars, so an exact target date often does not
        // exist. Take the first bar strictly after the target and let
        // spansExpectedDays decide whether it is close enough to count.
        j = i + 1;
        while (j < bars.length && bars[j].date < targetDate) j++;
        if (j >= bars.length) continue;
      }
      if (!spansExpectedDays(bars[i].date, bars[j].date, horizonDays)) continue;

      const m = archiveMetrics(symbol, bars, i, extras);
      if (!m) continue;
      const entry = bars[i].close, exit = bars[j].close;
      if (!(entry > 0) || !(exit > 0)) continue;
      if (!sections.has(anchor)) sections.set(anchor, []);
      sections.get(anchor).push({ symbol, metrics: m, forward: (exit / entry - 1) * 100 });
    }
  }

  // A cross-section is only usable if enough names share the same anchor date.
  // Sparse anchors (a handful of symbols whose calendars happened to line up)
  // would otherwise contribute a regression run on five points.
  return [...sections.entries()]
    .filter(([, members]) => members.length >= XS_MIN_UNIVERSE)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, members]) => ({ date, members }));
}

// ---------------------------------------------------------------------------
// Fama-MacBeth estimation
// ---------------------------------------------------------------------------

// Fraction clipped from each tail of every weekly cross-section of forward
// returns. 2% of a ~150-name crypto cross-section is the three biggest winners
// and three biggest losers of the week.
export const XS_WINSOR_PCT = 0.02;

// Clips the extreme tails of `values` to the given percentile bounds, leaving
// every other element untouched. Non-finite entries pass through unchanged so
// the caller's index alignment survives.
export function winsorise(values, pct = XS_WINSOR_PCT) {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length < 10) return values.slice();
  const k = Math.max(1, Math.floor(finite.length * pct));
  const lo = finite[k], hi = finite[finite.length - 1 - k];
  if (!(hi > lo)) return values.slice();
  return values.map((v) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : v));
}

// Univariate OLS of y on x. Ranks are symmetric about zero, so alpha comes out
// as roughly that week's mean cross-sectional return: a drift term that shifts
// every asset equally and therefore cannot change the ordering. It is kept so
// the published number reads as an expected return rather than a unitless
// score, and dropped from every ranking decision.
export function ols(x, y) {
  const n = x.length;
  if (n < 3) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += x[i]; sy += y[i]; }
  const mx = sx / n, my = sy / n;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx; sxy += dx * (y[i] - my); sxx += dx * dx; }
  if (!(sxx > 0)) return null;
  const beta = sxy / sxx;
  return { alpha: my - beta * mx, beta };
}

// Runs one univariate cross-sectional regression per feature per week, then
// averages the weekly coefficients Fama-MacBeth style. The standard error is
// taken across weeks, not across assets, which is the only version that is
// honest about cross-sectional correlation: 150 coins moving together in one
// week is one observation of the market, not 150 independent ones.
// Newey-West (Bartlett-kernel) standard error for the mean of a serially
// correlated series.
//
// Plain Fama-MacBeth divides the beta series' standard deviation by sqrt(n),
// which assumes each period's beta is an independent draw. Factor returns
// cluster — a momentum crash is several consecutive bad weeks, not one — so
// that understates the true standard error and overstates every t-stat. This
// is the standard correction, and it is what makes daily sampling safe:
// keeping all the data and widening the error is strictly better than
// discarding six sevenths of it and pretending the rest is independent.
//
// Lag truncation follows the usual Newey-West rule of thumb,
// L = floor(4 * (n/100)^(2/9)), which grows slowly with sample size.
export function neweyWestSE(values, lags = null) {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const dev = values.map((v) => v - mean);
  const L = lags == null ? Math.max(1, Math.floor(4 * Math.pow(n / 100, 2 / 9))) : lags;
  // gamma_0, the plain variance.
  let variance = dev.reduce((s, d) => s + d * d, 0) / n;
  for (let l = 1; l <= Math.min(L, n - 1); l++) {
    let cov = 0;
    for (let i = l; i < n; i++) cov += dev[i] * dev[i - l];
    cov /= n;
    variance += 2 * (1 - l / (L + 1)) * cov;
  }
  // A negative kernel estimate is possible in small samples; fall back to the
  // uncorrected variance rather than returning NaN from a sqrt.
  if (!(variance > 0)) {
    const plain = dev.reduce((s, d) => s + d * d, 0) / Math.max(1, n - 1);
    return plain > 0 ? Math.sqrt(plain / n) : null;
  }
  return Math.sqrt(variance / n);
}

export function fitCoefficients(sections, { minWeeks = XS_MIN_ESTIMATION_WEEKS, familyAlpha = XS_FAMILY_ALPHA } = {}) {
  if (!Array.isArray(sections) || sections.length < minWeeks) {
    return { ok: false, reason: `insufficient cross-sections: ${sections ? sections.length : 0} < ${minWeeks}`, coefficients: {} };
  }

  const perFeature = {};
  for (const f of XS_FEATURES) perFeature[f.id] = { alphas: [], betas: [] };

  for (const section of sections) {
    const metrics = section.members.map((m) => m.metrics);
    // Winsorised within its own cross-section, NOT across the whole history:
    // "extreme relative to this week's peers" is the meaningful comparison,
    // and a pooled cut would clip every observation in a violent week and
    // none in a quiet one. Clipping rather than dropping keeps the number of
    // assets per weekly regression constant, so one clipped outlier cannot
    // also change that week's rank structure.
    //
    // This is not cosmetic. Measured on the validation slice, the untrimmed
    // p99 weekly return is +32.6% against a -0.5% median: OLS on the raw
    // series is fitted almost entirely to a handful of names per year. The
    // goal is to estimate which features rank assets well, not to be dragged
    // by whichever coin tripled.
    const forward = winsorise(section.members.map((m) => m.forward), XS_WINSOR_PCT);
    for (const f of XS_FEATURES) {
      const raw = metrics.map((m) => { const v = f.get(m); return Number.isFinite(v) ? v : null; });
      const ranks = crossSectionalRanks(raw);
      const x = [], y = [];
      for (let i = 0; i < ranks.length; i++) {
        if (ranks[i] == null || !Number.isFinite(forward[i])) continue;
        x.push(ranks[i]); y.push(forward[i]);
      }
      if (x.length < XS_MIN_UNIVERSE) continue;
      const fit = ols(x, y);
      if (!fit) continue;
      perFeature[f.id].alphas.push(fit.alpha);
      perFeature[f.id].betas.push(fit.beta);
    }
  }

  // Only features that actually produced enough weekly estimates are part of
  // the test family. Counting the ones that never ran would make the
  // correction stricter than the search actually was.
  const tested = XS_FEATURES.filter((f) => perFeature[f.id].betas.length >= minWeeks);
  const zThreshold = bonferroniZ(Math.max(1, tested.length), familyAlpha);

  const coefficients = {};
  for (const f of XS_FEATURES) {
    const { alphas, betas } = perFeature[f.id];
    const weeks = betas.length;
    if (weeks < minWeeks) {
      coefficients[f.id] = { alpha: 0, beta: 0, tStat: 0, weeks, signConsistency: null, selected: false, zThreshold, featuresTested: tested.length };
      continue;
    }
    const meanBeta = betas.reduce((a, b) => a + b, 0) / weeks;
    const meanAlpha = alphas.reduce((a, b) => a + b, 0) / weeks;
    // Serial-correlation-robust. See neweyWestSE — this is what lets the lane
    // use every non-overlapping cross-section instead of one in seven.
    const se = neweyWestSE(betas);
    const tStat = se > 0 ? meanBeta / se : 0;
    const agreeing = betas.filter((b) => (b > 0) === (meanBeta > 0)).length;
    const signConsistency = agreeing / weeks;
    coefficients[f.id] = {
      alpha: meanAlpha,
      beta: meanBeta,
      tStat,
      weeks,
      signConsistency,
      selected: Math.abs(tStat) >= zThreshold && signConsistency >= XS_MIN_SIGN_CONSISTENCY,
      zThreshold,
      featuresTested: tested.length
    };
  }

  const selected = Object.keys(coefficients).filter((k) => coefficients[k].selected);
  // Features that produced NO estimate at all, as opposed to one that failed
  // the threshold. A feature the archive fit cannot compute (no mcap, no
  // funding, no open interest in asset_daily_bars) silently yields zero betas
  // and drops out of `tested`, which is correct for the correction but used to
  // be invisible — it let the feature list imply that positioning and size had
  // been evaluated when they had never once been computed. Surfaced so a
  // permanently-dead feature shows up in the refit log instead of hiding.
  const untested = XS_FEATURES.map((f) => f.id).filter((id) => perFeature[id].betas.length === 0);
  // A third state that used to be invisible: features with SOME weekly betas
  // but fewer than minWeeks. They are excluded from `tested` (correctly — the
  // correction should count only what was really searched) yet they are not
  // `untested` either, so before this they vanished from every report and
  // looked exactly like a feature that had been evaluated and rejected.
  // The non-price families land here while their archives are still filling,
  // and telling "not enough history yet" apart from "measured, no edge" is the
  // difference between waiting and giving up.
  const underpowered = XS_FEATURES.map((f) => f.id)
    .filter((id) => perFeature[id].betas.length > 0 && perFeature[id].betas.length < minWeeks)
    .map((id) => `${id}(${perFeature[id].betas.length}/${minWeeks}w)`);
  return { ok: selected.length > 0, reason: selected.length ? null : 'no feature cleared the family-wise threshold', coefficients, sections: sections.length, zThreshold, selected, untested, underpowered };
}

// ---------------------------------------------------------------------------
// D1 persistence
// ---------------------------------------------------------------------------

const ARCHIVE_LOOKBACK_DAYS = XS_WARMUP_BARS + XS_ESTIMATION_WEEKS * 7 + 30;

// Symbols per D1 request. A 3-year window over ~157 crypto symbols is roughly
// 217,000 rows; asking for that in one REST call is how you turn a working
// query into the 30-second timeout d1() was given after the last unbounded
// hang. Paging by symbol keeps each response to a few thousand rows.
const ARCHIVE_SYMBOL_PAGE = 20;

export async function loadArchiveBars(env, assetClass, lookbackDays = ARCHIVE_LOOKBACK_DAYS) {
  const since = new Date(Date.now() - lookbackDays * 86400000).toISOString().slice(0, 10);
  const symbolRows = await d1(
    env,
    `SELECT DISTINCT symbol FROM asset_daily_bars WHERE asset_class = ?1 AND date >= ?2 ORDER BY symbol`,
    [assetClass, since]
  );
  const symbols = symbolRows.map((r) => r.symbol);
  const all = [];
  for (const page of chunk(symbols, ARCHIVE_SYMBOL_PAGE)) {
    const placeholders = page.map((_, i) => `?${i + 3}`).join(',');
    const rows = await d1(
      env,
      `SELECT symbol, date, close, volume FROM asset_daily_bars
        WHERE asset_class = ?1 AND date >= ?2 AND close > 0 AND symbol IN (${placeholders})
        ORDER BY symbol, date`,
      [assetClass, since, ...page]
    );
    for (const r of rows) all.push(r);
  }
  // Corrupt bars are excluded from every fit. asset_daily_bars carries 41 rows
  // that are outright wrong (migration 0034) — a ticker remapped to a different
  // token, or a print orders of magnitude off. winsorise() already hid them
  // from the regression's tails, but they still poison the INDICATORS computed
  // per symbol before any cross-section is formed.
  const quarantine = await loadBarQuarantine(d1, env, { assetClass });
  return groupBars(all, quarantine);
}

export async function persistCoefficients(env, assetClass, horizonDays, fit, fitThrough) {
  const now = new Date().toISOString();
  const statements = [];
  for (const [featureId, c] of Object.entries(fit.coefficients)) {
    statements.push({
      sql: `INSERT INTO xs_feature_coefficients
              (asset_class, horizon_days, feature_id, alpha, beta, t_stat, weeks, sign_consistency,
               selected, z_threshold, features_tested, fit_through, method_version, updated_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
            ON CONFLICT(asset_class, horizon_days, feature_id) DO UPDATE SET
              alpha=excluded.alpha, beta=excluded.beta, t_stat=excluded.t_stat, weeks=excluded.weeks,
              sign_consistency=excluded.sign_consistency, selected=excluded.selected,
              z_threshold=excluded.z_threshold, features_tested=excluded.features_tested,
              fit_through=excluded.fit_through, method_version=excluded.method_version,
              updated_at=excluded.updated_at`,
      params: [assetClass, horizonDays, featureId, c.alpha, c.beta, c.tStat, c.weeks,
               c.signConsistency, c.selected ? 1 : 0, c.zThreshold, c.featuresTested,
               fitThrough, XS_METHOD_VERSION, now]
    });
    statements.push({
      sql: `INSERT INTO xs_coefficient_history (fit_at, asset_class, horizon_days, feature_id, beta, t_stat, weeks, selected, method_version)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
      params: [now, assetClass, horizonDays, featureId, c.beta, c.tStat, c.weeks, c.selected ? 1 : 0, XS_METHOD_VERSION]
    });
  }
  for (const group of chunk(statements, 25)) await d1Batch(env, group);
}

// Read side, used by build-signals.mjs. Returns
// { [assetClass]: { [horizonDays]: { [featureId]: { alpha, beta, selected } } } }.
// Only rows matching the current method version are honoured: a coefficient
// fitted by an older definition of a feature must not be applied to the new
// one.
export async function loadXsCoefficients(env) {
  if (!env || !env.FCS_D1_DATABASE_ID) return {};
  let rows;
  try {
    rows = await d1(
      env,
      `SELECT asset_class, horizon_days, feature_id, alpha, beta, selected
         FROM xs_feature_coefficients WHERE method_version = ?1`,
      [XS_METHOD_VERSION]
    );
  } catch (err) {
    console.error('loadXsCoefficients failed, cross-sectional lane will abstain:', err.message);
    return {};
  }
  const out = {};
  for (const r of rows) {
    const cls = r.asset_class, h = String(r.horizon_days);
    if (!out[cls]) out[cls] = {};
    if (!out[cls][h]) out[cls][h] = {};
    out[cls][h][r.feature_id] = { alpha: Number(r.alpha), beta: Number(r.beta), selected: Number(r.selected) === 1 };
  }
  return out;
}

// Writes this build's casts to the shadow ledger.
//
// The unique index on (asset_class, symbol, horizon_days, target_date) is the
// idempotency boundary, and DO NOTHING on conflict is what enforces it. The
// build runs hourly; without this, a 7-day forecast would be inserted ~168
// times over substantially the same future and every downstream count would be
// inflated by the same factor. That is precisely the defect that made the v6
// direction model look certain, and it is not being rebuilt here under a new
// name. The FIRST cast for a target date wins; later ones in the same window
// are dropped rather than averaged, so the recorded entry price is one an
// observer could actually have acted on.
export async function writeXsForecasts(env, forecasts) {
  if (!env || !env.FCS_D1_DATABASE_ID || !Array.isArray(forecasts) || !forecasts.length) return { written: 0 };
  const now = new Date();
  const runAt = now.toISOString();
  const statements = [];
  for (const f of forecasts) {
    if (!(f.entry_price > 0) || !Number.isFinite(f.expected_return_pct)) continue;
    const targetDate = new Date(now.getTime() + f.horizon_days * 86400000).toISOString().slice(0, 10);
    statements.push({
      sql: `INSERT INTO xs_forecast_log
              (run_at, asset_class, symbol, horizon_days, target_date, expected_return_pct, percentile,
               decile, entry_price, features_used, universe_size, method_version)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
            ON CONFLICT(asset_class, symbol, horizon_days, target_date) DO NOTHING`,
      params: [runAt, f.asset_class, f.symbol, f.horizon_days, targetDate, f.expected_return_pct,
               f.percentile, f.decile, f.entry_price, f.features_used, f.universe_size, XS_METHOD_VERSION]
    });
  }
  for (const group of chunk(statements, 25)) await d1Batch(env, group);
  // `offered`, not `written`: the ON CONFLICT above means a cast for a target
  // date this symbol already has is silently skipped, so the statement count is
  // an upper bound on rows inserted and is usually far above it. Every build
  // after the day's first one legitimately inserts nothing — one forecast per
  // symbol per horizon per target date is the independence contract, not a
  // failure — and calling that number "written" made a normal rebuild read as
  // if it had logged 18 fresh casts when it had logged none.
  return { offered: statements.length };
}

// ---------------------------------------------------------------------------
// Maturity scoring and evidence
// ---------------------------------------------------------------------------

// Fills realised returns for every logged forecast whose target date has a bar,
// then folds the matured rows into decile evidence. Excess return against the
// equal-weighted class is the scored quantity; see the migration for why a hit
// rate is not.
export async function scoreMaturedForecasts(env) {
  const pending = await d1(
    env,
    `SELECT f.id, f.asset_class, f.symbol, f.horizon_days, f.target_date, f.entry_price, b.close AS exit_price
       FROM xs_forecast_log f
       JOIN asset_daily_bars b ON b.symbol = f.symbol AND b.date = f.target_date AND b.asset_class = f.asset_class
      WHERE f.realised_return_pct IS NULL
      LIMIT 5000`,
    []
  );
  if (!pending.length) return { scored: 0 };

  // Universe return for each (class, horizon, target_date) cohort, so a row is
  // scored against holding everything rather than against zero.
  const cohorts = new Map();
  for (const p of pending) {
    const key = `${p.asset_class}|${p.horizon_days}|${p.target_date}`;
    const ret = (Number(p.exit_price) / Number(p.entry_price) - 1) * 100;
    if (!Number.isFinite(ret)) continue;
    if (!cohorts.has(key)) cohorts.set(key, []);
    cohorts.get(key).push({ id: p.id, ret });
  }

  const now = new Date().toISOString();
  const statements = [];
  for (const rows of cohorts.values()) {
    const mean = rows.reduce((a, r) => a + r.ret, 0) / rows.length;
    for (const r of rows) {
      statements.push({
        sql: `UPDATE xs_forecast_log SET realised_return_pct = ?1, universe_return_pct = ?2, observed_at = ?3 WHERE id = ?4`,
        params: [r.ret, mean, now, r.id]
      });
    }
  }
  for (const group of chunk(statements, 25)) await d1Batch(env, group);
  return { scored: statements.length };
}

// ONE OBSERVATION PER SECTION, not per asset.
//
// This computed its t over every logged row, which treats ~10 names drawn from
// the same cross-section on the same day as ten independent trials. That is the
// identical mistake this project already corrected twice — the v6 ledger
// counting overlapping forecasts as independent, and the research harness
// quoting sd/sqrt(n) beta errors before neweyWestSE cut oi_px_divergence from
// 8.63 to 3.79 — and it was sitting inside the gate that decides whether this
// lane may publish.
//
// Measured on the walk-forward replay: decile 9 reads t=5.01 pooled per row and
// t=4.53 per section. The gap is smaller than sqrt(10) because the excess is
// already demeaned against its own section's universe return, which removes
// most of the common factor; it is still an overstatement, and XS_PUBLICATION_MIN_T
// is only 2.0, so the difference is live for any decile sitting near the bar.
//
// The inner query collapses each (class, horizon, decile, date) to one mean;
// the outer one takes the mean, sd and count OF THOSE MEANS. `n` is therefore
// now a count of sections, which is what XS_PUBLICATION_MIN_SAMPLES should
// always have been measuring.
export async function foldDecileEvidence(env) {
  const rows = await d1(
    env,
    `SELECT asset_class, horizon_days, decile,
            COUNT(*) AS n,
            AVG(section_excess) AS mean_excess,
            AVG(section_raw) AS mean_raw,
            AVG(section_hit) AS hit,
            AVG(section_excess * section_excess) AS mean_sq,
            SUM(section_obs) AS observations
       FROM (
         SELECT asset_class, horizon_days, decile, substr(run_at, 1, 10) AS section_date,
                AVG(realised_return_pct - universe_return_pct) AS section_excess,
                AVG(realised_return_pct) AS section_raw,
                AVG(CASE WHEN realised_return_pct > universe_return_pct THEN 1.0 ELSE 0.0 END) AS section_hit,
                COUNT(*) AS section_obs
           FROM xs_forecast_log
          WHERE realised_return_pct IS NOT NULL AND universe_return_pct IS NOT NULL
            AND method_version = ?1
          GROUP BY asset_class, horizon_days, decile, substr(run_at, 1, 10)
       )
      GROUP BY asset_class, horizon_days, decile`,
    [XS_METHOD_VERSION]
  );
  const now = new Date().toISOString();
  const statements = rows.map((r) => {
    const n = Number(r.n);
    const mean = Number(r.mean_excess);
    const variance = Math.max(0, Number(r.mean_sq) - mean * mean);
    const sd = Math.sqrt(variance * (n > 1 ? n / (n - 1) : 1));
    const tStat = n > 1 && sd > 0 ? mean / (sd / Math.sqrt(n)) : null;
    return {
      sql: `INSERT INTO xs_decile_evidence
              (asset_class, horizon_days, decile, n, mean_excess_pct, sd_excess_pct, t_stat, mean_raw_pct, hit_rate, updated_at, method_version)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
            ON CONFLICT(asset_class, horizon_days, decile) DO UPDATE SET
              n=excluded.n, mean_excess_pct=excluded.mean_excess_pct, sd_excess_pct=excluded.sd_excess_pct,
              t_stat=excluded.t_stat, mean_raw_pct=excluded.mean_raw_pct, hit_rate=excluded.hit_rate,
              updated_at=excluded.updated_at`,
      params: [r.asset_class, Number(r.horizon_days), Number(r.decile), n, mean, sd, tStat, Number(r.mean_raw), Number(r.hit), now, XS_METHOD_VERSION]
    };
  });
  for (const group of chunk(statements, 25)) await d1Batch(env, group);
  return { deciles: statements.length };
}

// ---------------------------------------------------------------------------
// Publication gate
// ---------------------------------------------------------------------------

// The decile publication gate now lives in worker.js, so the Worker can apply
// it when assembling a board row. Re-exported here because this module was its
// home and every existing caller and test imports it from this path.
export { XS_PUBLICATION_MIN_SAMPLES, XS_PUBLICATION_MIN_T, xsDecileIsPublishable } from '../worker.js';

export async function loadDecileEvidence(env) {
  if (!env || !env.FCS_D1_DATABASE_ID) return {};
  let rows;
  try {
    rows = await d1(env, `SELECT asset_class, horizon_days, decile, n, mean_excess_pct, t_stat FROM xs_decile_evidence WHERE method_version = ?1`, [XS_METHOD_VERSION]);
  } catch (err) {
    console.error('loadDecileEvidence failed, cross-sectional lane will abstain:', err.message);
    return {};
  }
  const out = {};
  for (const r of rows) {
    out[`${r.asset_class}|${r.horizon_days}|${r.decile}`] = {
      n: Number(r.n), meanExcessPct: Number(r.mean_excess_pct), tStat: Number(r.t_stat)
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entry point: refit both classes, both horizons.
// ---------------------------------------------------------------------------

// Loads the non-price panel for one asset class. Crypto only for now: every
// source behind it (perp open interest, book depth, token supply) is a crypto
// concept, and the equity class abstains rather than being handed nulls that
// would silently narrow its cross-sections.
//
// Failures here are NON-FATAL by design. A missing or empty fundamentals table
// must degrade the fit to price-only, not take down the refit that keeps the
// live lane current.
export async function loadFundamentalsPanel(env, assetClass, barsBySymbol) {
  if (assetClass !== 'crypto') return null;
  try {
    // Read coin by coin: the derivatives table alone (262,000 rows of ten
    // columns) passed D1's 50 MB answer limit in early November 2026, and from
    // then on every refit quietly used prices only.
    const coins = [...barsBySymbol.keys()];
    const deriv = await readBySymbol(env, `SELECT symbol, date, oi_usd_close, oi_usd_mean, oi_usd_high, oi_usd_low,
                 toptrader_account_ls, toptrader_position_ls, all_account_ls, taker_buy_sell_ratio
               FROM derivatives_daily WHERE symbol IN ({symbols}) ORDER BY symbol, date`, coins);
    const supply = await readBySymbol(env, `SELECT symbol, date, circulating_supply, total_supply, max_supply
               FROM asset_supply_snapshot_daily WHERE symbol IN ({symbols}) ORDER BY symbol, date`, coins, { size: 80 });
    // The DIFFERENCED float series. asset_supply_snapshot_daily above began
    // accumulating on 2026-09-12 and held a single date, so every supply
    // feature fitted zero betas until this second read was added; the year of
    // history that the market_chart backfill paid a CoinGecko rate-limit
    // penalty to collect was simply never opened. buildSupplyLookup keeps the
    // two sources apart rather than splicing them — see its docs.
    const supplyDaily = await readBySymbol(env, `SELECT symbol, date, circulating_supply
               FROM asset_supply_daily WHERE symbol IN ({symbols}) AND circulating_supply > 0 ORDER BY symbol, date`, coins, { size: 80 });
    const liquidity = await readBySymbol(env, `SELECT symbol, date, depth_1pct_usd, book_imbalance_1pct, book_imbalance_5pct
               FROM asset_liquidity_daily WHERE symbol IN ({symbols}) ORDER BY symbol, date`, coins, { size: 80 });
    const [chain, network] = await Promise.all([
      d1(env, 'SELECT chain, date, metric, value FROM chain_metrics_daily'),
      d1(env, 'SELECT network, date, hashrate, difficulty, miners_revenue_usd, transactions FROM network_cost_daily')
    ]);
    const priceBySymbol = new Map();
    for (const [symbol, bars] of barsBySymbol) {
      priceBySymbol.set(symbol, new Map(bars.map((b) => [b.date, b.close])));
    }
    const derivLookup = buildDerivLookup(deriv, priceBySymbol);
    const panel = {
      deriv: derivLookup,
      supply: buildSupplyLookup(supply, supplyDaily),
      liquidity: buildLiquidityLookup(liquidity, derivLookup),
      context: buildContextSeries(chain, network)
    };
    console.log(`[xs] fundamentals panel: deriv ${panel.deriv.size} symbols, supply ${panel.supply.size}`
      + ` (snapshot ${supply.length} rows / daily ${supplyDaily.length} rows), `
      + `liquidity ${panel.liquidity.size}, context ${panel.context.size} dates`);
    return panel;
  } catch (e) {
    console.log(`[xs] fundamentals panel unavailable (${String(e && e.message).slice(0, 80)}) — fitting price-only`);
    return null;
  }
}

export async function refitAll(env, { classes = ['crypto', 'stock'], horizons = XS_HORIZONS_DAYS } = {}) {
  const report = [];
  for (const assetClass of classes) {
    const bars = await loadArchiveBars(env, assetClass);
    if (!bars.size) { report.push({ assetClass, ok: false, reason: 'no archive bars' }); continue; }
    const extras = await loadFundamentalsPanel(env, assetClass, bars);
    for (const horizonDays of horizons) {
      const sections = buildWeeklyCrossSections(bars, horizonDays, null, extras);
      // The minimum scales with the stride for the same reason the anchor count
      // does: 78 is three quarters of a year at a weekly stride and under three
      // months at a daily one.
      const fit = fitCoefficients(sections, { minWeeks: minPeriodsForStride(horizonDays) });
      const fitThrough = sections.length ? sections[sections.length - 1].date : new Date().toISOString().slice(0, 10);
      if (sections.length) await persistCoefficients(env, assetClass, horizonDays, fit, fitThrough);
      report.push({
        assetClass, horizonDays, ok: fit.ok, reason: fit.reason,
        sections: sections.length, zThreshold: fit.zThreshold,
        selected: fit.selected || [],
        untested: fit.untested || [],
        underpowered: fit.underpowered || [],
        fitThrough
      });
    }
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID } = process.env;
  if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID || !FCS_D1_DATABASE_ID) {
    console.error('Missing required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID');
    process.exit(1);
  }
  const env = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID };
  const report = await refitAll(env);
  for (const r of report) {
    console.log(`[xs] ${r.assetClass} ${r.horizonDays ?? '-'}d: ok=${r.ok} sections=${r.sections} z>=${r.zThreshold?.toFixed(2)} selected=[${(r.selected || []).join(', ')}]${r.reason ? ` reason=${r.reason}` : ''}`);
    // Never-estimated features, printed every refit so a structurally dead one
    // cannot keep passing for a tested-and-rejected one.
    if (r.untested && r.untested.length) {
      console.log(`[xs] ${r.assetClass} ${r.horizonDays ?? '-'}d: NOT COMPUTABLE from the archive fit, never tested: [${r.untested.join(', ')}]`);
    }
    if (r.underpowered && r.underpowered.length) {
      console.log(`[xs] ${r.assetClass} ${r.horizonDays ?? '-'}d: too little history to test yet (archive still filling): [${r.underpowered.join(', ')}]`);
    }
  }
  const scored = await scoreMaturedForecasts(env);
  const folded = await foldDecileEvidence(env);
  console.log(`[xs] matured rows scored: ${scored.scored}; decile cells folded: ${folded.deciles}`);
}
