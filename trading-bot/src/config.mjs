// All tunable risk/behavior parameters in one place, env-overridable so
// the deployed bot can be retuned without a code change. Every numeric
// default here reflects an explicit user instruction (see README) except
// where noted.
const num = (v, d) => (v == null || v === '' ? d : Number(v));
export function parseBoolean(name, value, defaultValue) {
  if (value == null || value === '') return defaultValue;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error(`${name} must be exactly true, false, 1, or 0; received ${JSON.stringify(value)}`);
}

const bool = (name, v, d) => parseBoolean(name, v, d);

// Unset means the owner's $30. Trading the whole account takes the literal
// word "off", so a typo or an empty line can never widen what the bot may use.
export function parseBankroll(value) {
  if (value == null || String(value).trim() === '') return 30;
  if (value === 'off') return null;
  const usd = Number(value);
  if (!Number.isFinite(usd) || !(usd > 0)) throw new Error(`BOT_BANKROLL_USD must be a positive amount or "off"; received ${JSON.stringify(value)}`);
  return usd;
}

export function parseBankrollSince(value) {
  if (value == null || String(value).trim() === '') return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error(`BOT_BANKROLL_SINCE must be a date; received ${JSON.stringify(value)}`);
  return new Date(at).toISOString();
}

function parseCheckerMode(value) {
  if (value == null || value === '') return 'live';
  if (value === 'live' || value === 'off') return value;
  throw new Error(`CHECKER_MODE must be exactly live or off; received ${JSON.stringify(value)}`);
}

const { BINANCE_API_KEY, BINANCE_API_SECRET, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID } = process.env;

// Same D1 database the rest of this repo's scripts already write to —
// state.mjs uses it since this bot runs as a one-shot GitHub Actions
// script with no local disk that survives between cycles (see
// .github/workflows/trading-bot-cycle.yml).
for (const [name, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID })) {
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
}

// DRY_RUN defaults true on purpose: this is an autonomous, leveraged,
// real-money system. It should never place a real order until someone
// deliberately sets DRY_RUN=false after reviewing what it WOULD have
// done (dry-run logs every decision exactly as if it were live).
const DRY_RUN = bool('DRY_RUN', process.env.DRY_RUN, true);

// Required even in dry-run: dry-run still reads REAL account balance/
// positions/prices so the simulation is realistic (it only skips the
// mutating calls — order placement, leverage changes). A key/secret pair
// only needs trade + read permission, never withdrawal — see README.
if (!BINANCE_API_KEY || !BINANCE_API_SECRET) {
  console.error('BINANCE_API_KEY/BINANCE_API_SECRET are not set. Required even for DRY_RUN=true (used for read-only account/position/price data). Generate a TRADE-ONLY key (withdrawal permission OFF) — see README.');
  process.exit(1);
}

export const config = {
  dryRun: DRY_RUN,
  // Operator-selected experimental LIMIT policy. Enabling this is distinct
  // from the model proving a forecast; its performance has its own source.
  activeLimitMode: bool('ACTIVE_LIMIT_MODE', process.env.ACTIVE_LIMIT_MODE, false),
  activeLimitOffsetFloorPct: num(process.env.ACTIVE_LIMIT_OFFSET_FLOOR_PCT, 7.5),
  activeLimitHoldHours: num(process.env.ACTIVE_LIMIT_HOLD_HOURS, 24),
  activeLimitAgreementFloor: num(process.env.ACTIVE_LIMIT_AGREEMENT_FLOOR, 0.6),
  roiExitPolicy: bool('ROI_EXIT_POLICY', process.env.ROI_EXIT_POLICY, false),
  binanceApiKey: BINANCE_API_KEY,
  binanceApiSecret: BINANCE_API_SECRET,
  binanceBase: process.env.BINANCE_FAPI_BASE || 'https://fapi.binance.com',

  cloudflareApiToken: CLOUDFLARE_API_TOKEN,
  cloudflareAccountId: CLOUDFLARE_ACCOUNT_ID,
  d1DatabaseId: FCS_D1_DATABASE_ID,

  signalsBase: process.env.SIGNALS_API_BASE || 'https://frontiercapitalsignals.com/signals',

  // The bot's own money (pot.mjs). Owner, 2026-12-27: "it's gonna use only
  // about $30 on my futures binance account. If say it doubles the money, then
  // it uses 60 and so on." Every percentage below is a percentage of this pot.
  // bankrollSince restarts the count: only bot trades closed after it move the pot.
  bankrollUsd: parseBankroll(process.env.BOT_BANKROLL_USD),
  bankrollSince: parseBankrollSince(process.env.BOT_BANKROLL_SINCE),
  // The veto step (checker.mjs), and its cap on all bot longs, or all bot
  // shorts, together. Ten small longs are one large bet.
  checkerMode: parseCheckerMode(process.env.CHECKER_MODE),
  maxSideExposurePct: num(process.env.MAX_SIDE_EXPOSURE_PCT, 0.25),
  eventDataDir: process.env.EVENT_DATA_DIR || '/var/lib/fcs-events',

  // Position sizing: margin committed per trade, as a fraction of account
  // balance. User: "trade a percentage of the portfolio (5 to 20%) per
  // trade... based on confidence and reliability levels."
  minPositionPct: num(process.env.MIN_POSITION_PCT, 0.05),
  maxPositionPct: num(process.env.MAX_POSITION_PCT, 0.20),
  // Hard ceiling on ALL open positions combined. User: "all open trades
  // not exceeding 50% of the balance/portfolio."
  maxTotalExposurePct: num(process.env.MAX_TOTAL_EXPOSURE_PCT, 0.50),

  // 5–20x: BOTH exact-contract trading range and measured reliability.
  minLeverage: Math.max(5, num(process.env.MIN_LEVERAGE, 5)),
  maxLeverage: num(process.env.MAX_LEVERAGE, 20),
  legacyMinLeverage: num(process.env.MIN_LEVERAGE, 3),
  legacyLeverageMultiplier: num(process.env.LEVERAGE_AGGRESSION_MULTIPLIER, 1.15),

  // Sizing input. The old confidence gate (technique agreement x that
  // asset's best technique accuracy) is gone: agreement across correlated
  // techniques is precisely the "independent evidence" fallacy the engine's
  // v7 audit removed, and topIndicator is no longer published for a
  // withheld row. Authorization is now the engine's job (contract.mjs); what
  // is left for this bot is HOW BIG, and that scales on the conservative
  // edge over the class's own no-skill baseline. The engine's own bar is
  // 0.18; this is the edge at which the bot commits full size.
  edgeFullSize: num(process.env.EDGE_FULL_SIZE, 0.35),

  // A separate, much lower ceiling for positions sourced from confirmed
  // research strategies. Their evidence is an event study rather than a
  // calibrated per-asset forecast record — real, but a different kind — so
  // they may never consume the whole exposure budget.
  maxResearchExposurePct: num(process.env.MAX_RESEARCH_EXPOSURE_PCT, 0.15),
  // Tournament-promoted per-asset models (contract.mjs authorizeTournament).
  // Off unless the operator turns it on; floor size and leverage like
  // confirmed research, their own exposure cap, a stop at k x the published
  // move-size forecast, and no trade within `tournamentMinEdge` of even.
  tournamentTrading: parseBoolean('TOURNAMENT_TRADING', process.env.TOURNAMENT_TRADING, false),
  tournamentMinEdge: num(process.env.TOURNAMENT_MIN_EDGE, 0.03),
  maxTournamentExposurePct: num(process.env.MAX_TOURNAMENT_EXPOSURE_PCT, 0.10),
  tournamentStopSigmas: num(process.env.TOURNAMENT_STOP_SIGMAS, 2),
  // Multiple of a confirmed strategy's own measured worst trade to place its
  // stop beyond. A stop tighter than the drawdown the rule is KNOWN to
  // produce would cut exactly the trades its expectancy depends on.
  researchStopWidening: num(process.env.RESEARCH_STOP_WIDENING, 1.5),

  // Exit geometry from measured path shape (payload.holdingEvidence).
  // Fraction of the measured mean favorable excursion to target. Excursion
  // distributions are right-skewed, so their mean sits above their median —
  // a target at the full mean would be reached less than half the time.
  takeProfitMfeFraction: num(process.env.TAKE_PROFIT_MFE_FRACTION, 0.7),
  // Multiple of the measured mean time-to-peak after which a still-open
  // position is closed: past that point the evidence says the favorable
  // excursion is usually already behind us and the trade is giving back.
  timeExitPeakMultiple: num(process.env.TIME_EXIT_PEAK_MULTIPLE, 1.0),
  // Lower bound on "the worst price arrived before the best" above which the
  // bot waits for that drawdown instead of filling at the signal price.
  patienceAdverseFirstBound: num(process.env.PATIENCE_ADVERSE_FIRST_BOUND, 0.5),

  // Resting entry policy. Authorized calls place a LIMIT below the published
  // signal for a long and above it for a short; the bot never deliberately
  // enters at the signal price. The 5-10% policy band is the operator's
  // requested prior. Exact-asset daily moves and independently measured
  // adverse excursion can widen it, while the calibrated edge can reduce it
  // by at most one point (to a hard 4% floor) for the strongest calls.
  entryOffsetMinPct: num(process.env.ENTRY_OFFSET_MIN_PCT, 5),
  entryOffsetMaxPct: num(process.env.ENTRY_OFFSET_MAX_PCT, 10),
  entryOffsetHighConfidenceFloorPct: num(process.env.ENTRY_OFFSET_HIGH_CONFIDENCE_FLOOR_PCT, 4),
  entryOffsetMaxConfidenceReductionPct: num(process.env.ENTRY_OFFSET_MAX_CONFIDENCE_REDUCTION_PCT, 1),
  entryOffsetDailyMoveMinSamples: num(process.env.ENTRY_OFFSET_DAILY_MOVE_MIN_SAMPLES, 30),
  entryOffsetWrongCallMinSamples: num(process.env.ENTRY_OFFSET_WRONG_CALL_MIN_SAMPLES, 10),
  // Refuse stale/cross-market references. This is especially important for
  // an equity future while the underlying stock feed is closed or delayed.
  maxSignalAgeMinutes: num(process.env.MAX_SIGNAL_AGE_MINUTES, 30),
  maxSignalMarkDeviationPct: num(process.env.MAX_SIGNAL_MARK_DEVIATION_PCT, 3),
  // Binance GTD requires an expiry more than ten minutes out. Measured
  // hours-to-peak shortens the order's life when available; otherwise the
  // declared forecast horizon applies, always capped at one day.
  entryOrderMinMinutes: num(process.env.ENTRY_ORDER_MIN_MINUTES, 15),
  entryOrderMaxHours: num(process.env.ENTRY_ORDER_MAX_HOURS, 24),

  // Range-position entry gate. rangePos is already computed by the live
  // engine (0 = at the predicted range's low end, 1 = at the high end).
  // User: "buys when the asset is closer to the lower predicted range and
  // sells when its closer to the upper [range]."
  entryLowRangePos: num(process.env.ENTRY_LOW_RANGE_POS, 0.25),
  entryHighRangePos: num(process.env.ENTRY_HIGH_RANGE_POS, 0.75),

  // Fear & Greed extreme-reversal conditioning, exact thresholds from the
  // user's own spec: "goes harder, holds the buy a bit longer with a bit
  // of a higher leverage whenever fear and greed is around or below 15
  // and there seems to be a reversal... vice versa (sell when fear and
  // greed is above 85, peaked and its reversing)."
  fearGreedExtremeLow: num(process.env.FEAR_GREED_EXTREME_LOW, 15),
  fearGreedExtremeHigh: num(process.env.FEAR_GREED_EXTREME_HIGH, 85),
  // "Reversal" is now proximity to a real session extreme, read from the
  // measurement-only scalp surface (posInDayRange). The former source, the
  // intraday model's bottomed/peaked flags, was retired for showing no
  // usable edge and its endpoint is a deprecation stub — this condition had
  // been silently unreachable until now.
  reversalDayRangeLow: num(process.env.REVERSAL_DAY_RANGE_LOW, 0.15),
  reversalDayRangeHigh: num(process.env.REVERSAL_DAY_RANGE_HIGH, 0.85),
  extremeAggressionBoost: num(process.env.EXTREME_AGGRESSION_BOOST, 1.25), // multiplier on size/leverage when the extreme+reversal condition fires, still hard-capped at max/max
  extremeHoldMultiplier: num(process.env.EXTREME_HOLD_MULTIPLIER, 1.5), // "holds the buy a bit longer" — multiplies the normal target-hold/cooldown window

  // Risk management not explicitly specified by the user but necessary
  // for an unattended leveraged system — see README's "added on top of
  // your spec" section.
  stopLossMarginFraction: num(process.env.STOP_LOSS_MARGIN_FRACTION, 0.5), // stop when unrealized loss reaches this fraction of the margin committed to that trade
  cooldownMinutes: num(process.env.COOLDOWN_MINUTES, 60), // minimum gap after closing a symbol before re-entering it — avoids fee/slippage churn
  circuitBreakerDrawdownPct: num(process.env.CIRCUIT_BREAKER_DRAWDOWN_PCT, 0.15), // pause NEW entries (existing positions still managed) if equity drawdown from peak exceeds this
  dailyLossLimitPct: num(process.env.DAILY_LOSS_LIMIT_PCT, 0.10), // pause new entries for the rest of the day if realized+unrealized loss since day-start exceeds this
  maxFundingRateAbs: num(process.env.MAX_FUNDING_RATE_ABS, 0.001), // skip entry if funding is this unfavorable or worse against the intended direction (0.001 = 0.1% per 8h)

  // --- Positions the operator opened by hand -------------------------------
  // The bot does not manage them: no stop, no take-profit, no time exit. It
  // watches them each cycle and speaks up only when a reading suggests a large
  // loss is imminent. Thresholds are percentages, negative ones being losses.
  //
  // Distance from the mark to the liquidation price. A liquidation forfeits
  // the entire margin committed, not merely the adverse move, which is what
  // makes proximity to it the sharpest available definition of "a lot of
  // money at stake".
  liquidationWarnPct: num(process.env.LIQUIDATION_WARN_PCT, 25),
  liquidationExtremePct: num(process.env.LIQUIDATION_EXTREME_PCT, 12),
  // Unrealized loss as a share of account equity. Catches a large position
  // bleeding badly while still nowhere near liquidation.
  unrealizedLossWarnPct: num(process.env.UNREALIZED_LOSS_WARN_PCT, -20),
  unrealizedLossExtremePct: num(process.env.UNREALIZED_LOSS_EXTREME_PCT, -35),
  // Shadow ledger: while the engine withholds every call (the v7 cold
  // start), record what the bot WOULD have opened and resolve those against
  // real subsequent prices, so it accumulates its own track record instead
  // of idling. Never places an order — see paper.mjs.
  shadowLedger: bool('SHADOW_LEDGER', process.env.SHADOW_LEDGER, true),
  shadowMaxOpen: num(process.env.SHADOW_MAX_OPEN, 40) // cap concurrent unresolved shadow entries so the resolver's per-cycle price reads stay bounded
};

if (!(config.maxSideExposurePct > 0 && config.maxSideExposurePct <= 1)) throw new Error('MAX_SIDE_EXPOSURE_PCT must be above 0 and at most 1');

if (config.activeLimitMode && (
  !Number.isFinite(config.activeLimitOffsetFloorPct)
  || config.activeLimitOffsetFloorPct < config.entryOffsetMinPct
  || config.activeLimitOffsetFloorPct > config.entryOffsetMaxPct
  || !Number.isFinite(config.activeLimitAgreementFloor)
  || config.activeLimitAgreementFloor <= 0.5 || config.activeLimitAgreementFloor > 1
  || !Number.isFinite(config.activeLimitHoldHours)
  || config.activeLimitHoldHours < 0.25 || config.activeLimitHoldHours > 24
)) throw new Error('active-limit configuration is invalid');
