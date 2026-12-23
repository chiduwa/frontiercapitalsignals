// ===========================================================================
// FRONTIER CAPITAL SIGNALS — Cloudflare Worker (single file, no Vercel)
//
// One Worker serves the dashboard and holds the confluence engine:
//   GET  /signals            -> 301 to /signals/
//   GET  /signals/           -> dashboard HTML
//   GET  /signals/api/signals-> JSON (served from KV cache, <=60 min old)
//   cron */5 * * * *         -> dispatches the external refresh workflow
//                                only when the KV payload is stale
//
// The rest of frontiercapitalsignals.com is untouched: this Worker only
// runs on the route you bind (frontiercapitalsignals.com/signals*).
//
// ---- SETUP (Cloudflare dashboard, ~2 min) --------------------------------
//   1. Workers & Pages -> KV -> Create namespace "FCS_CACHE".
//   2. Workers & Pages -> Create Worker -> paste this whole file -> Deploy.
//   3. Worker -> Settings -> Variables -> KV Namespace Bindings:
//        Variable name: FCS_CACHE   Namespace: FCS_CACHE
//   4. Worker -> Settings -> Domains & Routes -> Add route:
//        frontiercapitalsignals.com/signals*   (your zone)
//   5. Worker -> Settings -> Triggers -> Cron Triggers -> add: */5 * * * *
//   6. Worker -> Settings -> Variables -> add the GITHUB_ACTIONS_TOKEN
//        secret (see README) to enable stale-cache refresh dispatches.
//   7. (optional valuation override) Settings -> Variables -> add
//        TREFIS_OVERRIDES = {"AAPL":275.0,"NFLX":88.0}
//   Then open https://frontiercapitalsignals.com/signals
//
//   wrangler alternative: put this at src/worker.js with a wrangler.toml
//   declaring the KV binding + [triggers] crons = ["*/5 * * * *"], then
//   `npx wrangler deploy`.
// ===========================================================================

import { dispatchTradeJournalAlerts, handleTradeJournalRequest } from './trade-journal.js';
import { watchPage } from './near-page.js';
import { phoneOn } from './push-policy.js';
import { utilityTagsFor } from './utility-tags.js';

const MOUNT = '/signals';
export const CACHE_KEY = 'signals:latest';
// Confirmed live: a single simple/price call for ~20 displayed crypto ids
// got a 429 from CoinGecko with no unusual traffic at all — the same
// shared-egress-IP rate-limiting GitHub Actions runners hit earlier on the
// per-coin history endpoint (see getCryptoDailyHistory), just from
// Workers' shared IP range instead of Actions'. Caching the whole
// /api/prices result for LIVE_PRICE_CACHE_SECONDS caps upstream calls to
// at most once per that window regardless of visitor count — the fix has
// to live here, not in a retry, since the problem is request *volume*
// against a rate limit, not a transient blip a retry would smooth over.
// 60 is also KV's own minimum expirationTtl, so this is as tight as KV
// allows anyway.
export const LIVE_PRICE_CACHE_KEY = 'signals:live-prices';
const LIVE_PRICE_CACHE_SECONDS = 60;
// 1.5x, the same identity band the daily-history match uses.
const LIVE_PRICE_MAX_LOG_GAP = Math.log(1.5);
// Both sources normally quote within a minute (measured 2026-12-20).
const LIVE_QUOTE_MAX_AGE_MS = 15 * 60_000;
const LIVE_QUOTE_MAX_AHEAD_MS = 2 * 60_000;
// When a section's rows were really built: a board carried over from an earlier
// build is as old as that build.
const sectionBuiltAt = (payload, key) => payload?.[key]?.carriedForward?.from || payload?.generated_at || null;
// How long the live-price value SURVIVES in KV, as distinct from how long it is
// considered fresh enough to serve without refetching (LIVE_PRICE_CACHE_SECONDS
// above). These were the same number, which quietly broke the thing this whole
// layer exists for: the cron writes every 5 minutes but the value expired after
// 60 seconds, so for roughly four minutes in five /api/signals found nothing to
// merge and fell back to the last heavy build's prices — hours old whenever the
// model layer was stale. Now the value persists across several cron intervals
// (surviving a couple of missed ticks), while the request path still refetches
// once it is older than LIVE_PRICE_CACHE_SECONDS, so CoinGecko rate-limit
// protection is unchanged.
const LIVE_PRICE_KV_TTL_SECONDS = 15 * 60;
// Written by scripts/intraday-tick.mjs (its own ~5-minute cron, not this
// Worker) — a single pre-computed KV read here, same "Worker never
// computes, only serves" shape as CACHE_KEY/getCached below, just a
// separate key and a shorter freshness window (the intraday pipeline is
// meant to be far fresher than the hourly-ish engine).
export const INTRADAY_CACHE_KEY = 'signals:intraday';

// ----------------------------- CONFIG ---------------------------------------

export const CACHE_SECONDS = 3600;
// GitHub Actions' native cron can delay or drop clusters of scheduled runs.
// Cloudflare invokes this lightweight Worker cron independently; it reads one
// KV value and only asks GitHub to run the existing heavy external build after
// the cached payload actually becomes stale. The KV lock avoids repeat
// dispatches while a delayed GitHub job is still starting.
const REFRESH_DISPATCH_LOCK_KEY = 'signals:refresh-dispatch-lock';
const REFRESH_DISPATCH_LOCK_SECONDS = 30 * 60;
// Cooldown after a FAILED dispatch. Deliberately much shorter than the success
// lock (a failure means no build was started, so recovery should be retried
// soon) but long enough that a broken token cannot turn every inbound request
// into an outbound GitHub call.
const REFRESH_DISPATCH_FAILURE_COOLDOWN_SECONDS = 5 * 60;
// Running session extremes for the descriptive day-trading read. This lives in
// KV rather than D1 because it is written on every cron tick.
const SESSION_EXTREMES_KEY = 'signals:session-extremes';
const SESSION_EXTREMES_TTL_SECONDS = 3 * 24 * 3600;
const REFRESH_DISPATCH_STATUS_KEY = 'signals:refresh-dispatch-status';
const REFRESH_DISPATCH_STATUS_SECONDS = 24 * 60 * 60;
const GITHUB_WORKFLOW_DISPATCH_BASE = 'https://api.github.com/repos/chiduwa/frontiercapitalsignals/actions/workflows/';
const GITHUB_REFRESH_DISPATCH_URL = GITHUB_WORKFLOW_DISPATCH_BASE + 'signals-refresh.yml/dispatches';

// Workflows whose VALUE depends on firing near a fixed cadence, dispatched from
// this Worker's cron because GitHub's scheduler does not deliver sub-daily
// crons on this repo. Measured 2026-09-15 over the trailing run history:
//
//   signals-microstructure  4x/hour requested ->   7% delivered, median gap 199min (want 15)
//   signals-live-scan       1x/hour requested ->  26% delivered, median gap 247min (want 60)
//   -- versus --
//   every DAILY cron in this repo -> 100% delivered, median gap 1436-1439min (want 1440)
//
// So this is not "GitHub cron is unreliable" in general; it is specifically
// unreliable below a daily cadence, which is why the daily research jobs stay
// on their own GitHub schedules and are deliberately NOT listed here.
//
// Delivered is not on time, though (measured 2026-10-02, last 30 runs each):
// every daily cron here STARTS hours late: medians +2.9h to +5.6h, the
// morning ones worst. Signals Daily (02:37) +5.3h, last week +6.3h. For a
// research job that is harmless (and Signals Daily's 08:30-09:20
// start happens to land just after Binance's portal publishes the previous
// day's derivatives files, 06:50-09:19 UTC), so they stay where they are. The
// one daily job whose value decays by the hour is the big-move watch: its
// digest reached the phone 9-10 hours after the close it ranks, by which time
// 30% of the moves it flags had already happened (docs/ROTATION.md section 9).
// It gets a day-aligned lane below. Signals Daily itself has only a backstop,
// for a day on which GitHub has not run it by noon UTC.
//
// Both jobs listed here are idempotent against an extra firing by construction
// -- microstructure rejects an overlapping window at write time, live-scan's
// UNIQUE (config_id, symbol, cast_at) rejects a duplicate cast -- so the
// surviving GitHub schedule can stay on as fallback coverage without either
// one being able to double-count evidence.
//
// NOTHING heavy moves INTO the Worker: this only replaces the trigger. The
// engine stays in GitHub Actions for the reason stated in wrangler.toml.
export const CADENCE_DISPATCHES = Object.freeze([
  Object.freeze({
    workflow: 'signals-microstructure.yml',
    key: 'signals:cadence:microstructure',
    // The pooled cross-venue test wants many independent five-minute windows
    // spread across many hours of the day. At 7% delivery it was not merely
    // accumulating evidence ~14x slowly, it was accumulating it in whichever
    // hours GitHub happened to deliver -- a time-of-day sampling bias inside
    // the very analysis that is looking for a time-of-day-sensitive effect.
    intervalSeconds: 15 * 60
  }),
  Object.freeze({
    workflow: 'signals-health.yml',
    // Asks the live site whether it is working. Half-hourly because the two
    // failure modes it exists for -- a stale payload and a frozen learning
    // loop -- are both measured in hours, so checking faster would only add
    // noise. Its own GitHub schedule stays on as the backstop for the one
    // case this cron cannot cover: the Worker itself being down.
    key: 'signals:cadence:health',
    intervalSeconds: 30 * 60
  }),
  Object.freeze({
    workflow: 'signals-live-scan.yml',
    // Hourly and no faster: every configuration is defined on hourly bars, so
    // scanning twice inside one bar re-evaluates a closed bar and spends the
    // fetches to have its casts rejected.
    key: 'signals:cadence:live-scan',
    intervalSeconds: 60 * 60,
    // Aligned to the clock, not to the last dispatch (2026-09-26). An exhaustion
    // warning is worth most in its first hours (the measured excess is already
    // -1.8% at 4h against -3.2% at 24h), and a free-running hourly timer landed
    // the scan anywhere from minutes to an hour after the bar it needs had
    // closed. Now: one dispatch per clock hour, on the first cron tick at or
    // after minute 1, so the scan reads a bar that closed a few minutes ago.
    alignToHour: true,
    afterMinute: 1
  }),
  Object.freeze({
    workflow: 'signals-big-move-watch.yml',
    // Once per UTC day, on the first tick at or after 00:20: the 00:00 close
    // it ranks is final, and the early pass adds it in memory from Binance or
    // Yahoo (big-move-watch-io.mjs EARLY). Idempotent against the other two
    // triggers by construction: the first ranking of a close is its record,
    // and one push goes out per close.
    key: 'signals:cadence:big-move-watch',
    intervalSeconds: 24 * 3600,
    alignToDay: true,
    afterHour: 0,
    afterMinute: 20
  }),
  Object.freeze({
    workflow: 'daily-intelligence.yml',
    // The site's daily briefs (2026-12-07). GitHub's own 07:00 cron started
    // them at 15:28-15:59 UTC on 12-04..12-06, skipped 12-01, and had not
    // started by 19:30 on 12-07, so the health probe's deploy-freshness check
    // (content older than 40 h) warned every afternoon. Once per UTC day on the
    // first tick at or after 07:00; a deploy later in the day catches up the
    // same day. The GitHub schedule stays on as the backstop, and is harmless:
    // generate-intelligence.mjs skips a day that already has its posts, so a
    // late second run makes no Gemini calls.
    key: 'signals:cadence:daily-intelligence',
    intervalSeconds: 24 * 3600,
    alignToDay: true,
    afterHour: 7,
    afterMinute: 0
  }),
  Object.freeze({
    workflow: 'signals-daily.yml',
    // A backstop, not a new schedule (2026-12-23). GitHub usually starts the
    // daily data job between 08:30 and 11:30 UTC, but from 12-07 to 12-16 it
    // slid to between 12:00 and 22:01, and every daily input waited with it.
    // From 12:00 the Worker starts it, only if it has not reported today.
    key: 'signals:cadence:daily',
    intervalSeconds: 24 * 3600,
    alignToDay: true,
    afterHour: 12,
    afterMinute: 0,
    unlessReported: 'daily-refresh'
  })
]);
// 250, raised from 100 on 2026-09-06. The old value's stated reason was that
// a smaller page "saved request budget" for the per-coin daily-history fetch —
// which was never true of THIS call: /coins/markets returns up to 250 rows in
// a single request either way, confirmed live (per_page=250 -> HTTP 200, 250
// rows, sparklines intact, 1.06s). The page size was never the thing competing
// with the history budget; the history fetch's own supplier was, and that is
// fixed separately in fetchCryptoDailyHistories below.
//
// What the wider page actually buys, measured against the live top 250 on the
// day of the change: the mcap/volume floors below admit 168 coins rather than
// 71. Those floors are unchanged — the extra 97 are assets that already
// cleared the user's own liquidity bar and were excluded only by an arbitrary
// rank cutoff. The thinnest admitted at rank ~250 is ~$117M cap / ~$18M daily
// volume, still an order of magnitude above the $30M/$2M floor.
//
// Widening the screened set does NOT widen what gets published: every added
// asset starts with no evidence in its own (asset, side, horizon, score,
// range) cells and is therefore WITHHELD until it earns a call, exactly like
// any other cold asset. See the publication gates below.
// 500 as of 2026-09-12, from 250. CoinGecko caps per_page at 250, so
// getCryptoMarkets now pages; the constant is the total, not a page size.
//
// The screened set was NOT the binding constraint on coverage, and raising it
// alone would not have helped. Measured on the live pipeline that day:
//
//   250 fetched -> ~190 clear the floors -> 165 survive stablecoin/collision
//   removal -> 146 obtain trustworthy daily bars and are actually scored.
//
// The retrospective labels every one of the other 104 "out-of-universe", which
// reads as a universe-size problem and is not one: of 88 such episodes, 86
// would have cleared the floors. They were lost at the DAILY BAR step, not at
// the list. Symbols like APEPE, STONK, TIBBIR and LAPTOP have zero rows in
// asset_daily_bars — no supplier serves them — while AI (49 bars) and MARSCOIN
// (42 bars) are simply too young for indicators that need 200.
//
// So the widening is gated on supply, not on rank. See CRYPTO_CHEAP_TAIL_RANK.
export const CRYPTO_UNIVERSE = 500;
// Beyond this rank a coin is admitted ONLY if a ticker-keyed venue can serve
// its daily bars for free. This is the whole economics of the widening.
//
// Measured over ranks 251-500: 113 of 250 clear the floors, and 68 of those
// trade as a USDT pair on Binance — whose daily bars come from
// data-api.binance.vision, a static unmetered bucket already supplying 104 of
// the current 146. Those 68 cost ~68 requests to a host with no rate limit and
// are real, liquid mid-caps the boards have simply never been able to see:
// GLM, BAT, IMX, SAND, ZK, QTUM, ZRX, RSR, ORDI, ORCA, DGB.
//
// The other 45 would fall to the per-coin CoinGecko queue, which is paced at
// one request every 3 seconds precisely because bursting it gets this project
// throttled to zero rows (see CRYPTO_HISTORY_BATCH, and the supply backfill's
// own note about a penalty that outlasted the run). Adding 45 there costs ~135
// seconds of wall clock on a build already at ~254s, to cover the least liquid
// names in the set. That is the trade this gate declines.
//
// Reliability is unaffected either way: a thin-history coin does not get a
// worse signal, it gets FEWER signals — every indicator that needs more bars
// than exist returns null and its technique abstains, which is the same
// graceful degradation any cold asset already gets. And a widened screen still
// publishes nothing new on its own; every added asset starts with no evidence
// in its own cells and is withheld until it earns a call.
export const CRYPTO_CHEAP_TAIL_RANK = 250;
// Multiples of an asset's own median absolute daily move at which the `moveext`
// technique calls a day stretched. Two, not a swept optimum — see the technique.
export const MOVE_EXTENSION_STRETCHED = 2;
export const CRYPTO_MIN_MCAP = 30_000_000;
export const CRYPTO_MIN_VOLUME = 2_000_000;
// 365, not 210: a real 52-week window for dwellAtExtreme(), matching
// 365 is the actual ceiling, not a choice: confirmed live that CoinGecko's
// free/public tier hard-rejects anything past 1 year (error code 10012,
// "Public API users are limited to querying historical data within the
// past 365 days") — a real production outage caught the same day this
// was bumped to 2000 hoping for multi-year seasonal-analog data (every
// single one of ~76 coins failed that run, 0/76 vs the usual ~36-37/76).
// Practical effect: seasonalAnalog() can never find a candidate year for
// crypto on this plan (it needs cycleLength + windowDays + forwardDays,
// so >365 days, to compare even one year back) — it'll correctly return
// null every time via its own length check, same code path as "too young,"
// just universally true for crypto rather than only the newest coins.
// Equities don't have this ceiling (Yahoo's own history goes back
// years), so seasonalAnalog is effectively equities-only in practice.
export const CRYPTO_HISTORY_DAYS = 365;
// Sequential, not concurrent: a live run showed ~100% of per-coin history
// calls failing when fired in bursts of 5 from a GitHub Actions runner
// (shared CI IP ranges are more rate-limit-prone against CoinGecko's free
// tier than an arbitrary residential IP). One request at a time with a
// real gap between them is slower but reliable — there's no CPU/wall-clock
// pressure here like there would be inside a Worker request.
const CRYPTO_HISTORY_BATCH = 1;
const CRYPTO_HISTORY_DELAY_MS = 3000;

// Always evaluated and always shown in their own pinned dashboard section
// (see rankBoards' favorites below), regardless of current rank or
// whether they'd otherwise crack the top-10 breakout/breakdown boards —
// the user wants these specific symbols visible every run, not just when
// they happen to place. Also bypasses the CRYPTO_MIN_MCAP/CRYPTO_MIN_VOLUME
// floor below (still subject to CRYPTO_BLOCKLIST and simply needing to be
// in CoinGecko's fetched top-CRYPTO_UNIVERSE page at all), so "always"
// actually means always, not "usually, since they're currently large-cap."
//
// This list is also the day-trading universe (dayTradingUniverse) and the
// scope of the published dailyRange table, so a symbol dropping out of it
// silently removes the asset from three separate reads at once. What it is
// NOT is a licence to publish: a favorite faces the same trustworthy-daily-
// history gate, the same class-skill gate and the same per-cell evidence
// requirement as anything else, and shows as withheld when it has not
// earned a call. Pinned means always measured and always visible, never
// always called. See buildPayload's rescue pass for the fetch-side half of
// keeping that promise.
export const FAVORITE_SYMBOLS = new Set(['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB']);
// Coins with a day zone (forecast top/low) and its pushes: the favorites plus
// NEAR (Kwame 2026-12-07: "add NEAR to the alerts too"; he trades it). NEAR is
// kept out of FAVORITE_SYMBOLS so the board, rescue pass and accuracy keys
// are unchanged.
export const DAY_ZONE_SYMBOLS = new Set([...FAVORITE_SYMBOLS, 'NEAR']);

export const CRYPTO_BLOCKLIST = new Set([
  'usdt','usdc','usds','usde','dai','fdusd','pyusd','tusd','usdp','gusd','frax',
  'lusd','susd','usdd','usdy','usd0','usdtb','rlusd','eurc','eurt','usdx','buidl',
  'wbtc','weth','wsteth','steth','cbbtc','cbeth','reth','weeth','rseth','ezeth',
  'jitosol','msol','bnsol','tbtc','lbtc','solvbtc','wbeth','frxeth','sfrxeth',
  'oseth','lseth','swbtc','meth','susds','sdai','xaut','jlp','wbnb',
  // Found live 2026-08-24 while verifying the long-term-potential
  // category: all three traded in a tight $0.96-$1.01 band across their
  // full archived history (confirmed via direct query, not assumed from
  // the ticker name) — stable-value assets that slipped past this list
  // and were showing up as false "long-term potential" candidates simply
  // by virtue of never moving much at all.
  'bfusd','gho','usd1',
  // Found live 2026-08-31, from the user's own report that USDG was being
  // shown as "⏳ Consolidating ↓" on the breakdown board. USDG (Paxos'
  // Global Dollar) is named neither "USD-something" in a way the regex
  // below caught nor listed here, so it passed every gate and then
  // trivially satisfied the T27 accum technique: a $1 peg ALWAYS has
  // squeezed Bollinger bands and |chg7d| < 5%, so `coiled` is
  // permanently true for it and the only thing left deciding direction
  // is OBV — which for a stablecoin is mint/redeem flow, not
  // accumulation. A peg cannot "consolidate"; it has nothing to
  // consolidate toward.
  //
  // Checking the whole live top-100 the same way (not just USDG) turned
  // up four more of the same class already in the fetched universe, two
  // of which were also on live boards: FIGR_HELOC (a $21.9B tokenized
  // HELOC, sitting on BOTH the breakdown and long-term-potential
  // boards), U (United Stables, on long-term-potential), and USDGO —
  // which archive.mjs's own day-trade notes had already identified as a
  // stablecoin back on 2026-08-25 without anyone adding it here.
  'usdg','usdgo','u','figr_heloc','ausd','usdf',
  // Tokenized money-market/T-bill funds. Not stablecoins and not $1-
  // anchored (USTB trades ~$11.19, BCAP ~$106.25), but identical in the
  // only respect that matters to a directional board: they accrue yield
  // in a straight line and never trade on sentiment. Same live top-100
  // sweep, 2026-08-31.
  'buidl','jtrsy','usyc','ustb','jaaa','bcap','eutbl','eursafo'
]);

// A ticker list can only ever describe pegs that were known when it was
// written — USDG is the direct proof of that: it sat in the top 30 by
// market cap for months and still slipped through, because nothing about
// the strings "USDG" or "Global Dollar" says "peg". So the list above is
// now only the cheap fast path, and THIS is the actual gate: a
// behavioural test that asks what the asset's price series does rather
// than what it is called, and therefore catches a peg launched tomorrow
// under a name nobody has seen yet.
//
// The measure is the MEDIAN absolute bar-over-bar return. Median, not
// range or standard deviation, specifically because the range is not
// robust: FIGR_HELOC's 7-day high/low band is 5.43% — wider than PAX
// Gold's — purely from a handful of stale/outlier prints in a thin RWA
// book, so a max-min test clears it while a median test puts it at
// 0.0101%, exactly where it belongs.
//
// Calibrated against the live CoinGecko top-100 on 2026-08-31 (hourly
// sparkline, 168 points). The two populations do not overlap or even
// come close:
//
//   every peg / T-bill fund / flat RWA (24 assets)  <= 0.0101%
//   ---------------------------- 7x gap ----------------------------
//   LEO 0.0750%  BDX 0.0837%  HTX 0.0852%  XAUT 0.0890%  PAXG 0.0929%
//
// PAXG and XAUT matter as the near-miss cases worth protecting: gold is
// genuinely low-volatility and genuinely directional, and it sits ~9x
// above the threshold, so this test does not quietly swallow the slow
// movers it is most at risk of swallowing. 0.03% is placed in the middle
// of that gap on a log scale — 3x above the highest peg, 2.5x below the
// lowest real asset.
export const PEG_MEDIAN_BAR_RETURN_PCT = 0.03;
// Below this many usable points the median is not a meaningful estimate
// and the test abstains (returns pegged: false) rather than guessing —
// same discipline as every reliability gate in this file: no opinion is
// better than an opinion from four data points.
export const PEG_MIN_SAMPLES = 48;

// Pure and synchronous so it is directly unit-testable, same shape as
// dailyMovementStats/realizedVolPct below. `closes` is any evenly-spaced
// price series — the 7-day hourly sparkline every crypto row already
// carries, or real daily bars (archive.mjs's long-term-bottom scan feeds
// it the latter).
//
// The same constant is used for both intervals, but NOT because a
// percentage return is interval-independent — it is not; a random walk's
// per-bar return scales with the square root of the bar length, so daily
// moves run several times larger than hourly ones. The reason one
// threshold covers both is that a peg is pinned rather than random: it
// mean-reverts to its anchor, so its per-bar move barely grows with the
// interval while a real asset's grows as expected. That makes the two
// populations separate FURTHER apart on longer bars, not closer.
// Measured directly over 365 daily closes rather than assumed:
//
//   pegs     USDC 0.0085%  USDT 0.0099%  USDG 0.0101%  DAI 0.0195%
//   real     PAXG 0.6376%  LEO 0.6735%   TRX 0.7436%   BTC 1.2486%
//
// A 32x gap on daily bars against 7x on hourly, with 0.03% comfortably
// inside both. If this is ever pointed at a much shorter bar (minutes),
// re-measure before trusting it — the argument above is about pegs not
// scaling, and it has only been checked at these two intervals.
// How far a pinned asset currently sits from its own anchor, in percent.
// The anchor is the series' own median, not an assumed $1: the pegs this
// engine actually excludes include tokenized T-bill funds anchored around
// $11 and $106, and a hardcoded dollar would score those as permanently,
// enormously depegged. Null when there is not enough series to say.
export function pegAnchorDeviationPct(closes, price) {
  const vals = (closes || []).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!vals.length || !Number.isFinite(price) || price <= 0) return null;
  const mid = Math.floor(vals.length / 2);
  const anchor = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  if (!anchor) return null;
  return Math.abs(price / anchor - 1) * 100;
}

export function pegBehaviour(closes) {
  const moves = [];
  for (let i = 1; i < (closes || []).length; i++) {
    const prev = closes[i - 1], cur = closes[i];
    if (prev > 0 && cur > 0) moves.push(Math.abs(cur / prev - 1) * 100);
  }
  if (moves.length < PEG_MIN_SAMPLES) return { pegged: false, medianPct: null, samples: moves.length };
  moves.sort((a, b) => a - b);
  const mid = Math.floor(moves.length / 2);
  const medianPct = moves.length % 2 ? moves[mid] : (moves[mid - 1] + moves[mid]) / 2;
  return { pegged: medianPct <= PEG_MEDIAN_BAR_RETURN_PCT, medianPct, samples: moves.length };
}

// Ticker blocklists are necessary but not sufficient: CoinGecko can add a
// newly launched peg before it is known here. Keep obvious USD-pegged assets
// out of directional boards even when their ticker is new, without excluding
// ordinary assets whose names merely contain "usd".
export function isStableValueAsset(asset) {
  const symbol = String(asset?.symbol || '').toLowerCase();
  const id = String(asset?.id || '').toLowerCase();
  const name = String(asset?.name || '').toLowerCase();
  if (CRYPTO_BLOCKLIST.has(symbol)) return true;
  if (/^(usd|usdt|usdc|usde|usds|dai|fdusd|pyusd|tusd|usdp|gusd|frax|lusd|susd|usdd|usdy|usd0|usdtb|rlusd|eurc|eurt|bfusd|gho|usd1|usdg|usdgo|ausd|usdf|usdl|usdo|usdb|usdn|deusd|usx)$/.test(symbol)) return true;
  // Pegged to another fiat currency: their moves are that currency against
  // the dollar, not a crypto view. JPYC ranked 4th among "possible
  // multi-month lows" (2026-09-23) on the yen's year; its series is also too
  // noisy for pegBehaviour to call it pegged, so it needs naming.
  if (/^(jpyc|gyen|xsgd|eurcv|eurs|eure|eurq|eurr|euri|aeur|veur|zchf|xchf|tryb|cadc|idrt|bidr|brz)$/.test(symbol)) return true;
  if (/(stablecoin|usd coin|usd institutional|tether|dai stablecoin|frax usd|pax dollar|trueusd|gemini dollar|usdd)/.test(name)) return true;
  if (/(^|-)usd-?stable/.test(id)) return true;
  return false;
}

// Deliberately NOT folded into isStableValueAsset: these are suggestive
// name patterns, not proof, and on their own they are wrong often enough
// to matter. Caught live while calibrating this (2026-08-31): the token
// literally named "Stable" (id stable-2) is a perfectly ordinary
// directional asset — +7.2% in 24h, -14.9% over 30 days — and a plain
// /\bstable\b/ name ban would have silently deleted it from the boards,
// which is the same class of error as showing USDG a Consolidating badge,
// just in the opposite direction and harder to notice.
//
// So a soft match only counts when the price series agrees, and the
// series is always allowed to overrule the name. Kept as its own export
// so the asymmetry is visible and testable rather than buried in a
// boolean expression.
export function looksLikePegByName(asset) {
  const name = String(asset?.name || '').toLowerCase();
  if (/\b(gold|silver|oil|commodit)/.test(name)) return false; // PAXG/XAUT trade on the metal, not a peg
  if (/\b(dollar|stablecoins?)\b/.test(name)) return true;
  if (/(t-bills?|treasury|money market|short duration|overnight)/.test(name)) return true;
  return false;
}

// The gate the crypto pipeline actually calls.
//
//   hard name/ticker match           -> excluded outright (works with no
//                                       history at all, e.g. a peg's
//                                       first day of trading)
//   behavioural match                -> excluded outright (catches pegs
//                                       nobody has listed yet — USDG's
//                                       whole lesson)
//   soft name match + flat series    -> excluded (belt and braces)
//   soft name match + moving series  -> KEPT; the prices win
//
// `closes` optional: with none, this degrades to the hard test only,
// rather than failing open or guessing from the name alone.
export function isNonDirectionalAsset(asset, closes) {
  if (isStableValueAsset(asset)) return true;
  const peg = pegBehaviour(closes);
  if (peg.pegged) return true;
  // A soft name match needs the series to at least not contradict it.
  // 4x the peg threshold is still an extremely quiet asset in crypto
  // terms — well under LEO, the quietest real token in the live top 100 —
  // so this only widens the net over genuinely inert instruments.
  if (looksLikePegByName(asset) && peg.medianPct != null && peg.medianPct <= PEG_MEDIAN_BAR_RETURN_PCT * 4) return true;
  return false;
}

export function dailyMovementStats(bars) {
  const moves = [];
  for (let i = 1; i < (bars || []).length; i++) {
    const prev = bars[i - 1]?.close, close = bars[i]?.close;
    if (prev > 0 && close > 0) moves.push({ date: bars[i].date || null, pct: (close / prev - 1) * 100, dollar: close - prev });
  }
  if (!moves.length) return null;
  const by = (field, sign) => moves.reduce((best, row) => sign * row[field] > sign * best[field] ? row : best, moves[0]);
  const sorted = moves.map((m) => Math.abs(m.pct)).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    highestGain: by('pct', 1),
    highestLoss: by('pct', -1),
    medianAbsPct: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    samples: moves.length
  };
}

// The equity universe. Widened 61 -> 290 on 2026-09-06.
//
// Unlike crypto, nothing was ever rationing this list: Yahoo answered a live
// 193-symbol 10-year chart sweep in 3.3s at POOL_CONCURRENCY and a 156-symbol
// quoteSummary sweep in 1.8s, both with zero rate-limit responses, against a
// build that already had ~35 minutes of unused headroom in its 45-minute
// budget. The old 61 was a hand-picked starting set, not a ceiling anyone had
// measured.
//
// Every added ticker was verified live before landing here, against the same
// two endpoints the build itself uses: >= 300 daily bars in a 10-year request,
// and >= $20M/day in dollar volume (price x regularMarketVolume). That is what
// removed MMC/ZI/CFLT (no longer quoted under those tickers) and PARA (post-
// merger stub, ~$0.4M/day). Names that had already been acquired or taken
// private — JNPR, SQ, DFS, X, CYBR, EA — were caught the same way and are
// deliberately absent.
//
// THREE TICKERS ARE DELIBERATELY EXCLUDED despite passing both tests: STX
// (Seagate), S (SentinelOne) and U (Unity). CROSS_CLASS_TICKER_COLLISIONS
// below is derived from this list, so adding an equity ticker silently EVICTS
// the same-named crypto from the crypto universe. Stacks ($496M) and Sonic
// ($119M) both qualify as crypto today and are worth more to this engine than
// the equities that would displace them. Anything added here in future must be
// checked against the live crypto universe the same way.
//
// ORDER MATTERS AT THE FRONT: intraday.mjs' selectIntradayWatchlist takes
// slice(0, EQUITY_MEGACAP_COUNT) of this array as the day-trading equity set,
// so the first eight entries must stay the mega-caps.
//
// As with the crypto widening, this changes what is SCREENED, not what is
// PUBLISHED — every added name starts with no evidence in its own cells and is
// withheld until it earns a call.
export const STOCK_WATCHLIST = [
  // Mega-caps. selectIntradayWatchlist depends on these eight staying first.
  'AAPL','MSFT','NVDA','GOOGL','AMZN','META','TSLA','AVGO',
  // Banks, brokers, card networks, exchanges, insurers
  'JPM','GS','MS','BAC','WFC','C','V','MA',
  'BLK','SCHW','AXP','COF','PNC','USB','TFC','STT',
  'SPGI','MCO','ICE','CME','NDAQ',
  'AIG','MET','PRU','TRV','ALL','PGR','CB','AON',
  // Energy: majors, refiners, services, E&P, midstream
  'XOM','CVX','COP','MPC','VLO','PBF','DINO',
  'SLB','HAL','BKR','OXY','DVN','FANG','EOG','PSX','KMI','WMB','OKE','LNG',
  // Utilities and clean energy
  'FSLR','ENPH','RUN','NEE','DUK','SO','AEP','D','EXC','SRE',
  // Industrials, defense, transport, capital goods
  'GE','BA','CAT','DE','LMT','RTX',
  'HON','MMM','EMR','ETN','PH','ITW','CSX','UNP','NSC','FDX','UPS','WM','URI','PWR',
  'GEV','VRT','ROK','DOV','CMI','PCAR',
  // Semis and semicap
  'TSM','ASML','AMD','MU','INTC','QCOM',
  'TXN','AMAT','LRCX','KLAC','ADI','NXPI','ON','MRVL','ARM','TER','MCHP','SWKS','QRVO',
  // Hardware, networking, storage
  'DELL','SMCI','WDC','ANET','CSCO','GLW','HPQ','HPE','CIEN',
  // Software, internet, media, gaming
  'NFLX','DIS','ORCL','IBM','CRM','NOW','PLTR','ADBE','SAP','INTU','ADSK','WDAY','TEAM','HUBS','GTLB',
  'MDB','OKTA','TWLO','DOCU','ZM','TTD','APP','TTWO','RBLX','PINS','SPOT','ROKU','WBD','CMCSA',
  // Security
  'CRWD','PANW','ZS','DDOG','SNOW','NET','FTNT','TENB','RPD','QLYS','ESTC',
  // Healthcare: pharma, biotech, devices, payers, distribution
  'UNH','LLY','JNJ','ISRG',
  'PFE','MRK','ABBV','AMGN','GILD','BMY','VRTX','REGN','MRNA','BIIB','ZTS',
  'TMO','DHR','ABT','MDT','SYK','BSX','CI','CVS','HUM','ELV','MCK','HCA',
  'CRSP','NTLA','TEM',
  // Consumer: staples, discretionary, retail, restaurants, travel
  'COST','WMT','TGT','HD','LOW','NKE','SBUX','MCD','CMG','YUM',
  'KO','PEP','PG','CL','KMB','MDLZ','GIS','KHC','EL','LULU','ROST','TJX','ORLY','AZO',
  'ABNB','BKNG','MAR','HLT','RCL','CCL','NCLH','DAL','UAL','AAL','LUV',
  // Autos and mobility
  'F','GM','RIVN','LCID','NIO','LI','XPEV','HMC','TM','APTV','BWA',
  // Telecom
  'T','VZ','TMUS',
  // Materials, metals, mining, chemicals
  'LIN','APD','SHW','FCX','NEM','NUE','STLD','CLF','AA','DOW','DD','ALB','MP',
  // REITs
  'AMT','PLD','EQIX','SPG','O','CCI','PSA','DLR','WELL',
  // Fintech, crypto-adjacent, high-beta growth
  'COIN','HOOD','MSTR','DASH','UBER','SNAP',
  'SHOP','PYPL','SOFI','AFRM','UPST','TOST','NU','RDDT',
  // International / ADRs
  'BABA','JD','PDD','SE','MELI','GRAB',
  // Emerging tech: quantum, nuclear, eVTOL, space
  'IONQ','RGTI','OKLO','SMR','JOBY','ACHR','ASTS','RKLB','LUNR'
];

// Operational/archive tables created before asset_class was part of every key
// cannot safely hold a crypto and an equity with the same ticker. DASH (Dash
// and DoorDash) exposed the defect by producing an impossible interleaved
// price series. Until the key migration is complete, fail closed for any
// crypto ticker present in the equity universe rather than corrupting both
// assets' learning records. This is dynamic, so the next collision is caught
// before it lands rather than added to a one-off denylist after damage.
export const CROSS_CLASS_TICKER_COLLISIONS = new Set(STOCK_WATCHLIST);
export function hasCrossClassTickerCollision(symbol) {
  return CROSS_CLASS_TICKER_COLLISIONS.has(String(symbol || '').toUpperCase());
}

export const OVERVIEW_SYMBOLS = ['SPY', 'QQQ', '^VIX'];

// The subset of OVERVIEW_SYMBOLS that is ARCHIVED to asset_daily_bars.
//
// SPY's closes are the equities correlation benchmark — buildStockMetrics
// passes them to correlationWithBenchmark for m.corr, which the dwell technique
// reads to decide whether an asset is decoupled from the broader market. That
// made SPY a model INPUT while it was still only ever fetched live, so it never
// reached the permanent archive and the walk-forward replay had no benchmark to
// reconstruct: the stock replay reported "bench SPY (absent)" and ran with
// m.corr null for every asset and every anchor, silently measuring a slightly
// different model than the live one.
//
// QQQ rides along because it is one more Yahoo call a day against a universe
// already in the hundreds, and having it archived means the next lane that
// wants a growth-vs-broad-market spread does not need another migration.
//
// ^VIX is deliberately excluded. It is displayed, not consumed as a per-asset
// model input, and the caret is a naming hazard in a symbol column every other
// consumer treats as a plain ticker.
export const ARCHIVED_OVERVIEW_SYMBOLS = [
  { symbol: 'SPY', yahoo: 'SPY', label: 'S&P 500 ETF' },
  { symbol: 'QQQ', yahoo: 'QQQ', label: 'Nasdaq 100 ETF' }
];

// Macro benchmarks: not screened against the confluence score like crypto/
// stocks are (nothing "trades" DXY/Gold/Oil here), fetched purely as
// market-wide context and — via the permanent archive (see
// scripts/backfill-history.mjs, which includes these in its universe) — as
// candidate leaders for the cross-asset lead/lag engine. A lot of textbook
// lead/lag relationships run through exactly these three (a rising dollar
// often leads crypto/gold weaker, oil leads inflation-sensitive equities,
// etc.). `yahoo` is the fetch ticker; `symbol` is the stable name used
// everywhere else in the pipeline (archive rows, payload.overview, D1).
// UST10Y is Yahoo's ^TNX (same no-crumb chart endpoint as yahooDaily). UST2Y
// comes from the US Treasury since 2026-12-23 (treasuryYields): Yahoo has no
// 2-year index, and the futures used until then (2YY=F) hardly trade. They sat
// at 4.775 from 11-02 to 11-27 while the real yield moved, then stopped. Their daily spread (UST10Y - UST2Y, the standard "2s10s"
// convention — negative means an inverted curve, a classic recession
// signal) is computed separately as a derived SPREAD:2s10s pseudo-symbol,
// same pattern as the SECTOR:* composites from the prior round.
export const BENCHMARK_SYMBOLS = [
  { symbol: 'DXY', yahoo: 'DX-Y.NYB', label: 'US Dollar Index' },
  { symbol: 'GOLD', yahoo: 'GC=F', label: 'Gold futures' },
  { symbol: 'OIL', yahoo: 'CL=F', label: 'WTI crude futures' },
  { symbol: 'UST2Y', treasury: true, label: '2-Year Treasury yield' },
  { symbol: 'UST10Y', yahoo: '^TNX', label: '10-Year Treasury yield' }
];

const FETCH_TIMEOUT_MS = 9000;
const POOL_CONCURRENCY = 8;
const UA = 'Mozilla/5.0 (compatible; FrontierCapitalSignals/2.0)';

// ----------------------------- CORE MATH ------------------------------------

export const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));

export function sma(values, period) {
  if (!values || values.length < period) return null;
  let s = 0;
  for (let i = values.length - period; i < values.length; i++) s += values[i];
  return s / period;
}

export function ema(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1);
  let e = 0;
  for (let i = 0; i < period; i++) e += values[i];
  e /= period;
  const out = new Array(period - 1).fill(null);
  out.push(e);
  for (let i = period; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

// Full RSI history, not just the latest value — same Wilder's-smoothing
// math as before, just keeping every intermediate value instead of
// discarding all but the last. Lets the reversal technique below ask "what
// was RSI's recent low/high" rather than only "what is RSI right now."
export function rsiSeries(closes, period = 14) {
  if (!closes || closes.length < period + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  let ag = g / period, al = l / period;
  const out = [al === 0 ? 100 : 100 - 100 / (1 + ag / al)];
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + Math.max(d, 0)) / period;
    al = (al * (period - 1) + Math.max(-d, 0)) / period;
    out.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
  }
  return out;
}

export function rsi(closes, period = 14) {
  const series = rsiSeries(closes, period);
  return series ? series[series.length - 1] : null;
}

// Min/max RSI over the trailing `lookback` bars — "did this asset actually
// bottom/top and turn," not just "is RSI currently below/above a line."
export function rsiRecentRange(closes, lookback = 10, period = 14) {
  const series = rsiSeries(closes, period);
  if (!series || !series.length) return { min: null, max: null };
  const window = series.slice(-lookback);
  return { min: Math.min(...window), max: Math.max(...window) };
}

export function macd(closes, fast = 12, slow = 26, signalP = 9) {
  if (!closes || closes.length < slow + signalP + 1) return null;
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const line = [];
  for (let i = 0; i < closes.length; i++) {
    if (ef[i] != null && es[i] != null) line.push(ef[i] - es[i]);
  }
  const sig = ema(line, signalP);
  if (!sig) return null;
  const n = line.length - 1;
  return {
    line: line[n],
    signal: sig[n],
    hist: line[n] - sig[n],
    prevHist: sig[n - 1] != null ? line[n - 1] - sig[n - 1] : null
  };
}

export function slopePct(values, n) {
  if (!values || values.length < 3) return 0;
  const v = values.slice(-n);
  const N = v.length;
  const xm = (N - 1) / 2;
  const ym = v.reduce((a, b) => a + b, 0) / N;
  let num = 0, den = 0;
  for (let i = 0; i < N; i++) { num += (i - xm) * (v[i] - ym); den += (i - xm) ** 2; }
  if (!den || !ym) return 0;
  return ((num / den) / ym) * 100;
}

// The low/high of the same window rangePos measures against. Published on each
// board row so the live price layer can recompute rangePos at the new price
// rather than leaving a position that silently belongs to an older price.
export function rangeBounds(values) {
  if (!values || !values.length) return null;
  const hi = Math.max(...values), lo = Math.min(...values);
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi === lo) return null;
  return { low: lo, high: hi };
}

export function rangePos(values, price) {
  if (!values || !values.length) return null;
  const hi = Math.max(...values), lo = Math.min(...values);
  if (hi === lo) return 0.5;
  // Clamped: price and values can now come from two different API calls for
  // crypto (live current_price vs. daily-history closes), so a live price
  // can legitimately sit just outside the historical window (e.g. mid-breakout).
  return clamp((price - lo) / (hi - lo), 0, 1);
}

// Bollinger bands with squeeze detection (bandwidth now vs 10 bars ago).
export function bollinger(closes, period = 20, numStd = 2) {
  if (!closes || closes.length < period + 10) return null;
  const calc = (arr) => {
    const m = sma(arr, period);
    let ss = 0;
    for (let i = arr.length - period; i < arr.length; i++) ss += (arr[i] - m) ** 2;
    const sd = Math.sqrt(ss / period);
    return { mid: m, upper: m + numStd * sd, lower: m - numStd * sd, bw: m ? (2 * numStd * sd) / m : 0 };
  };
  const now = calc(closes);
  const prev = calc(closes.slice(0, -10));
  const price = closes[closes.length - 1];
  const span = now.upper - now.lower;
  return {
    ...now,
    pctB: span ? (price - now.lower) / span : 0.5,
    bwPrev: prev.bw,
    expanding: now.bw > prev.bw * 1.15,
    squeezed: prev.bw > 0 && now.bw < prev.bw * 0.8
  };
}

// Stochastic %K/%D. Uses true highs/lows when given, close-only otherwise.
export function stochastic(closes, highs, lows, kP = 14, dP = 3) {
  if (!closes || closes.length < kP + dP + 1) return null;
  const H = highs && highs.length === closes.length ? highs : closes;
  const L = lows && lows.length === closes.length ? lows : closes;
  const kSeries = [];
  for (let i = kP - 1; i < closes.length; i++) {
    let hi = -Infinity, lo = Infinity;
    for (let j = i - kP + 1; j <= i; j++) { if (H[j] > hi) hi = H[j]; if (L[j] < lo) lo = L[j]; }
    kSeries.push(hi === lo ? 50 : ((closes[i] - lo) / (hi - lo)) * 100);
  }
  const dNow = sma(kSeries, dP);
  const dPrev = sma(kSeries.slice(0, -1), dP);
  const kNow = kSeries[kSeries.length - 1];
  const kPrev = kSeries[kSeries.length - 2];
  return { k: kNow, d: dNow, crossUp: kPrev <= dPrev && kNow > dNow, crossDown: kPrev >= dPrev && kNow < dNow };
}

// On-balance volume slope over the last n bars, as % of |OBV| scale.
export function obvSlope(closes, volumes, n = 15) {
  if (!closes || !volumes || closes.length !== volumes.length || closes.length < n + 2) return null;
  const obv = [0];
  for (let i = 1; i < closes.length; i++) {
    obv.push(obv[i - 1] + (closes[i] > closes[i - 1] ? volumes[i] : closes[i] < closes[i - 1] ? -volumes[i] : 0));
  }
  const seg = obv.slice(-n);
  const scale = Math.max(...seg.map(Math.abs), 1);
  const norm = seg.map(v => v / scale);
  const N = norm.length, xm = (N - 1) / 2, ym = norm.reduce((a, b) => a + b, 0) / N;
  let num = 0, den = 0;
  for (let i = 0; i < N; i++) { num += (i - xm) * (norm[i] - ym); den += (i - xm) ** 2; }
  return den ? (num / den) * 100 : 0;
}

// Swing structure over ~2 windows: HH/HL bullish, LH/LL bearish.
export function swingStructure(closes, look = 40) {
  if (!closes || closes.length < look) return 0;
  const seg = closes.slice(-look);
  const half = Math.floor(look / 2);
  const a = seg.slice(0, half), b = seg.slice(half);
  const hh = Math.max(...b) > Math.max(...a);
  const hl = Math.min(...b) > Math.min(...a);
  const lh = Math.max(...b) < Math.max(...a);
  const ll = Math.min(...b) < Math.min(...a);
  if (hh && hl) return 1;
  if (lh && ll) return -1;
  return 0;
}

// Divergence proxy: fresh price extreme without momentum support.
export function divergenceProxy(closes, rsiNow, look = 25) {
  if (!closes || closes.length < look + 5 || rsiNow == null) return 0;
  const recent = closes.slice(-5);
  const prior = closes.slice(-look - 5, -5);
  const price = closes[closes.length - 1];
  if (Math.max(...recent) >= Math.max(...prior) && rsiNow < 63 && price >= Math.max(...prior) * 0.995) return -1;
  if (Math.min(...recent) <= Math.min(...prior) && rsiNow > 37 && price <= Math.min(...prior) * 1.005) return 1;
  return 0;
}

// Volatility regime: recent realized vol vs the longer baseline.
export function volRegime(closes, shortN = 20, longN = 100) {
  if (!closes || closes.length < longN + 2) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1]) rets.push((closes[i] / closes[i - 1]) - 1);
  }
  const sd = (arr) => {
    const m = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
  };
  const recent = sd(rets.slice(-shortN));
  const base = sd(rets.slice(-longN));
  return base ? recent / base : null;
}

// ----------------------------- CONFLUENCE -----------------------------------
// Each technique votes dir: +1 bull, -1 bear, 0 neutral, null = no data.
// Weight expresses how much independent information the technique carries.

// Below this many matured (symbol, technique, horizon) outcomes, a
// technique's measured accuracy is too noisy to act on — it keeps the
// static baseline weight (multiplier 1) until enough history accumulates.
export const MIN_RELIABILITY_SAMPLES = 20;
// How many outcomes' worth of weight the technique's class-wide record carries
// against one asset's own record. Was 12, which let a 50-outcome asset record
// carry 81% of the weight. Measured 2026-09-27 on 119,447 live independent
// outcomes (docs/MODEL_OVERFITTING.md): predicting each asset-technique cell's
// second-half hit rate from its first half, the likelihood kept improving as
// the prior grew and was flat from 200 to infinity, in both directions of the
// split. At the sizes these records reach (a median of 5 outcomes a cell at
// 24h), an asset's own record carries no information the class record does not
// already have, the same answer the four earlier per-asset weight tests gave
// (PREDICTION_WEIGHTS_EVIDENCE.md). Even the composite's five-year records
// (median 91 to 166 outcomes an asset) wanted a prior of 200 to 400 in every
// year fold. 400 sits in the flat part; a 150-outcome record still gets 27%.
export const RELIABILITY_PRIOR_SAMPLES = 400;
const CALIBRATION_CONFIDENCE_MIN_SAMPLES = 40;
const DETAILED_CALIBRATION_CONFIDENCE_MIN_SAMPLES = 30;
const RANGE_CALIBRATION_MIN_SAMPLES = 30;
const RANGE_NOMINAL_COVERAGE = 0.68;
const RANGE_MAX_CALIBRATION_ERROR = 0.15;
const ALERT_CONFIDENCE_Z = 1.645; // One-sided 95% Wilson lower bound.
// Minimum demonstrated edge over the measured no-skill baseline before a call
// is marked actionable. Expressed as an edge, not an absolute hit rate, so it
// means the same thing in a class that guesses right 38% of the time as in one
// that guesses right 52% of the time.
const MIN_ACTIONABLE_EDGE = 0.18;
// A whole asset class's composite record needs at least this many matured
// outcomes before it is judged fit (or unfit) to publish. Well above
// MIN_RELIABILITY_SAMPLES: suppressing an entire class is a much heavier call
// than reweighting one technique on one asset.
const CLASS_SKILL_MIN_SAMPLES = 150;

// reliability: optional flat map built by scripts/reliability.mjs from D1,
// `${symbol}|${techniqueId}` -> { accuracy, total } (accuracy already
// blended across the 24h/168h horizons there). accuracy 1.0 (always right
// for this asset) -> 1.5x weight; accuracy 0.0 (always wrong) -> 0.5x;
// accuracy 0.5 (coin flip, no information) -> 1x, unchanged from today.
// A raw hit-rate above 50% at exactly MIN_RELIABILITY_SAMPLES can easily be
// noise, not a real edge — with 25+ techniques now competing for weight
// per asset, *something* will clear a naive ">50% given 20 samples" bar by
// chance alone (the multiple-testing problem). Normal approximation to the
// one-sample binomial proportion test against the null of a fair coin
// (p=0.5) — well-behaved at this sample-size range and symmetric around
// 0.5, unlike an exact binomial computation that needs combinatorics prone
// to precision issues in plain JS at larger n. alpha=0.01 (two-sided,
// z >= ~2.576), stricter than the conventional 0.05 given how many
// techniques are competing, but deliberately not a full Bonferroni
// correction (1 / active-technique-count) — that would shift, and
// destabilize, the bar every time a technique is added or removed, and
// would over-penalize thinner-history assets far more than the noise
// problem it's meant to solve justifies.
// Exported so scripts/correlation-research.mjs can reuse the exact same
// significance bar for its own two-sample tests (twoSampleZTest below) —
// one shared threshold, not two independently-chosen ones that could
// quietly drift apart.
export const RELIABILITY_SIGNIFICANCE_Z = 2.576;

// The no-skill accuracy a directional record should actually be judged
// against. NOT 0.5: outcomes are three-way (up / flat / down, the
// OUTCOME_DEADBAND_PCT zone in reliability.mjs) while a technique only ever
// votes +1 or -1, so a flat outcome marks an up-call and a down-call BOTH
// wrong. That pushes every technique's ceiling below 0.5 before any question
// of skill arises — measured live on this engine's own bars, a coin-flip
// directional call scores ~38-42% at 24h, not 50%.
//
// Testing against 0.5 therefore mislabels genuinely informative techniques as
// "worse than chance" and shrinks them toward a neutral weight, and — the
// other half of the same error — flatters a technique in a class whose true
// baseline sits above 0.5 (stocks at 168h: 52.1% of windows closed up, so
// 52% accuracy there is worth nothing).
//
// `dist` is one { n_up, n_flat, n_down } row from direction_baseline for this
// record's asset class and horizon. `votesUp`/`votesDown` are the record's own
// directional mix: a technique that only ever calls "up" has null accuracy
// P(up), one that splits evenly gets the blend. Falls back to 0.5 only when
// there is no measured distribution yet, which preserves the previous
// behavior for a cold database rather than inventing a number.
export const BASELINE_MIN_SAMPLES = 60;

export function noSkillBaseline(dist, votesUp, votesDown) {
  if (!dist) return 0.5;
  const total = (dist.n_up || 0) + (dist.n_flat || 0) + (dist.n_down || 0);
  if (!total || total < BASELINE_MIN_SAMPLES) return 0.5;
  const pUp = (dist.n_up || 0) / total;
  const pDown = (dist.n_down || 0) / total;
  const up = Number.isFinite(votesUp) ? votesUp : 0;
  const down = Number.isFinite(votesDown) ? votesDown : 0;
  const votes = up + down;
  // No recorded mix (a record written before votes_up/votes_down existed):
  // judge it against the best constant call available, which is the hardest
  // honest bar and never flatters an unknown mix.
  if (!votes) return clamp(Math.max(pUp, pDown), 0, 1);
  return clamp((up * pUp + down * pDown) / votes, 0, 1);
}

// Two-sided binomial proportion test against `p0` — the measured no-skill
// baseline rather than a fair coin. alpha=0.01 (z >= ~2.576), stricter than
// the conventional 0.05 given how many techniques compete for weight per
// asset; deliberately not a full Bonferroni correction, which would shift the
// bar every time a technique is added or removed.
export function isReliabilitySignificant(correct, total, p0 = 0.5) {
  if (!total) return false;
  const base = Number.isFinite(p0) ? clamp(p0, 0.001, 0.999) : 0.5;
  const se = Math.sqrt(base * (1 - base) / total);
  if (!se) return false;
  const z = (correct / total - base) / se;
  return Math.abs(z) >= RELIABILITY_SIGNIFICANCE_Z;
}

// Skill relative to the no-skill baseline, with a one-sided Wilson lower
// bound on the record's own accuracy so a thin, lucky-looking streak cannot
// present as a real edge. Positive `lowerEdge` is the honest bar for "this
// has demonstrated information," and is what the publication gates below use
// instead of a raw hit rate.
export function skillOverBaseline(correct, total, p0) {
  if (!Number.isFinite(correct) || !Number.isFinite(total) || total <= 0) return null;
  const base = Number.isFinite(p0) ? clamp(p0, 0, 1) : 0.5;
  const accuracy = clamp(correct / total, 0, 1);
  const lower = lowerConfidenceBound(correct, total);
  if (lower == null) return null;
  return {
    accuracy,
    baseline: base,
    edge: accuracy - base,
    lowerEdge: lower - base,
    samples: total,
    significant: isReliabilitySignificant(correct, total, base)
  };
}

// 'trending' when this asset's own swing-structure read is clearly
// higher-highs/higher-lows or lower-highs/lower-lows (m.structure 1 or
// -1), 'choppy' when it found neither (0), null when there wasn't enough
// history yet to compute structure at all. One shared label space for both
// sides of the regime split: the write path (rankBoards' votesLog, frozen
// at the moment a vote is cast) and the read path (reliabilityMultiplier
// below, evaluated fresh against the asset's CURRENT regime every call).
export function regimeOf(structure) {
  if (structure == null) return null;
  return structure !== 0 ? 'trending' : 'choppy';
}

// byRegime/regime: optional (Phase 6) — { trending: {...}, choppy: {...} },
// each shaped exactly like `reliability` itself (loadRegimeReliability,
// reliability.mjs), plus the asset's OWN current regime. Prefers the
// asset's regime-specific track record when one exists and clears the
// exact same MIN_RELIABILITY_SAMPLES + significance bar blended does —
// falls back to blended whenever regime-specific samples are too thin
// (a fresh regime split starts empty for every asset) or the current
// regime is unknown (m.structure hasn't got enough history yet). Never a
// stricter bar for regime than blended: this is a more specific answer to
// the same question, not a new one, so it shouldn't need to work harder to
// be trusted.
export function reliabilityMultiplier(reliability, symbol, techniqueId, byRegime, regime) {
  return reliabilityMultiplierForAssetClass(reliability, symbol, techniqueId, byRegime, regime);
}

// Picks the direction_baseline row matching this record and turns it into the
// null accuracy for the record's own directional mix. `baselines` is the map
// loadDirectionBaselines (reliability.mjs) builds, keyed "assetClass|horizon";
// a blended-across-horizons record has no single horizon, so it is judged
// against the union of the class's horizons. Returns 0.5 when nothing has been
// measured yet, which leaves cold-start behavior exactly as it was.
export function baselineFor(baselines, assetClass, horizonHours, record) {
  if (!baselines || !assetClass) return 0.5;
  const dist = horizonHours != null
    ? baselines[`${assetClass}|${horizonHours}`]
    : baselines[`${assetClass}|all`];
  return noSkillBaseline(dist, record && record.votes_up, record && record.votes_down);
}

export function techniquePriorRecord(techniquePriors, assetClass, techniqueId) {
  if (!techniquePriors || !techniqueId) return null;
  return (assetClass && techniquePriors.byAssetClass && techniquePriors.byAssetClass[assetClass] && techniquePriors.byAssetClass[assetClass][techniqueId])
    || (techniquePriors.overall && techniquePriors.overall[techniqueId])
    || null;
}

export function adjustedReliabilityAccuracy(correct, total, baselineAccuracy = 0.5, priorSamples = RELIABILITY_PRIOR_SAMPLES) {
  if (!Number.isFinite(correct) || !Number.isFinite(total) || total <= 0) return clamp(baselineAccuracy, 0, 1);
  const priorN = Number.isFinite(priorSamples) && priorSamples > 0 ? priorSamples : 0;
  const priorAcc = Number.isFinite(baselineAccuracy) ? clamp(baselineAccuracy, 0, 1) : 0.5;
  return clamp((correct + priorAcc * priorN) / (total + priorN), 0, 1);
}

// `baselines` (optional) is loadDirectionBaselines' map. When present, every
// significance test and weight below is judged against the measured no-skill
// line for this asset class instead of a fair coin — the single change that
// stops the loop from reading a whole technique library as "below average"
// purely because flat outcomes count against both directions.
// An unproven technique weights at its STATIC PRIOR (1.0), not 0.
//
// This returned 0 until 2026-09-12, on the reasoning that a warm-up heuristic
// should not influence a published direction until its own record demonstrates
// edge. The intent was right; the mechanism closed a loop. Measured live:
//
//   Almost no (symbol, technique) cell clears "n >= 20 AND accuracy > baseline
//   AND significant" — at n=20 against a 0.43 baseline, z=2.576 needs a hit
//   rate of 0.715, and the deepest cell in the entire table is n=98 (needs
//   0.559). So every weight was 0 -> bullW = bearW = 0 -> long === short === 0
//   -> compositeCall() returns null -> and because rankBoards logs the
//   composite vote and the range prediction inside `if (cc)`, BOTH stopped
//   being recorded. composite's last vote and range_log's last row share a
//   timestamp to the millisecond: 2026-09-06T15:10:09.932Z.
//
//   With composite votes no longer accumulating, detailedCalibration stopped
//   growing, assetClassSkill fell below CLASS_SKILL_MIN_SAMPLES and returned
//   null, so the class abstained — which is the state that produced the zero
//   weights in the first place. crypto reached 10 independent periods against
//   a bar of 150, stocks 4. It was an absorbing state, not a cold start: no
//   amount of waiting could exit it.
//
// Publication safety never rested on this function, which is why relaxing it
// costs nothing. A direction reaches a reader only through assetClassSkill ->
// abstainBoards -> gateBoardsBySignalConfidence, all of which still fail
// closed and none of which changed. This gate was belt-and-braces on top of an
// already-closed gate, and the pair deadlocked. No threshold was lowered:
// MIN_RELIABILITY_SAMPLES, CLASS_SKILL_MIN_SAMPLES, MIN_ACTIONABLE_EDGE and
// RANGE_CALIBRATION_MIN_SAMPLES are all unchanged.
//
// The replacement is graded rather than binary, and asymmetric on purpose:
//
//   no record yet                    -> 1.0, the technique's static prior
//   measured below baseline          -> scaled down toward 0.5 by
//                                       reliabilityWeight, no significance
//                                       test required
//   deep record, clearly anti-signal -> 0, silenced by ANTI_SIGNAL_EDGE
//   measured above baseline          -> up to 1.5, but ONLY if significant
//
// Promotion needs significance because ~27 techniques compete for weight on
// every asset and something will clear a naive ">baseline given 20 samples"
// bar by chance alone. Demotion does not, because the costs are not
// symmetric: promoting noise manufactures confidence, while failing to demote
// a technique that is genuinely drifting keeps a known-bad vote at full
// strength. The cheaper error is to demote early.
//
// `baselines` (optional) is loadDirectionBaselines' map. When present, every
// significance test and weight below is judged against the measured no-skill
// line for this asset class instead of a fair coin.
export function reliabilityMultiplierForAssetClass(reliability, symbol, techniqueId, byRegime, regime, assetClass, techniquePriors, baselines) {
  if (!reliability) return 1;
  const prior = techniquePriorRecord(techniquePriors, assetClass, techniqueId);
  const priorSamples = Math.min(RELIABILITY_PRIOR_SAMPLES, prior && Number.isFinite(prior.total) ? prior.total : 0);
  // Promotion above the prior requires significance; demotion below it never
  // does. Shared by both the regime-specific and blended branches so the two
  // cannot drift apart.
  const graded = (rec) => {
    const base = baselineFor(baselines, assetClass, null, rec);
    const accuracy = Number.isFinite(rec.accuracy) ? rec.accuracy : rec.correct / rec.total;
    // Shrink toward the technique's class-level record when there is one,
    // otherwise toward the measured baseline — never toward a 0.5 that this
    // asset class was never going to reach.
    const priorAcc = prior && Number.isFinite(prior.accuracy) ? prior.accuracy : base;
    const w = reliabilityWeight(adjustedReliabilityAccuracy(rec.correct, rec.total, priorAcc, priorSamples), rec.total, base);
    // Proven anti-informative: silenced outright, not merely halved. This is
    // the same judgement reliabilityWeight's ANTI_SIGNAL floor makes, applied
    // one level up so it can fire on EXTREMITY as well as depth. 0 correct in
    // 50 is overwhelming evidence (p ~ 2^-50) but never reaches the floor's
    // 150-sample bar, and a technique that has been reliably, measurably wrong
    // should not keep voting at half weight while it waits to get there.
    // Significance is required in BOTH directions here — the asymmetry above
    // is about promoting to >1, not about this.
    if (accuracy - base <= ANTI_SIGNAL_EDGE && isReliabilitySignificant(rec.correct, rec.total, base)) return 0;
    if (w <= 1) return w;
    return (accuracy > base && isReliabilitySignificant(rec.correct, rec.total, base)) ? w : 1;
  };
  if (regime && byRegime && byRegime[regime]) {
    const rrec = byRegime[regime][`${symbol}|${techniqueId}`];
    if (rrec && rrec.total >= MIN_RELIABILITY_SAMPLES) return graded(rrec);
  }
  const rec = reliability[`${symbol}|${techniqueId}`];
  if (!rec || rec.total < MIN_RELIABILITY_SAMPLES) return 1;
  return graded(rec);
}

// `p0` is the measured no-skill baseline for this record (noSkillBaseline
// above), not a fair coin. Weight 1.0 now means "exactly as good as guessing
// in this asset class at this horizon" wherever that line actually sits,
// instead of assuming it sits at 0.5. Skill is normalized by the headroom
// available on whichever side of the baseline the accuracy falls, so always-
// right still maps to +1 and always-wrong to -1 for any baseline.
// At p0 = 0.5 this reduces exactly to the previous formula.
// Below this accuracy-versus-baseline gap, with enough evidence behind it, a
// technique is not merely unhelpful — it is anti-informative, and gets silenced
// rather than halved. The old floor of 0.5 meant a technique could be
// reliably, measurably wrong and still cast a vote at half weight forever.
// Measured live: srbreak sits at 20.5% over 346 outcomes against a baseline
// near 36%, and was still voting.
//
// Silenced, NOT inverted. Inverting a wrong call does not produce a right one
// here, because a directional call can be wrong two ways — the move went the
// other way, or it never cleared the deadband at all — and only the first
// flips into a win. That trap is documented in the intraday backtest notes.
const ANTI_SIGNAL_EDGE = -0.08;
const ANTI_SIGNAL_MIN_SAMPLES = 150;

export function reliabilityWeight(accuracy, total, p0 = 0.5) {
  if (!Number.isFinite(accuracy) || !Number.isFinite(total) || total < MIN_RELIABILITY_SAMPLES) return 0;
  const base = Number.isFinite(p0) ? clamp(p0, 0.001, 0.999) : 0.5;
  // Deep record, clearly below its own no-skill line: stop listening to it.
  // Self-healing — the weight returns the moment the measured record does.
  if (total >= ANTI_SIGNAL_MIN_SAMPLES && (accuracy - base) <= ANTI_SIGNAL_EDGE) return 0;
  const spread = accuracy >= base ? (1 - base) : base;
  const normalized = clamp((accuracy - base) / spread, -1, 1);
  // Preserve the established, significance-gated behavior while a record is
  // still small. Once an asset/technique has a genuinely deep record, reduce
  // the influence of an extreme raw hit rate so long-lived learning does not
  // overfit one historical regime.
  // Cap historical reweighting at +/-50%. The former deep-record branch used
  // min(1, sqrt(total/100)), which is exactly 1 for every total >=100 and
  // therefore doubled the influence abruptly at n=100—the opposite of its
  // anti-overfitting comment. Significance decides whether a vote may enter;
  // this bounded multiplier only sizes it once admitted.
  return clamp(1 + normalized * 0.5, 0.5, 1.5);
}

export function comboReinforcementMultiplier(comboReliability, symbol, techniqueId, dir, activeTechniques, assetClass, techniquePriors) {
  if (!comboReliability || !symbol || !techniqueId || !dir || !Array.isArray(activeTechniques) || activeTechniques.length < 2) return 1;
  let best = 1;
  for (const other of activeTechniques) {
    if (!other || other.id === techniqueId || other.dir !== dir) continue;
    const [a, b] = [techniqueId, other.id].sort();
    const rec = comboReliability[`${symbol}|${a}|${b}`];
    if (!rec || rec.total < MIN_RELIABILITY_SAMPLES || !isReliabilitySignificant(rec.correct, rec.total)) continue;
    const priorA = techniquePriorRecord(techniquePriors, assetClass, techniqueId);
    const priorB = techniquePriorRecord(techniquePriors, assetClass, other.id);
    const priorAccs = [priorA && priorA.accuracy, priorB && priorB.accuracy].filter(Number.isFinite);
    const priorTotals = [priorA && priorA.total, priorB && priorB.total].filter(Number.isFinite);
    const priorAccuracy = priorAccs.length ? priorAccs.reduce((a_, b_) => a_ + b_, 0) / priorAccs.length : 0.5;
    const priorSamples = Math.min(RELIABILITY_PRIOR_SAMPLES, priorTotals.length ? Math.min(...priorTotals) : 0);
    const adjusted = adjustedReliabilityAccuracy(rec.correct, rec.total, priorAccuracy, priorSamples);
    const boost = clamp(1 + Math.max(0, adjusted - 0.5) * 0.3, 1, 1.15);
    if (boost > best) best = boost;
  }
  return best;
}

// Decile bucket (0-9) of a 0-100 composite score, for the calibration
// curve (see evaluateMatured/loadCalibration in reliability.mjs) — bucket
// 0 covers [0,10), bucket 9 covers [90,100]. Clamped, not just floored:
// score is already clamped to [0,100] by confluence()'s own return, but
// exactly 100 would otherwise floor-divide to bucket 10, off the end.
export function scoreBucket(score) {
  return Math.min(9, Math.max(0, Math.floor(score / 10)));
}

// ---------------------- CROSS-SECTIONAL EXPECTED-RETURN LANE ----------------
//
// Everything above this line scores one asset against absolute thresholds:
// "RSI >= 70 is bearish", "chg7d >= 45% is bearish". That is the model this
// project started with and it is the model whose live ledger, over 9,524
// independent outcomes from 2026-08-28 onward, ran *below* its own no-skill
// baseline in both asset classes, with its short calls carrying a HIGHER
// mean forward return than its long calls (crypto 7d: -1 calls +4.68%,
// +1 calls +4.47%; stocks 24h: -1 calls +0.64%, +1 calls -0.38%).
//
// This lane does the thing the published literature actually finds an edge
// in, and which was re-measured on this project's own archive before being
// written (see docs/CROSS_SECTIONAL_EVIDENCE.md for the queries and results):
//
//   1. Rank every asset in the class against its PEERS, not against a
//      constant. "RSI 72" means opposite things in a bull and a bear tape;
//      "RSI in this week's top decile of its peer group" does not.
//   2. Never hard-code which direction a feature implies. Estimate the sign
//      and the size from a rolling window of that feature's own realized
//      forward returns, and let it flip when the market flips.
//   3. Predict an expected forward RETURN, not a direction. Measured on
//      216,693 crypto rows since 2018, the top cross-sectional momentum
//      quintile returned +2.11%/week against a +1.26% universe mean while
//      its *hit rate* was 46%, statistically indistinguishable from every
//      other quintile. Direction accuracy cannot see this edge. That is not
//      a flaw in the estimate; it is the wrong measurement instrument.
//
// Rank transform, univariate-then-combine estimation, and equal weighting of
// the surviving forecasts follow Fieberg, Liedtke, Poddig, Walker & Zaremba,
// "A Trend Factor for the Cross-Section of Cryptocurrency Returns" (JFQA
// 2025), which reports the design surviving 30-60bp round-trip costs and
// holding up in the 100 largest coins. Their headline magnitudes are not
// reproduced here and are not claimed: their sample is 2015-2022 including
// micro-caps and a short leg. What replicated on our archive is the shape —
// top-quintile over universe, positive in 8 of 9 calendar years.
//
// This lane publishes nothing on its own. It is logged and scored by the
// same fail-closed evidence gate as everything else (see xsBoardIsPublishable).

// Percentile rank of each value within its own cross-section, mapped to
// [-0.5, +0.5]. Nulls stay null and do not consume a rank slot, so an asset
// missing one feature is not silently treated as its worst-ranked peer.
//
// Ranking (rather than z-scoring) is deliberate: crypto feature distributions
// have unbounded tails, and one 400%-in-a-week coin would otherwise dominate
// the entire cross-section's scale. Ties share the midpoint of the span they
// occupy, so a class where a feature is constant contributes exactly 0 rather
// than an arbitrary ordering of noise.
export function crossSectionalRanks(values) {
  const idx = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) idx.push(i);
  }
  const out = new Array(values.length).fill(null);
  if (idx.length < 2) return out;
  idx.sort((a, b) => values[a] - values[b]);
  const n = idx.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && values[idx[j + 1]] === values[idx[i]]) j++;
    // Midpoint of the tied block, so ties are genuinely tied.
    const mid = (i + j) / 2;
    const r = n === 1 ? 0 : mid / (n - 1) - 0.5;
    for (let k = i; k <= j; k++) out[idx[k]] = r;
    i = j + 1;
  }
  return out;
}

// The features this lane ranks on. Every one is read off the metrics object
// that evaluateTechniques already receives — this lane adds no upstream call,
// no new supplier, and no new API budget. It is arithmetic over data the
// hourly build has already paid for.
//
// Signs are deliberately absent. A feature is a measurement here, never a
// direction; xsFitCoefficients decides what it means and can change its mind.
export const XS_FEATURES = [
  { id: 'mom_24h',     get: (m) => m.chg24h },
  { id: 'mom_7d',      get: (m) => m.chg7d },
  { id: 'mom_30d',     get: (m) => m.chg30d },
  // Momentum divided by the asset's own realized vol. Ranks a steady 20%
  // grind above a 20% spike, which is the risk-adjusted-momentum form the
  // crypto trend literature consistently prefers to raw returns.
  { id: 'mom_7d_rvol', get: (m) => (m.chg7d != null && m.volPct > 0 ? m.chg7d / m.volPct : null) },
  { id: 'rsi',         get: (m) => m.rsi },
  { id: 'range_pos',   get: (m) => m.rangePos },
  { id: 'stretch',     get: (m) => m.stretch },
  { id: 'slope',       get: (m) => m.slope },
  { id: 'vol_ratio',   get: (m) => m.volRatio },
  { id: 'rvol',        get: (m) => m.volPct },
  { id: 'macd_hist',   get: (m) => (m.macdHist != null && m.price > 0 ? (m.macdHist / m.price) * 100 : null) },
  { id: 'bb_pct_b',    get: (m) => (m.bb ? m.bb.pctB : null) },
  { id: 'stoch_k',     get: (m) => (m.stoch ? m.stoch.k : null) },
  { id: 'obv_slope',   get: (m) => m.obv },
  { id: 'dist_sma50',  get: (m) => (m.sma50 > 0 && m.price > 0 ? (m.price / m.sma50 - 1) * 100 : null) },
  { id: 'dist_sma200', get: (m) => (m.sma200 > 0 && m.price > 0 ? (m.price / m.sma200 - 1) * 100 : null) },
  // NOT COMPUTABLE BY THE ARCHIVE FIT, and deliberately left here rather than
  // quietly deleted. scripts/cross-sectional.mjs fits from asset_daily_bars
  // alone, whose archiveMetrics() yields no fundingPercentile, oiPercentile,
  // mcap or volume-vs-mcap ratio — so these four (plus vol_ratio and turnover
  // below) produce zero weekly betas, fall out of `tested` in fitCoefficients,
  // and never enter the Bonferroni count. They cost nothing, but for a long
  // time they made this list LOOK like positioning and size had been tested
  // cross-sectionally when neither had ever been evaluated even once.
  // fitCoefficients now reports them as `untested` on every refit so the gap
  // stays visible in the daily log.
  //
  // Open interest and funding are now genuinely evaluated — against real
  // multi-year history from Binance's public data portal — in the separate
  // derivatives lane (migration 0033, scripts/derivatives-research.mjs), which
  // carries its own family-wise correction. A feature there that clears its
  // own gate is what justifies wiring it in here and paying the family-size
  // cost; nothing is promoted on the strength of being plausible.
  { id: 'funding_pct', get: (m) => m.fundingPercentile },
  { id: 'oi_pct',      get: (m) => m.oiPercentile },
  // Size and turnover. The crypto factor-zoo literature keeps finding that
  // liquidity proxies dominate whatever else is in the model, so they are
  // measured here rather than assumed away.
  { id: 'log_mcap',    get: (m) => (m.mcap > 0 ? Math.log(m.mcap) : null) },
  { id: 'turnover',    get: (m) => (m.mcap > 0 && m.volume > 0 ? m.volume / m.mcap : null) },

  // ---------------------------------------------------------------------
  // NON-PRICE FAMILIES (migrations 0033, 0035, 0036)
  //
  // These read fields that scripts/cross-sectional.mjs now supplies to
  // archiveMetrics() from derivatives_daily, asset_supply_snapshot_daily and
  // asset_liquidity_daily. Unlike the five dead features above, they are
  // genuinely computable by the fit, so they DO enter the Bonferroni count —
  // and that is the deliberate cost of searching them: adding ~15 features
  // raises the family-wise bar for every feature including the price ones.
  // Paying that is the honest price of looking; the alternative is a wider
  // search pretending to be a narrower one.
  //
  // Nothing here is trusted for being economically sensible. Each is judged by
  // the same Fama-MacBeth t-stat and sign-consistency bar as momentum.
  // ---------------------------------------------------------------------

  // Derivatives. oi_px_divergence is leverage building faster than price has
  // moved — the strongest single feature in docs/DERIVATIVES_EVIDENCE.md, and
  // the formal version of "open interest kept rising while price had not".
  { id: 'oi_chg_1d',        get: (m) => m.oiChg1d },
  { id: 'oi_chg_3d',        get: (m) => m.oiChg3d },
  { id: 'oi_px_divergence', get: (m) => m.oiPxDivergence },
  { id: 'oi_level_pct_roll', get: (m) => m.oiLevelPctRoll },
  { id: 'toptrader_ls',     get: (m) => m.topTraderLs },
  { id: 'all_account_ls',   get: (m) => m.allAccountLs },

  // Supply. The sign and the total/circulating gap together separate three
  // different events a one-directional "dilution" number conflates: unlocks
  // (float up), burns (total down), and lockups (float down, total flat).
  { id: 'supply_change_30d', get: (m) => m.supplyChange30d },
  { id: 'burn_rate_30d',     get: (m) => m.burnRate30d },
  { id: 'lockup_rate_30d',   get: (m) => m.lockupRate30d },
  { id: 'float_ratio',       get: (m) => m.floatRatio },
  { id: 'supply_overhang',   get: (m) => m.supplyOverhang },

  // Order-book liquidity. book_imbalance is resting limit interest, which no
  // price, volume or open-interest series in this engine expresses.
  { id: 'book_imbalance_1pct', get: (m) => m.bookImbalance1pct },
  { id: 'log_depth_1pct',      get: (m) => m.logDepth1pct },
  { id: 'depth_change_7d',     get: (m) => m.depthChange7d },
  { id: 'depth_to_oi',         get: (m) => m.depthToOi }
];

// A cross-section needs enough members for a percentile to carry information.
// Below this the whole lane abstains rather than ranking noise.
export const XS_MIN_UNIVERSE = 25;
// An asset must have at least this fraction of the SELECTED features present
// to receive a forecast; otherwise its score would be an average over a
// different, easier feature set than its peers'.
export const XS_MIN_FEATURE_COVERAGE = 0.6;
// Horizons the lane casts and logs each build. Kept identical to the fitter's
// XS_HORIZONS_DAYS: a forecast logged at a horizon nothing was fitted for
// would sit in the ledger forever, never scored and never explained.
export const XS_LOG_HORIZONS_DAYS = [7, 1];

// The horizon whose decile is PUBLISHED on a board row. Both are still logged.
// One, not both: two excess-return reads on the same row that can disagree is a
// worse answer than one, and the 1-day lane is where the evidence is — 1,091
// fitted sections against 155 at 7 days, and the only feature this project has
// ever selected (oi_px_divergence, t=3.79) was selected there.
export const XS_PUBLISHED_HORIZON_DAYS = 1;

// Independent matured observations a decile needs before it may be shown.
// Counted in SECTIONS, not rows: ~10 names drawn from one cross-section on one
// day are not 10 independent trials (see foldDecileEvidence).
export const XS_PUBLICATION_MIN_SAMPLES = 200;
// One-sided t on mean excess return. Not a Sharpe, not a hit rate: the claim
// being gated is "this decile beat holding the class", so that is the statistic.
export const XS_PUBLICATION_MIN_T = 2.0;

// Fail-closed, same contract as the direction model's gate: a decile is
// publishable only with its own matured, version-matched evidence. Everything
// else is WITHHELD, and withheld is a normal, expected state.
export function xsDecileIsPublishable(evidence, assetClass, horizonDays, decile) {
  if (!evidence) return false;
  const row = evidence[`${assetClass}|${horizonDays}|${decile}`];
  if (!row) return false;
  if (!(row.n >= XS_PUBLICATION_MIN_SAMPLES)) return false;
  if (!Number.isFinite(row.tStat)) return false;
  // Only a decile that beat the universe may be published as a buy, and only
  // one that lost to it may be published as an avoid. A significant t-stat in
  // the wrong direction for its position is a warning that the lane is
  // inverted, not a licence to publish it.
  if (decile >= 5) return row.tStat >= XS_PUBLICATION_MIN_T;
  return row.tStat <= -XS_PUBLICATION_MIN_T;
}

// Turns one asset's cross-sectional standing into what a board row may show.
//
// FAIL-CLOSED, and the shape is the direction model's: a withheld read still
// says WHY, because "no opinion" and "an opinion we have not earned the right to
// state" are different things to a reader and collapsing them is how a page
// stops being trustworthy.
//
// `expectedPct` is deliberately absent unless the decile is publishable. The
// number is a fitted linear combination of ranks; quoting it while the decile it
// belongs to has not cleared its own evidence would be presenting the model's
// arithmetic as a measurement.
export function xsPublishedRead(decileEvidence, assetClass, horizonDays, decile, percentile, expectedReturnPct) {
  const row = decileEvidence && decileEvidence[`${assetClass}|${horizonDays}|${decile}`];
  const publishable = xsDecileIsPublishable(decileEvidence, assetClass, horizonDays, decile);
  const base = { decile, percentile: Math.round(percentile), horizonDays };
  if (!publishable) {
    return {
      ...base,
      published: false,
      reason: row ? 'decile-has-no-demonstrated-edge' : 'no-matured-evidence',
      // What the gate actually saw, so a withheld read is auditable rather than
      // just a refusal.
      measured: row ? { sections: row.n, meanExcessPct: row.meanExcessPct, tStat: row.tStat } : null
    };
  }
  return {
    ...base,
    published: true,
    // Sign of the claim, not the raw rank: a top decile is "expected to beat its
    // class", a bottom decile "expected to lag it".
    lean: decile >= 5 ? 1 : -1,
    expectedPct: expectedReturnPct,
    measured: { sections: row.n, meanExcessPct: row.meanExcessPct, tStat: row.tStat }
  };
}

// Builds the ranked panel for one asset class in one build.
// Returns [{ symbol, ranks: { featureId: rank } }], ranks in [-0.5, 0.5].
export function buildXsPanel(metrics) {
  if (!Array.isArray(metrics) || metrics.length < XS_MIN_UNIVERSE) return null;
  const ranksByFeature = {};
  for (const f of XS_FEATURES) {
    ranksByFeature[f.id] = crossSectionalRanks(metrics.map((m) => {
      const v = f.get(m);
      return Number.isFinite(v) ? v : null;
    }));
  }
  return metrics.map((m, i) => {
    const ranks = {};
    for (const f of XS_FEATURES) {
      const r = ranksByFeature[f.id][i];
      if (r != null) ranks[f.id] = r;
    }
    return { symbol: m.symbol, ranks };
  });
}

// Combines one asset's ranked features into an expected forward return, using
// coefficients fitted by scripts/cross-sectional.mjs.
//
// `coefficients` is { featureId: { alpha, beta, selected } } for this asset
// class and horizon. Only `selected` features contribute, and the surviving
// univariate forecasts are averaged with EQUAL weight rather than combined by
// their fitted magnitudes. That is not laziness: forecast-combination results
// (Rapach-Strauss-Zhou; Diebold-Shin; and the CTREND paper's own design) find
// the equal-weighted average of selected univariate forecasts beats the
// magnitude-weighted multivariate fit out of sample, because averaging shrinks
// every slope by 1/J and refuses to bet on the estimation error in any one of
// them. Selection carries the information; weighting mostly carries the noise.
//
// Returns null — never 0, never a guess — when the asset cannot be forecast.
export function xsForecast(ranks, coefficients) {
  if (!ranks || !coefficients) return null;
  const selected = Object.keys(coefficients).filter((k) => coefficients[k] && coefficients[k].selected);
  if (!selected.length) return null;
  let sum = 0, used = 0;
  for (const id of selected) {
    const r = ranks[id];
    if (!Number.isFinite(r)) continue;
    const c = coefficients[id];
    if (!Number.isFinite(c.alpha) || !Number.isFinite(c.beta)) continue;
    sum += c.alpha + c.beta * r;
    used++;
  }
  if (!used || used / selected.length < XS_MIN_FEATURE_COVERAGE) return null;
  return { expectedReturnPct: sum / used, featuresUsed: used, featuresSelected: selected.length };
}

// Turns the class's forecasts into within-class percentiles, which is what a
// board actually needs: "this is in the top 5% of everything we can see right
// now" travels across regimes in a way that "+2.4% expected" does not.
export function xsPercentiles(forecasts) {
  const ranks = crossSectionalRanks(forecasts.map((f) => (f ? f.expectedReturnPct : null)));
  return ranks.map((r) => (r == null ? null : Math.round((r + 0.5) * 100)));
}

// Classifies each technique as leading (anticipates a move before it's
// confirmed) or lagging/confirming (describes a move already underway),
// plus a typical resolution horizon in days — the fallback estimate below
// uses this when there isn't yet enough of this asset's own history to
// answer the question directly. This is a judgment call, documented here
// and in the dashboard's methodology section, not a physical law: moving
// averages and swing structure are textbook lagging/descriptive reads;
// divergence, squeeze detection, reversal patterns, OBV, and crowding
// (funding/positioning) are textbook leading reads; valuation is "leading"
// only on a much longer mean-reversion clock.
export const TECHNIQUE_META = {
  momentum:    { leading: false, horizonDays: 5 },
  rsi:         { leading: true,  horizonDays: 3 },
  macd:        { leading: false, horizonDays: 5 },
  ma:          { leading: false, horizonDays: 10 },
  bollinger:   { leading: true,  horizonDays: 2 },
  stoch:       { leading: true,  horizonDays: 2 },
  range:       { leading: false, horizonDays: 5 },
  volume:      { leading: false, horizonDays: 2 },
  obv:         { leading: true,  horizonDays: 5 },
  structure:   { leading: false, horizonDays: 7 },
  divergence:  { leading: true,  horizonDays: 3 },
  volatility:  { leading: true,  horizonDays: 4 },
  reversal:    { leading: true,  horizonDays: 2 },
  valuation:   { leading: true,  horizonDays: 30 },
  positioning: { leading: true,  horizonDays: 3 },
  attention:   { leading: true,  horizonDays: 2 },
  dwell:       { leading: true,  horizonDays: 5 },
  seasonal:    { leading: true,  horizonDays: 7 },
  fibonacci:   { leading: true,  horizonDays: 3 },
  timeofday:   { leading: true,  horizonDays: 0.2 },
  openinterest:{ leading: false, horizonDays: 3 },
  oidivergence:{ leading: true,  horizonDays: 2 },
  moveext:     { leading: true,  horizonDays: 2 },
  sentiment:   { leading: true,  horizonDays: 4 },
  leadlag:     { leading: true,  horizonDays: 3 },
  swingtime:   { leading: true,  horizonDays: 0.3 },
  eventshock:  { leading: true,  horizonDays: 3 },
  tvltrend:    { leading: true,  horizonDays: 5 },
  impliedvol:  { leading: true,  horizonDays: 3 },
  earningsrisk:{ leading: true,  horizonDays: 3 },
  srbreak:     { leading: false, horizonDays: 1 },
  accum:       { leading: true,  horizonDays: 5 },
  mktoutlier:  { leading: true,  horizonDays: 4 },
  // paused: measured on a series that turned out to be wrong, so it does not
  // vote and is not named as an asset's best indicator until it passes a
  // retest (2026-12-23, see build-signals.mjs).
  yieldcurve:  { leading: true,  horizonDays: 5, paused: true }
};

export function horizonLabel(days) {
  if (days < 0.5) return `~${Math.max(1, Math.round(days * 24))} hours`;
  if (days < 1) return 'within 24h';
  if (days <= 1.5) return '~1 day';
  if (days <= 3.5) return '1-3 days';
  if (days <= 6) return '3-6 days';
  if (days <= 10) return '~1 week';
  if (days <= 20) return '1-3 weeks';
  return '3+ weeks';
}

// Estimates the window this specific call is expected to resolve in.
// Prefers a data-driven answer — this asset's own measured accuracy at the
// 24h vs 168h horizon, restricted to the techniques currently voting this
// direction — over the static methodology table, once there's enough of
// that asset's own history to trust (same MIN_RELIABILITY_SAMPLES gate as
// the weighting itself). Returns null only when nothing applicable voted.
export function horizonEstimate(applicable, dir, symbol, reliabilityByHorizon, assetClass, baselines) {
  // A zero-weight vote is a research candidate, not production evidence. It
  // still gets logged and scored, but must not manufacture a timeframe.
  const active = applicable.filter(t => t.dir === dir && t.w > 0);
  if (!active.length) return null;

  if (reliabilityByHorizon) {
    // Gating each technique on its OWN sample count (as this did before) stops
    // a thin record from joining, but it does not fix the correlation itself:
    // summing several techniques' counts still presents N correlated vote
    // streams as N independent ones, because they are marked right or wrong
    // together off the same underlying price move. So accuracy is averaged
    // across contributors rather than pooled, and the effective sample size is
    // the deepest single contributor, not the sum — the conservative reading
    // of "how much independent evidence is really here."
    const collect = (h) => {
      const accs = [];
      let effectiveN = 0;
      for (const t of active) {
        // Timing is conditional on side. A technique that historically worked
        // for this asset's longs has not thereby established a clock for its
        // shorts (or vice versa). The loader derives these exact cells from the
        // append-only independent-outcome ledger.
        const rec = reliabilityByHorizon[h]
          && reliabilityByHorizon[h][`${assetClass}|${symbol}|${t.id}|${dir}`];
        if (!rec || rec.total < MIN_RELIABILITY_SAMPLES) continue;
        const baseline = baselineFor(baselines, assetClass, h, rec);
        const skill = skillOverBaseline(rec.correct, rec.total, baseline);
        if (!skill || !skill.significant || skill.lowerEdge <= 0) continue;
        accs.push(skill.accuracy);
        if (rec.total > effectiveN) effectiveN = rec.total;
      }
      if (!accs.length) return null;
      return { accuracy: accs.reduce((a, b) => a + b, 0) / accs.length, n: effectiveN };
    };
    const h24 = collect(24);
    const h168 = collect(168);

    // Only claim a historical basis when one horizon is measurably better than
    // the other. Picking whichever is nominally higher — as this used to —
    // turns a 50.1%-vs-50.0% coin flip into a confident-looking "resolves in
    // ~1 day," which then feeds currentSignalConfidence's historicalBasis gate.
    if (h24 && h168) {
      const se = Math.sqrt(
        (h24.accuracy * (1 - h24.accuracy)) / Math.max(h24.n, 1) +
        (h168.accuracy * (1 - h168.accuracy)) / Math.max(h168.n, 1)
      );
      const z = se > 0 ? (h24.accuracy - h168.accuracy) / se : 0;
      if (Math.abs(z) >= RELIABILITY_SIGNIFICANCE_Z) {
        return z > 0
          ? { label: horizonLabel(1), days: 1, basis: 'historical' }
          : { label: horizonLabel(7), days: 7, basis: 'historical' };
      }
      // Both horizons work but neither is demonstrably better. Say exactly
      // that instead of picking a precise-looking clock from a static table.
      return { label: '1-7 days (not yet distinguishable)', days: null, minDays: 1, maxDays: 7, basis: 'historical-ambiguous' };
    } else if (h24 || h168) {
      // Only one horizon has a usable record at all, so there is nothing to
      // compare it against — that is a real, if one-sided, historical answer.
      return h24
        ? { label: horizonLabel(1), days: 1, basis: 'historical' }
        : { label: horizonLabel(7), days: 7, basis: 'historical' };
    }
  }

  // The technique metadata remains useful documentation, but it is not
  // empirical evidence for this asset. Withhold a trade clock until the
  // asset's own independent 24h/168h outcomes establish one.
  return null;
}

// Realized daily volatility (stdev of daily pct returns, over the trailing
// `lookback` days), expressed as a percentage. Purely a statistical
// property of the asset's own price history already being fetched — no
// new data source, and not subject to the cross-technique correlation
// problem since it never touches technique votes at all.
export function realizedVolPct(closes, lookback = 30) {
  if (!closes || closes.length < 10) return null;
  const window = closes.slice(-(lookback + 1));
  const rets = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1]) rets.push((window[i] / window[i - 1] - 1) * 100);
  }
  if (rets.length < 5) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// How many trailing days of an asset's own history give the best-calibrated
// volatility estimate — not "which lookback gives the widest or narrowest
// band" but "which lookback's implied stdev is actually the right size,"
// checked the standard way volatility models get backtested: for a
// correctly-calibrated stdev estimate, the realized move divided by that
// stdev, squared, should average to 1.0 across many observations (a
// squared standardized residual, mean 1 by construction whenever the
// stdev estimate is right; above 1 means the estimate was too small —
// realized moves are bigger than implied — below 1 means too large). This
// uses every test point's full magnitude rather than collapsing it to a
// yes/no "was it inside the band" flag, which matters in practice — an
// early version of this scored plain in/out-of-band coverage against the
// usual ~68% one-stdev target instead, and empirically it was dominated by
// sampling noise at the sample sizes an asset's real history actually
// gives (crypto's 365-day cap leaves only a few hundred test points at
// best): candidates that should have clearly differed in a synthetic
// regime-shift test instead came back within noise of each other. Mean
// squared standardized residual discriminates far more cleanly at the
// same sample sizes, confirmed on the same synthetic tests.
//
// A too-short lookback is noisy and whipsaws; a too-long one smooths over
// a real regime change; this picks whichever candidate actually calibrates
// best against this specific asset's own realized history, walked with no
// lookahead (every test point's vol estimate uses only data available up
// to that point).
//
// This is a within-run backtest over price history already being fetched,
// deliberately distinct from (and much faster-feedback than) the live
// evaluateMatured() reliability loop: it doesn't need to wait weeks for
// matured outcomes to accumulate, it recomputes fresh every build from
// whatever history currently exists, and it naturally adapts as more
// history accrues or the asset's own volatility regime shifts. Falls back
// to null — the fixed default lookback stays in effect — for an asset too
// young to have enough history to test at all, same "abstain rather than
// guess" pattern as everywhere else in this engine.
const VOL_LOOKBACK_CANDIDATES = [10, 20, 30, 60, 90];
const VOL_LOOKBACK_HORIZON_DAYS = 7; // calibrate against the standard weekly risk horizon
const MIN_BACKTEST_SAMPLES = 40;

export function bestVolLookback(
  closes,
  candidates = VOL_LOOKBACK_CANDIDATES,
  horizonDays = VOL_LOOKBACK_HORIZON_DAYS
) {
  if (!closes) return null;
  const maxLookback = Math.max(...candidates);
  const firstTestIdx = maxLookback + 1;
  const lastTestIdx = closes.length - horizonDays - 1;
  if (lastTestIdx - firstTestIdx < MIN_BACKTEST_SAMPLES) return null;

  let best = null;
  for (const lookback of candidates) {
    let sumSq = 0, total = 0;
    for (let i = firstTestIdx; i <= lastTestIdx; i++) {
      const vol = realizedVolPct(closes.slice(0, i + 1), lookback);
      if (vol == null || !(vol > 0)) continue;
      const impliedMove = vol * Math.sqrt(horizonDays);
      const actualMovePct = ((closes[i + horizonDays] / closes[i]) - 1) * 100;
      total++;
      sumSq += (actualMovePct / impliedMove) ** 2;
    }
    if (total < MIN_BACKTEST_SAMPLES) continue;
    const meanSqResidual = sumSq / total;
    const distance = Math.abs(meanSqResidual - 1);
    if (!best || distance < best.distance) best = { lookback, meanSqResidual, samples: total, distance };
  }
  if (!best) return null;
  return { lookback: best.lookback, meanSqResidual: best.meanSqResidual, samples: best.samples };
}

// ---- the volatility band's width (2026-09-27, docs/MODEL_OVERFITTING.md)
// predictedRange sizes a band from volatility until the asset has 20 matured
// moves of its own at that horizon. Such a band is never published (a reader
// only sees 'historical' ranges), but every one is logged and scored, and those
// scores are the asset's range record that the publication gate later reads.
// bestVolLookback picks each asset's window by how well it fitted that asset's
// whole history, and measured walk-forward that choice is an overfit: one fixed
// 90-day window for every asset beat it (crypto QLIKE t = -3.0, stocks -1.6).
// The band therefore uses a fixed 90-day window scaled by ONE factor per asset
// class, learned from the class's own past 7-day moves.
// volPct itself (and the techniques and features that read it) is unchanged.
//
// ---- ...set by coverage, not by variance (2026-09-28, docs/CLASSIC_MODELS.md)
// The band is declared a 68% interval (RANGE_NOMINAL_COVERAGE), but a +-1 sd
// band only contains 68% of moves when moves are normal. They are fat-tailed:
// rebuilt on 457,943 of the engine's own composite calls, the published +-1 sd
// band contained 83% of crypto and 76% of stock 1-day moves (82% and 75% at a
// week), even on the 97% of assets without a glitch in their history. So each
// width is now the one that actually contains 68%: the empirical 68th
// percentile of standardized moves, pooled per class (the historical-
// simulation interval that Monte Carlo would converge to). Measured by the
// interval score, which only the true quantiles minimize, that beat +-1 sd in
// every class and horizon, with bands 19-36% narrower at one day.
export const BAND_VOL_LOOKBACK_DAYS = 90;
export const BAND_CALIBRATION_HORIZON_DAYS = 7;
export const BAND_CALIBRATION_WINDOW_DAYS = 730;
export const BAND_CALIBRATION_MIN_SAMPLES = 500;
const BAND_Z2_CAP = 50;   // one squared standardized move may not outweigh 50 ordinary ones
const HISTORICAL_BAND_HORIZONS = [1, 7];   // the 24h and 168h move-stat buckets

// Linear-interpolated quantile of an ascending array (numpy's default).
export function quantileSorted(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// One asset's contribution to its class's band widths, from its own closes,
// using only moves whose end is already in `closes` (nothing looks ahead):
//   absZ    |7-day move| / (90-day volatility known when it began x sqrt 7),
//           one a week over two years: the volatility band's shape
//   typical {1: [...], 7: [...]}: each 1-day and 7-day move over the same
//           two years divided by the asset's mean |move| at that horizon:
//           the shape the historical band's mean |move| is scaled by
// sumZ2/n are kept as the variance diagnostic the 2026-09-27 factor used.
export function bandCalibrationSample(closes, {
  lookback = BAND_VOL_LOOKBACK_DAYS, horizon = BAND_CALIBRATION_HORIZON_DAYS, windowDays = BAND_CALIBRATION_WINDOW_DAYS
} = {}) {
  if (!Array.isArray(closes) || closes.length < lookback + horizon + 2) return null;
  let sumZ2 = 0, n = 0;
  const absZ = [];
  const last = closes.length - 1;
  for (let i = last - horizon; i > last - windowDays && i > lookback; i -= horizon) {
    const vol = realizedVolPct(closes.slice(0, i + 1), lookback);
    if (!(vol > 0) || !(closes[i] > 0) || !(closes[i + horizon] > 0)) continue;
    const move = (closes[i + horizon] / closes[i] - 1) * 100;
    const z = move / (vol * Math.sqrt(horizon));
    sumZ2 += Math.min(z * z, BAND_Z2_CAP);
    absZ.push(Math.abs(z));
    n++;
  }
  const typical = {};
  for (const h of HISTORICAL_BAND_HORIZONS) {
    const moves = [];
    for (let i = last - h; i > last - windowDays && i >= 0; i -= h) {
      if (closes[i] > 0 && closes[i + h] > 0) moves.push(Math.abs(closes[i + h] / closes[i] - 1) * 100);
    }
    const mean = moves.length ? moves.reduce((a, b) => a + b, 0) / moves.length : 0;
    typical[h] = moves.length >= 20 && mean > 0 ? moves.map((v) => v / mean) : [];
  }
  return n ? { sumZ2, n, absZ, typical } : null;
}

// Pools every asset's sample into its class's widths:
//   bandVolPct = 90-day volatility x the 68th percentile of pooled |z|
//   bandHistK  = {24: k, 168: k}, the 68th percentile of |move| / mean |move|
//                that the historical band multiplies an asset's mean |move| by
// A class with fewer than 500 pooled moves keeps the old widths (+-1 sd of the
// raw window; the historical band's own sd) rather than guessing.
export function applyBandCalibration(metrics) {
  let sumZ2 = 0, n = 0;
  const absZ = [], typical = { 1: [], 7: [] };
  for (const m of metrics || []) {
    if (!m || !m.bandCal) continue;
    sumZ2 += m.bandCal.sumZ2; n += m.bandCal.n;
    for (const z of m.bandCal.absZ || []) absZ.push(z);
    for (const h of HISTORICAL_BAND_HORIZONS) for (const v of (m.bandCal.typical && m.bandCal.typical[h]) || []) typical[h].push(v);
  }
  absZ.sort((a, b) => a - b);
  const factor = absZ.length >= BAND_CALIBRATION_MIN_SAMPLES ? quantileSorted(absZ, RANGE_NOMINAL_COVERAGE) : 1;
  const historical = {};
  for (const h of HISTORICAL_BAND_HORIZONS) {
    const t = typical[h].sort((a, b) => a - b);
    historical[h === 1 ? 24 : 168] = t.length >= BAND_CALIBRATION_MIN_SAMPLES ? quantileSorted(t, RANGE_NOMINAL_COVERAGE) : null;
  }
  for (const m of metrics || []) {
    if (!m) continue;
    m.bandVolPct = m.bandVol90 > 0 ? m.bandVol90 * factor : null;
    m.bandHistK = historical;
    delete m.bandCal;
  }
  return {
    factor, coverage: RANGE_NOMINAL_COVERAGE, samples: absZ.length, lookbackDays: BAND_VOL_LOOKBACK_DAYS,
    varianceFactor: n ? sumZ2 / n : null,
    historical: { multiplier: historical, samples: { 24: typical[1].length, 168: typical[7].length } }
  };
}

// How long an asset has been sitting at its own extreme, not just whether
// it currently is. A fresh one-day touch of a high and a multi-week base
// at the same level are different setups — this distinguishes them
// directly from the real historical closes already being fetched, no new
// data source. `lookback` bounds the "N-bar high/low" (up to ~365 daily
// bars = a real 52-week range, not just whatever the shorter crypto
// sparkline covers).
export function dwellAtExtreme(closes, lookback = 252, bandPct = 5) {
  if (!closes || closes.length < 20) return null;
  const window = closes.slice(-lookback);
  const hi = Math.max(...window), lo = Math.min(...window);
  const price = closes[closes.length - 1];
  const nearHigh = hi > 0 && price >= hi * (1 - bandPct / 100);
  const nearLow = lo > 0 && price <= lo * (1 + bandPct / 100);
  if (!nearHigh && !nearLow) return { dir: 0, days: 0 };
  const dir = nearHigh ? 1 : -1;
  const threshold = nearHigh ? hi * (1 - bandPct / 100) : lo * (1 + bandPct / 100);
  let days = 0;
  for (let i = closes.length - 1; i >= 0; i--) {
    const within = dir === 1 ? closes[i] >= threshold : closes[i] <= threshold;
    if (!within) break;
    days++;
  }
  return { dir, days };
}

// Plain Pearson correlation of two equal-length numeric series — the
// shared primitive behind correlationWithBenchmark (same-index-aligned
// trailing windows, both fetched in the same run) and laggedCorrelation
// below (date-aligned across the permanent archive, which the hourly
// fetch never needs to deal with). Kept separate from either caller's own
// alignment logic so there's exactly one implementation of the actual
// statistic.
export function pearsonCorr(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 10) return null;
  const meanA = a.reduce((x, y) => x + y, 0) / n, meanB = b.reduce((x, y) => x + y, 0) / n;
  let cov = 0, varA = 0, varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA, db = b[i] - meanB;
    cov += da * db; varA += da * da; varB += db * db;
  }
  if (varA === 0 || varB === 0) return null;
  return cov / Math.sqrt(varA * varB);
}

// Pearson correlation of daily returns against a benchmark (BTC for
// crypto, SPY for equities) over the trailing `lookback` days — is this
// asset moving with the market right now, or on its own? An asset
// decoupling from a market that's still trending is a different setup
// than one just riding the market's own move.
export function correlationWithBenchmark(closes, benchCloses, lookback = 30) {
  if (!closes || !benchCloses || closes.length < 2 || benchCloses.length < 2) return null;
  const retsOf = (series) => {
    const out = [];
    for (let i = 1; i < series.length; i++) if (series[i - 1]) out.push(series[i] / series[i - 1] - 1);
    return out;
  };
  const retsA = retsOf(closes), retsB = retsOf(benchCloses);
  const n = Math.min(retsA.length, retsB.length, lookback);
  if (n < 10) return null;
  return pearsonCorr(retsA.slice(-n), retsB.slice(-n));
}

// Provider arrays can end on different days or skip a missing observation.
// Align BOTH endpoints of each return, never just trailing array positions.
// Keep correlationWithBenchmark for seasonal analogs, whose windows are
// deliberately relative to different years and have no common calendar dates.
export function datedBenchmarkCorrelation(bars, benchmarkBars, lookback = 30) {
  if (!bars?.length || !benchmarkBars?.length) return null;
  const benchmark = new Map(benchmarkBars.filter(b => b.date && Number.isFinite(b.close) && b.close > 0).map(b => [b.date, b.close]));
  const ordered = [...new Map(bars.filter(b => b.date && Number.isFinite(b.close) && b.close > 0)
    .map(b => [b.date, b])).values()].sort((a, b) => a.date.localeCompare(b.date));
  const a = [], b = [];
  for (let i = Math.max(1, ordered.length - lookback); i < ordered.length; i++) {
    const from = ordered[i - 1], to = ordered[i];
    if (!(benchmark.get(from.date) > 0 && benchmark.get(to.date) > 0)) continue;
    a.push(to.close / from.close - 1);
    b.push(benchmark.get(to.date) / benchmark.get(from.date) - 1);
  }
  return a.length >= 10 ? pearsonCorr(a, b) : null;
}

// Correlation between leader's return at day T and follower's return at
// day T+lag, both DATE-aligned first (unlike correlationWithBenchmark,
// which assumes its two inputs are already same-index trailing windows —
// not true across the permanent archive, where different assets can have
// different date ranges or gaps). `leaderReturns`/`followerReturns` are
// `{ date: pctReturn }` maps (built by the caller from asset_daily_bars —
// see computeLeadLag in archive.mjs); this function only does the
// alignment-and-correlate step, kept pure/testable independent of D1.
export function laggedCorrelation(leaderReturns, followerReturns, lag) {
  const leaderDates = Object.keys(leaderReturns).sort();
  const a = [], b = [];
  for (const date of leaderDates) {
    const followerDate = shiftDate(date, lag);
    if (followerDate in followerReturns) {
      a.push(leaderReturns[date]);
      b.push(followerReturns[followerDate]);
    }
  }
  const corr = pearsonCorr(a, b);
  return corr == null ? null : { corr, samples: a.length };
}

function shiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The actual data point the leadlag technique needs: how much did this
// symbol move from `lagDays` ago to its most recent archived close? `bars`
// is a small date-sorted-ascending array (see loadRecentBars in
// archive.mjs) — not re-fetched live, the permanent archive already has it.
export function nDayReturnFromBars(bars, lagDays) {
  if (!bars || bars.length < lagDays + 1) return null;
  const now = bars[bars.length - 1].close;
  const before = bars[bars.length - 1 - lagDays].close;
  if (!before) return null;
  return ((now / before) - 1) * 100;
}

// Curated CoinGecko-category -> broad sector bucket mapping. A small
// hand-picked whitelist, not a translation of every one of CoinGecko's
// ~850 raw category strings — most of those are ecosystem tags ("Arbitrum
// Ecosystem") describing what a token is DEPLOYED on, not what kind of
// asset it economically is. Confirmed live against BTC/ETH/SOL/ARB/AAVE/
// UNI/SAND/DOGE/XRP/LINK/DOT which strings actually recur in practice. An
// asset can land in more than one bucket (Uniswap is both DeFi and
// Governance) — that overlap is real, not a bug, the same way sector
// indices in traditional finance overlap (a regional bank is both
// "Financials" and "Regional Banks").
export const SECTOR_CATEGORY_MAP = {
  L1: ['Smart Contract Platform', 'Layer 1 (L1)', 'Layer 0 (L0)'],
  L2: ['Layer 2 (L2)', 'Rollup'],
  DeFi: ['Decentralized Finance (DeFi)', 'Decentralized Exchange (DEX)', 'Yield Farming', 'Lending/Borrowing Protocols', 'Automated Market Maker (AMM)'],
  Governance: ['Governance', 'DAO'],
  Utility: ['Oracle', 'Infrastructure', 'Payment Solutions'],
  Gaming: ['Gaming (GameFi)', 'Metaverse', 'Play To Earn'],
  Meme: ['Meme']
};

export function mapCategoriesToSectors(categories) {
  if (!categories || !categories.length) return [];
  const set = new Set(categories);
  const sectors = [];
  for (const [sector, tags] of Object.entries(SECTOR_CATEGORY_MAP)) {
    if (tags.some((t) => set.has(t))) sectors.push(sector);
  }
  return sectors;
}

// Builds a synthetic composite return-index per sector from each member
// symbol's already-computed { date: pctReturn } map (see archive.mjs's
// returns-from-bars helper) and a sector -> member-symbols map: the simple
// mean of member returns each day, compounded into a start-at-100 index.
// This lets a sector be written into asset_daily_bars as a SECTOR:<name>
// pseudo-symbol and flow through computeLeadLag/loadRecentBars/the leadlag
// technique completely unmodified — nothing downstream needs to know a
// "sector" is anything other than another symbol with a close price.
// Skipped when a sector has fewer than minConstituents members with any
// return data at all, since a 1-2 asset "sector" is just noise dressed up
// as a composite, not a real basket.
//
// `seeds[sector]` (optional) is this sector's own last-already-written
// { date, close } — when given, only dates strictly after it are computed,
// continuing to compound from that real close instead of restarting at
// 100. Without a seed, the full available history is computed (the first
// time a sector ever qualifies). This is what keeps the daily recompute a
// 1-2-row append once a sector is established, matching this pipeline's
// existing discipline elsewhere of never redoing already-done write work
// (row budgets, coverage checks) rather than growing daily cost forever.
export function computeSectorCompositeSeries(returnsBySymbol, symbolsBySector, minConstituents = 3, seeds = {}) {
  const out = {};
  for (const [sector, symbols] of Object.entries(symbolsBySector)) {
    const members = symbols.filter((s) => returnsBySymbol[s]);
    if (members.length < minConstituents) continue;
    const byDate = {};
    for (const s of members) {
      for (const [date, ret] of Object.entries(returnsBySymbol[s])) {
        (byDate[date] ??= []).push(ret);
      }
    }
    const seed = seeds[sector];
    let dates = Object.keys(byDate).sort();
    let close = 100;
    if (seed) {
      dates = dates.filter((d) => d > seed.date);
      close = seed.close;
    }
    const series = [];
    for (const date of dates) {
      const rets = byDate[date];
      const meanRet = rets.reduce((a, b) => a + b, 0) / rets.length;
      close *= 1 + meanRet / 100;
      series.push({ date, close });
    }
    out[sector] = series;
  }
  return out;
}

// Simple daily difference between two already-loaded { date: close } level
// series (e.g. UST10Y/UST2Y yields) — unlike computeSectorCompositeSeries
// above, this is a direct subtraction of levels, not a compounded index of
// returns, so there's no seed/incremental-append complexity needed: a
// single bad input value on one date only ever corrupts that one date's
// spread, it can't compound forward the way the sector-composite bug did.
// Only dates present in both series produce a point; only computed at all
// (out.length checked by the caller) once minPoints of overlap exist, so a
// freshly-added series with almost no history yet doesn't get a
// one-or-two-point "spread" that looks meaningful but isn't.
export function computeSpreadSeries(closesA, closesB, minPoints = 30) {
  const dates = Object.keys(closesA).filter((d) => d in closesB).sort();
  if (dates.length < minPoints) return [];
  return dates.map((date) => ({ date, close: closesA[date] - closesB[date] }));
}

// ------------------------- INTRADAY DAY-TRADING SIGNAL ---------------------
// Purpose-built, not a re-skin of evaluateTechniques/TECHNIQUE_META/push():
// that machinery's "never fire on one signal alone" confluence discipline
// is meaningful because its ~32 techniques are genuinely different reads
// (RSI, OBV, valuation, funding, sentiment...). At the 5-90 minute
// resolution scripts/intraday-tick.mjs's price-only ticks provide, the
// only real input is price — manufacturing several "techniques" off one
// series would fake diversity, not add it. Used by scripts/intraday.mjs
// (signal casting, maturity scoring), never by buildPayload/the confluence
// engine — see scripts/intraday.mjs's top comment for the full "why a
// separate pipeline" reasoning.

// Nearest tick to a target instant, within a tolerance — the same
// "irregular real-world sampling, not clean N-minutes-ago" pattern
// evaluateTimeOfDay (reliability.mjs) already uses for hour-scale
// horizons, just at minute scale. `ticks`: [{tick_at, price}] for ONE
// symbol, any order. Returns null (not a guess) if nothing falls within
// tolerance — a genuinely missed window should abstain, not fabricate a
// stale match.
export function nearestTick(ticks, targetMs, toleranceMs) {
  let best = null, bestDiff = Infinity;
  for (const t of ticks) {
    const diff = Math.abs(new Date(t.tick_at).getTime() - targetMs);
    if (diff <= toleranceMs && diff < bestDiff) { bestDiff = diff; best = t; }
  }
  return best;
}

// Asset-class-keyed: crypto is naturally more volatile intraday than
// equities, so a move that's meaningful signal for AAPL would be routine
// noise for a mid-cap coin, and a bar loose enough for crypto would almost
// never clear for a mega-cap stock.
export const INTRADAY_DEADBAND_PCT = { crypto: 0.3, stock: 0.15 };
// How close to the rolling 24h high/low counts as "at the extreme" for the
// peaked/bottomed flag — a scaled-down version of the same "near a recent
// extreme" idea the Donchian/range technique already uses, just over a 24h
// rolling window instead of a 20-daily-bar one (a different enough
// timeframe that reusing an exact existing constant wouldn't transfer any
// real information).
const INTRADAY_EXTREME_PROXIMITY_PCT = 1.5;
// How far a matched tick is allowed to sit from the ideal target instant —
// generous relative to the 15/60-min lookback windows themselves because
// the real achieved tick cadence is irregular (confirmed live: GitHub's
// scheduler doesn't deliver clean 5-minute firings even on a 5-minute
// cron), not because a looser match is desirable on its own. Exported and
// reused by evaluateIntradayMatured (scripts/intraday.mjs) for the exact
// same reason at maturity-check time, not just at casting time.
export const INTRADAY_TICK_TOLERANCE_MIN = 10;
const INTRADAY_DAY_WINDOW_HOURS = 24;

// ticks: all recent ticks for ONE symbol (ideally covering the last ~24h,
// for the day-high/low read below) — [{tick_at, price}], any order.
// Returns { dir, peaked, bottomed }, all null when there isn't enough data
// to say anything (a missing momentum window) — this codebase's "abstain,
// don't fabricate" discipline, same as every technique in evaluateTechniques.
// dir is 0 (not null) when data exists but the two momentum windows
// disagree or neither clears its deadband — a real "no signal," not
// missing data. Two independent time-windowed momentum reads (now vs.
// ~15 min ago, now vs. ~60 min ago) must agree in sign and both clear the
// deadband before dir fires — a minimal, honest 2-of-2 rule sized to the
// only real information price-only ticks actually carry.
export function intradaySignal(ticks, nowIso, assetClass) {
  if (!ticks || !ticks.length) return { dir: null, peaked: null, bottomed: null };
  const now = new Date(nowIso).getTime();
  const toleranceMs = INTRADAY_TICK_TOLERANCE_MIN * 60 * 1000;

  const current = ticks.reduce((a, b) => (new Date(b.tick_at).getTime() > new Date(a.tick_at).getTime() ? b : a));
  const ref15 = nearestTick(ticks, now - 15 * 60 * 1000, toleranceMs);
  const ref60 = nearestTick(ticks, now - 60 * 60 * 1000, toleranceMs);
  if (!ref15 || !ref60 || !current.price) return { dir: null, peaked: null, bottomed: null };

  const pct15 = ((current.price / ref15.price) - 1) * 100;
  const pct60 = ((current.price / ref60.price) - 1) * 100;
  const deadband = INTRADAY_DEADBAND_PCT[assetClass] ?? INTRADAY_DEADBAND_PCT.crypto;
  const sign15 = pct15 > deadband ? 1 : pct15 < -deadband ? -1 : 0;
  const sign60 = pct60 > deadband ? 1 : pct60 < -deadband ? -1 : 0;
  const dir = (sign15 !== 0 && sign15 === sign60) ? sign15 : 0;

  const dayCutoff = now - INTRADAY_DAY_WINDOW_HOURS * 3600 * 1000;
  const dayTicks = ticks.filter((t) => new Date(t.tick_at).getTime() >= dayCutoff);
  const dayHigh = dayTicks.length ? Math.max(...dayTicks.map((t) => t.price)) : current.price;
  const dayLow = dayTicks.length ? Math.min(...dayTicks.map((t) => t.price)) : current.price;
  const nearHigh = dayHigh > 0 && ((dayHigh - current.price) / dayHigh) * 100 <= INTRADAY_EXTREME_PROXIMITY_PCT;
  const nearLow = dayLow > 0 && ((current.price - dayLow) / dayLow) * 100 <= INTRADAY_EXTREME_PROXIMITY_PCT;

  return {
    dir,
    peaked: dir === -1 && nearHigh,
    bottomed: dir === 1 && nearLow
  };
}

// ------------------------- INTRADAY BACKTEST REPLAY -------------------------
// Backtest-seeds intraday_backtest_reliability (scripts/backtest-intraday.mjs)
// by walking historical ticks through this exact intradaySignal function —
// zero new signal-computation logic, just a driver that scores what the
// SAME live function would have called at each point in history. Kept
// separate from the live intraday_reliability table (not wired into
// buildIntradayDisplayPayload's adaptive-horizon selection) — backtested
// accuracy on dense, regular Binance candles isn't automatically
// comparable to live accuracy on genuinely irregular real-world ticks
// without its own scrutiny first.

// intradaySignal only ever looks back ~25h from "now" (its own day-window
// plus the 60-min momentum lookback) — passing the WHOLE historical array
// at every index would be O(n) per call, O(n^2) total (~4.9B ops for a
// year of 15-min bars), when only a small trailing slice is ever actually
// read. Bounding both the trailing (casting) and forward (scoring)
// windows to small constants keeps the whole replay O(n).
const REPLAY_TRAILING_WINDOW_TICKS = 120; // ~30h at 15-min spacing, with slack for irregular real-world gaps
const REPLAY_FORWARD_WINDOW_TICKS = 12; // ~3h at 15-min spacing — comfortably covers the longest (60-min) horizon plus tolerance

// ticks: one symbol's full historical series, [{tick_at, price}], any
// order. horizonsMin: which forward horizons to score (the caller passes
// INTRADAY_HORIZONS_MIN from scripts/intraday.mjs — not imported directly
// here, since that module already imports FROM this file; the reverse
// would be circular). Returns
// { [horizonMinutes]: {correct, wrongOpposite, wrongFlat, total, observations} }.
// Only genuinely directional casts are scored (same "nothing to score for
// a call that was never made" convention castIntradaySignals already
// uses), and only when a real future tick exists within tolerance of the
// target horizon — a call near the end of the series with no future data
// yet is left out, not scored as a loss.
//
// A "wrong" call is split into two very different outcomes, not lumped
// together: wrongOpposite (the market moved past the deadband in the
// OPPOSITE direction from the call — a genuine reversal) vs. wrongFlat
// (the market just never cleared the deadband either way — no real move
// to have been right or wrong about). This distinction is the whole
// point: an aggregate accuracy number alone can't tell you whether a low
// score means "the signal has the direction backwards" (wrongOpposite-
// heavy, fixable by flipping dir) or "the signal fires into mostly flat
// markets" (wrongFlat-heavy, not fixable by a sign flip at all). Each
// scored observation also carries its cast date, so a caller can pool
// observations across the whole watchlist and run them through
// chronologicalHalfSplit — the same train/test discipline every other
// finding in this project (see correlation-research.mjs) has to clear
// before being trusted.
export function replayIntradaySignal(ticks, assetClass, horizonsMin) {
  const sorted = ticks.slice().sort((a, b) => new Date(a.tick_at).getTime() - new Date(b.tick_at).getTime());
  const toleranceMs = INTRADAY_TICK_TOLERANCE_MIN * 60 * 1000;
  const results = {};
  for (const h of horizonsMin) results[h] = { correct: 0, wrongOpposite: 0, wrongFlat: 0, total: 0, observations: [] };

  for (let i = 0; i < sorted.length; i++) {
    const windowStart = Math.max(0, i - REPLAY_TRAILING_WINDOW_TICKS);
    const window = sorted.slice(windowStart, i + 1);
    const nowIso = sorted[i].tick_at;
    const sig = intradaySignal(window, nowIso, assetClass);
    if (!sig.dir) continue; // abstain or neutral: nothing to score

    const entryPrice = sorted[i].price;
    const nowMs = new Date(nowIso).getTime();
    const future = sorted.slice(i + 1, i + 1 + REPLAY_FORWARD_WINDOW_TICKS);
    for (const h of horizonsMin) {
      const targetMs = nowMs + h * 60 * 1000;
      const match = nearestTick(future, targetMs, toleranceMs);
      if (!match) continue; // no future tick within tolerance yet (near the end of the series) — not scoreable
      const pct = ((match.price / entryPrice) - 1) * 100;
      const deadband = INTRADAY_DEADBAND_PCT[assetClass] ?? INTRADAY_DEADBAND_PCT.crypto;
      const actualDir = pct > deadband ? 1 : pct < -deadband ? -1 : 0;
      results[h].total += 1;
      const outcome = sig.dir === actualDir ? 'correct' : actualDir === -sig.dir ? 'wrongOpposite' : 'wrongFlat';
      results[h][outcome] += 1;
      results[h].observations.push({ date: nowIso.slice(0, 10), outcome });
    }
  }
  return results;
}

// ------------------------- CORRELATION RESEARCH -----------------------------
// Pure, composable building blocks for scripts/correlation-research.mjs —
// pooled hypothesis tests against data already archived (asset_daily_bars,
// sentiment_daily), no new data collection. Deliberately pooled across the
// full universe, not tested per-symbol: per-symbol correlation-hunting
// across dozens of assets is exactly the multiple-testing trap
// isReliabilitySignificant's own docs (above) warn about.

// Same normal-approximation z-test philosophy as isReliabilitySignificant,
// generalized to a two-SAMPLE comparison (is sampleA's mean meaningfully
// different from sampleB's) rather than a one-sample test against a fixed
// null of 0.5. Welch's approximation (unequal variances assumed — no
// reason two different day-buckets would share variance). Returns
// z: null when either sample is too small or has zero variance to say
// anything (not a fabricated 0).
export function twoSampleZTest(sampleA, sampleB) {
  if (!sampleA || !sampleB || sampleA.length < 2 || sampleB.length < 2) return { z: null, meanA: null, meanB: null, effectSize: null, n: (sampleA?.length || 0) + (sampleB?.length || 0) };
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = (arr, m) => arr.reduce((a, b) => a + (b - m) * (b - m), 0) / (arr.length - 1);
  const meanA = mean(sampleA), meanB = mean(sampleB);
  const varA = variance(sampleA, meanA), varB = variance(sampleB, meanB);
  const se = Math.sqrt(varA / sampleA.length + varB / sampleB.length);
  const z = se > 0 ? (meanA - meanB) / se : null;
  return { z, meanA, meanB, effectSize: meanA - meanB, n: sampleA.length + sampleB.length };
}

// Trailing-baseline surge ratio: today's volume relative to the mean of
// the PRECEDING lookbackDays — never including today, so this never looks
// ahead. bars: [{date, volume}], any order (sorts internally). Skips the
// first lookbackDays entries (not enough trailing history to compute a
// baseline yet) and any day whose trailing window has too many gaps to
// trust (more than half missing).
export function volumeSurgeSeries(bars, lookbackDays = 20) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const out = [];
  for (let i = lookbackDays; i < sorted.length; i++) {
    const trailing = sorted.slice(i - lookbackDays, i).map((b) => b.volume).filter((v) => v != null && v > 0);
    if (trailing.length < lookbackDays * 0.5) continue;
    const baseline = trailing.reduce((a, b) => a + b, 0) / trailing.length;
    if (!baseline || sorted[i].volume == null) continue;
    out.push({ date: sorted[i].date, surgeRatio: sorted[i].volume / baseline });
  }
  return out;
}

// ----------------------- FORWARD SURGE SCANNING -----------------------------
// User-requested 2026-09-01: "will the retrospective automatically learn
// from all findings so it will notify me of such signals ahead of time
// before the asset jumps or plummets?"
//
// It did not, and the honest reason matters more than the code. The
// retrospective's tells were selected ON THE OUTCOME — it takes assets
// that already moved and looks back for a volume surge. That answers "did
// a tell exist?", never "when a tell fires, does a move follow?". Measured
// properly over 176K hourly observations across 200 symbols on Binance
// global, the naive reading is not merely weaker than it looked, it is
// backwards:
//
//   ratio >= 2.5, rising bar    mean 24h  +0.28%    (baseline +0.33%)
//   ratio >= 5                            -0.17%
//   ratio >= 12                           -1.69%
//   ratio >= 20                           -2.88%
//
// Monotonic. The bigger the volume spike into a green bar, the worse the
// next day: by the time 20x prints, the crowd is buying and the move is
// ending. Alerting on volume spikes as an entry trigger would lose money.
//
// Two cohorts DID look profitable pooled — quiet accumulation (2-3x, flat
// bar, liquid book) and moderate surges (5-10x, liquid). Both FAILED the
// chronological-half test this project already applies to every research
// finding: their two halves have opposite signs (quiet accumulation 24h,
// -0.33% then +2.41%), so the apparent edge is a bull-regime artifact and
// nothing more. They are kept below as candidates precisely because they
// are unproven — logged and forward-scored, silent until their own live
// record earns the right to speak.
//
// Only the exhaustion finding survived both bars, and it survived
// convincingly: z = -8.84 at 24h, both halves negative (-3.45 / -2.11),
// 78% of individual symbols negative, 69% of individual events negative,
// median -2.78%. That is the one configuration allowed to notify on day
// one, and it is a warning not to chase, not an entry.
//
// Every constant below is a measurement, not a preference. Re-derive them
// (scripts/, and the sweep documented in README.md) before changing any.

// dir is what the configuration PREDICTS, not what the bar just did:
// exhaustion fires on a rising bar and predicts weakness.
export const SURGE_CONFIGS = [
  {
    id: 'exhaustion20',
    label: 'Volume exhaustion',
    // minBarPct, not maxBarPct: this configuration wants the bar to have
    // ALREADY run hard. Requiring >= 5% on the spike hour cut alert volume
    // from 20.6/day to 4.4/day across 200 symbols while more than doubling
    // the effect (-3.13% -> -8.02% mean 24h, z = -8.3, halves -8.1/-7.3).
    // Both a better signal and an alert budget a person will actually
    // read, which is not a trade-off that usually comes for free.
    minRatio: 20, maxRatio: null, minTradeRatio: 2,
    requireRising: true, minBarPct: 5, maxBarPct: null,
    // Deliberately NO liquidity floor, unlike the accumulation candidates
    // below where it was the single most discriminating filter. Applying
    // one here collapses the sample to 96 events and the effect stops
    // being significant: exhaustion is a thin-and-mid-book pump-and-fade
    // pattern, so screening for deep books screens out the phenomenon.
    minLiquidity: 0,
    dir: -1, horizonHours: 24,
    // Cleared the significance bar AND held its sign in both chronological
    // halves at discovery. Broad, not a few outliers: 78% of individual
    // symbols and 69% of individual events negative. Notifies immediately.
    proven: true,
    note: 'a 20x+ volume spike on an hour that already ran +5% or more has historically been followed by roughly -8% over the next day. This is a warning not to chase, not an entry'
  },
  {
    // 2026-09-26 (docs/research-2026-09-26/EXHAUSTION.md): the same idea
    // measured against each coin's OWN last 30 days instead of a fixed 20x, so
    // it can see exhaustion on coins whose books never print 20x. Tested over
    // 478 Binance pairs, Jan 2024 - Sep 2026, ranked on the first half of the
    // dates and judged on the second: -3.21% vs the same-window market over
    // 24h (day-clustered t = -12.3; halves -3.10% / -3.32%), 71% of prints
    // negative. Where it overlaps exhaustion20 the two agree and are stronger
    // together (-4.6%); where it does not, it still holds (-2.6%, t = -9.3).
    //
    // NOT for the most liquid coins. In the top tier by volume (BTC, ETH, SOL,
    // XRP, HBAR, ARB and ~40 more) the same print was followed by -0.27% at 24h
    // and +0.59% at 72h, and no threshold in a separate majors-only sweep held
    // up in both halves. Deep books absorb a volume surge as real flow, so it
    // tends to be continuation, not a top. maxLiquidity30d keeps those coins
    // out rather than warning on evidence that does not exist.
    id: 'exhaustion_calibrated',
    label: 'Volume exhaustion (per-coin)',
    minRatio: 0, maxRatio: null, minTradeRatio: null,
    requireRising: true, minBarPct: null, maxBarPct: null, minLiquidity: 0,
    minVolZ: 3, minBarZ: 3, minRun24Z: 1.5,
    maxLiquidity30d: 400_000,
    // 2026-10-01 (docs/research-2026-10-01/EXHAUSTION_SQUEEZES.md): Binance
    // volume alone misses coins that are large but trade thin on Binance. QNT
    // (~$1B, ~$26K/h on Binance) took 14 live casts at +39% against the market
    // in two days. Over the history, pushable prints on coins above $500M fell
    // only 61% of the time (-1.7% vs the market, halves not consistent), and
    // this ceiling had the best discovery-half t of $200M-$3B (validation
    // t -6.99 vs -6.80 without it). Unknown market cap passes: it means the
    // coin is outside CoinGecko's top 250 (under ~$130M) or the lookup failed.
    maxMarketCap: 500_000_000,
    dir: -1, horizonHours: 24,
    proven: true,
    note: 'volume this far above the coin\'s own 30-day norm, on an hour this large for it, after a run, has been followed by about -3% against the market over the next day on smaller coins. Upside can continue. In the pooled historical futures sample, about 4 in 10 events saw the mark price 8.5% or more above a modeled entry at some point within 24 hours. The entry reference is the futures open five minutes after the signal hour closed; this is not a before-decline probability. It is a weakness warning, not a short entry'
  },
  {
    id: 'accum_quiet',
    label: 'Quiet accumulation',
    minRatio: 2, maxRatio: 3, minTradeRatio: null,
    requireRising: true, maxBarPct: 1, minLiquidity: 50000,
    dir: 1, horizonHours: 48,
    // Pooled z = 4.83 at 48h but halves were -0.29 / +3.88. Unproven.
    proven: false,
    note: 'modest volume with price still flat on a liquid book — candidate only, failed the out-of-sample split at discovery'
  },
  {
    id: 'moderate_liq',
    label: 'Moderate surge, liquid book',
    minRatio: 5, maxRatio: 10, minTradeRatio: 2,
    requireRising: true, maxBarPct: null, minLiquidity: 50000,
    dir: 1, horizonHours: 48,
    // Pooled z = 3.44 at 48h, halves -1.01 / +4.80. Unproven.
    proven: false,
    note: 'candidate only, failed the out-of-sample split at discovery'
  }
];

// ---- per-coin calibration (2026-09-26) --------------------------------------
// A fixed "20x the 48h median" bar can only fire on thin books: a coin like
// HBAR or XLM almost never prints 20x its own median, however exhausted the
// buying is. These measure the bar against the coin's OWN last 30 days
// instead: how unusual this hour's volume is in log terms (volZ), how big this
// hour's move is in units of the coin's own hourly volatility (barZ), and how
// far the last 24 hours ran in the same units (run24Z). Computed exactly as
// the research did (docs/research-2026-09-26/EXHAUSTION.md): windows end at
// the previous bar, sample standard deviation, zero-volume hours excluded, and
// nothing reported until half the window exists.
export const SURGE_CALIBRATION_HOURS = 720;
export const SURGE_CALIBRATION_MIN_HOURS = 360;

function sampleMeanSd(xs) {
  const n = xs.length;
  if (n < 2) return { mean: null, sd: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1));
  return { mean, sd };
}

export function calibratedSurge(bars, index, hours = SURGE_CALIBRATION_HOURS) {
  const empty = { volZ: null, barZ: null, run24Z: null, liquidity30d: null };
  if (!Array.isArray(bars) || index < 1 || index >= bars.length) return empty;
  const start = Math.max(1, index - hours);
  const logVol = [], logRet = [], vols = [];
  for (let i = start; i < index; i++) {
    const b = bars[i], p = bars[i - 1];
    if (Number.isFinite(b.quoteVolume) && b.quoteVolume > 0) { logVol.push(Math.log(b.quoteVolume)); vols.push(b.quoteVolume); }
    if (b.close > 0 && p.close > 0) logRet.push(Math.log(b.close / p.close));
  }
  if (logVol.length < SURGE_CALIBRATION_MIN_HOURS || logRet.length < SURGE_CALIBRATION_MIN_HOURS) return empty;
  const v = sampleMeanSd(logVol);
  const r = sampleMeanSd(logRet);
  const bar = bars[index];
  if (!(v.sd > 0) || !(r.sd > 0) || !(bar.quoteVolume > 0) || !(bar.open > 0) || !(bar.close > 0)) return empty;
  const back = index >= 24 ? bars[index - 24] : null;
  vols.sort((a, b) => a - b);
  return {
    volZ: (Math.log(bar.quoteVolume) - v.mean) / v.sd,
    barZ: Math.log(bar.close / bar.open) / r.sd,
    run24Z: back && back.close > 0 ? Math.log(bar.close / back.close) / (r.sd * Math.sqrt(24)) : null,
    liquidity30d: vols[Math.floor(vols.length / 2)]
  };
}

// Surge features for one bar against its own trailing window. Pure, so the
// live scanner and any backtest compute the identical number — the whole
// point, since a signal scored against features it was not cast on is not
// being scored at all.
export function surgeFeatures(bars, index, baselineHours = 48) {
  if (!Array.isArray(bars) || index < baselineHours || index >= bars.length) return null;
  const w = bars.slice(index - baselineHours, index);
  const qv = w.map((b) => b.quoteVolume).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const tr = w.map((b) => b.trades).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (qv.length < baselineHours * 0.5) return null;
  const bar = bars[index];
  const medQv = qv[Math.floor(qv.length / 2)];
  const medTr = tr.length ? tr[Math.floor(tr.length / 2)] : null;
  if (!medQv || !Number.isFinite(bar.quoteVolume) || bar.quoteVolume <= 0) return null;
  if (!Number.isFinite(bar.open) || bar.open <= 0 || !Number.isFinite(bar.close) || bar.close <= 0) return null;
  return {
    at: bar.openTime,
    close: bar.close,
    ratio: bar.quoteVolume / medQv,
    tradeRatio: medTr && Number.isFinite(bar.trades) ? bar.trades / medTr : null,
    rising: bar.close > bar.open,
    barPct: (bar.close / bar.open - 1) * 100,
    // Median hourly quote volume of the trailing window. The single most
    // discriminating filter in the sweep: thin books manufacture large
    // ratios from nothing, and every cohort measured cleaner once they
    // were excluded.
    liquidity: medQv,
    ...calibratedSurge(bars, index)
  };
}

export function surgeConfigMatches(cfg, f) {
  if (!f) return false;
  if (f.ratio < cfg.minRatio) return false;
  if (cfg.maxRatio != null && f.ratio >= cfg.maxRatio) return false;
  // A null tradeRatio means the venue reported no usable trade counts, not
  // that the test passed. Abstain rather than assume, same discipline as
  // pegBehaviour's sample-count gate.
  if (cfg.minTradeRatio != null && (f.tradeRatio == null || f.tradeRatio < cfg.minTradeRatio)) return false;
  if (cfg.requireRising && !f.rising) return false;
  if (cfg.minBarPct != null && f.barPct < cfg.minBarPct) return false;
  if (cfg.maxBarPct != null && f.barPct >= cfg.maxBarPct) return false;
  if (cfg.minLiquidity && f.liquidity < cfg.minLiquidity) return false;
  // Calibrated tests. A null feature (not enough history yet) fails the test
  // rather than passing it: `null >= 3` is false, so the negation rejects.
  if (cfg.minVolZ != null && !(f.volZ >= cfg.minVolZ)) return false;
  if (cfg.minBarZ != null && !(f.barZ >= cfg.minBarZ)) return false;
  if (cfg.minRun24Z != null && !(f.run24Z >= cfg.minRun24Z)) return false;
  if (cfg.maxLiquidity30d != null && !(f.liquidity30d < cfg.maxLiquidity30d)) return false;
  // Unlike the calibrated tests, an unknown market cap PASSES: it is supplied
  // from outside the bars (live-scan's lookup), and a coin missing from that
  // lookup is almost always one too small to be listed in it.
  if (cfg.maxMarketCap != null && Number.isFinite(f.marketCap) && f.marketCap >= cfg.maxMarketCap) return false;
  return true;
}

// Which configurations fire on the most recent CLOSED bar. The last bar
// Binance returns is still forming, so it is dropped: casting on a partial
// bar would compare a fraction of an hour's volume against full-hour
// medians and fire constantly on nothing.
// marketCap is not in the bars; the caller supplies it when it knows it.
export function scanSurgeConfigs(bars, configs = SURGE_CONFIGS, baselineHours = 48, { marketCap = null } = {}) {
  if (!Array.isArray(bars) || bars.length < baselineHours + 2) return [];
  const idx = bars.length - 2;
  const f = surgeFeatures(bars, idx, baselineHours);
  if (!f) return [];
  f.marketCap = Number.isFinite(marketCap) ? marketCap : null;
  return configs.filter((c) => surgeConfigMatches(c, f)).map((c) => ({ config: c, features: f }));
}

// Did a cast come true? Directional, against the move actually required —
// a -1 call is correct when price fell. deadbandPct keeps a flat market
// from being scored as a win for whichever side happened to be called;
// it is the same "wrong_flat vs wrong_opposite" distinction
// intraday_backtest_reliability already draws.
export function scoreSurgeCast(dir, entryPrice, exitPrice, deadbandPct = 1) {
  if (!(entryPrice > 0) || !(exitPrice > 0)) return null;
  const pct = (exitPrice / entryPrice - 1) * 100;
  if (Math.abs(pct) < deadbandPct) return { outcome: 'flat', pct };
  const moved = pct > 0 ? 1 : -1;
  return { outcome: moved === dir ? 'correct' : 'wrong', pct };
}

// The market over the same window (2026-09-24). A directional call is only
// informative if it beats what every scanned coin did over the same hours.
// Judged against a coin flip, two long-side configurations graduated during
// the September 2026 rally and notified 431 times: 72% of scanned coins rose
// more than 1% over their typical window anyway, and matched against that
// they trailed the market (-1.06% and -0.64% per cast in their called
// direction). Exhaustion, the one proven at discovery, beat it by +4.56%
// (t = 2.10). See docs/MISSED_MOVES.md.
//
// Equal-weighted over every scanned symbol with a close on the cast bar and
// a price now -- the same "now" the cast itself is scored at.
export function marketWindow(closesBySymbol, castAt, priceNow, dir, { minSymbols = 30, deadbandPct = 1 } = {}) {
  const t = new Date(castAt).toISOString();
  const moves = [];
  for (const [sym, closes] of Object.entries(closesBySymbol || {})) {
    const a = closes instanceof Map ? closes.get(t) : closes?.[t];
    const b = priceNow?.[sym];
    if (a > 0 && b > 0) moves.push((b / a - 1) * 100);
  }
  if (moves.length < minSymbols) return null;
  const decided = moves.filter((m) => Math.abs(m) >= deadbandPct);
  return {
    marketMovePct: moves.reduce((x, y) => x + y, 0) / moves.length,
    baseRate: decided.length ? decided.filter((m) => Math.sign(m) === dir).length / decided.length : null,
    n: moves.length
  };
}

// A configuration's live edge OVER the market in its called direction,
// clustered by cast day: casts on one day share one market move, so counting
// them as independent would overstate the evidence.
//
// Each cast counts at most +/-SURGE_EXCESS_CAP_PCT (2026-10-01). Thin coins'
// outcomes are fat-tailed: two squeezes (QNT, MOVR; casts up to +140% against
// the call) took a rule that never once trailed the market over any 10-day
// window of 2.7 years of history to t = -2.22 in five days. Replayed over that
// history, the capped judge still never demotes either exhaustion rule, and it
// confirms one that works far sooner (10-day windows: 73% vs 46%; 30-day: 96%
// vs 60%). A rule that has genuinely stopped working still fails it: the cap
// trims how much one squeeze counts, not which way it counts.
// docs/research-2026-10-01/EXHAUSTION_SQUEEZES.md.
export const SURGE_EXCESS_CAP_PCT = 20;
export function surgeExcessRecord(rows, capPct = SURGE_EXCESS_CAP_PCT) {
  const days = new Map();
  let casts = 0, hits = 0, hitBase = 0, decided = 0, rawSum = 0;
  for (const r of rows || []) {
    const move = Number(r.move_pct), market = Number(r.market_move_pct);
    if (r.market_move_pct == null || r.move_pct == null || !Number.isFinite(move) || !Number.isFinite(market)) continue;
    const day = String(r.cast_at).slice(0, 10);
    if (!days.has(day)) days.set(day, []);
    const signed = Number(r.dir) * (move - market);
    rawSum += signed;
    days.get(day).push(Math.max(-capPct, Math.min(capPct, signed)));
    casts++;
    if ((r.outcome === 'correct' || r.outcome === 'wrong') && Number.isFinite(Number(r.base_rate))) {
      decided++; hits += r.outcome === 'correct' ? 1 : 0; hitBase += Number(r.base_rate);
    }
  }
  const means = [...days.values()].map((v) => v.reduce((x, y) => x + y, 0) / v.length);
  const n = means.length;
  const m = n ? means.reduce((x, y) => x + y, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(means.reduce((x, y) => x + (y - m) ** 2, 0) / (n - 1)) : null;
  return {
    casts, days: n, meanExcessPct: m,
    // Uncapped, per cast rather than per day: what the casts actually did.
    rawMeanExcessPct: casts ? rawSum / casts : null,
    t: sd > 0 ? m / (sd / Math.sqrt(n)) : null,
    hitRate: decided ? hits / decided : null,
    baseRate: decided ? hitBase / decided : null
  };
}

export const SURGE_MIN_BASELINE_CASTS = 30;
export const SURGE_MIN_BASELINE_DAYS = 10;
export const SURGE_EXCESS_T = 2;

// Who may interrupt the user. An unproven configuration graduates only by
// beating the same-window market in its called direction (day-clustered
// t >= 2 over >= 30 casts and >= 10 days). A proven one keeps notifying
// until its live record says it trails the market (t <= -2), then goes quiet.
export function surgeNotifyGate(cfg, excess) {
  const pct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;
  const enough = excess && excess.casts >= SURGE_MIN_BASELINE_CASTS && excess.days >= SURGE_MIN_BASELINE_DAYS
    && Number.isFinite(excess.t);
  const record = enough ? `${pct(excess.meanExcessPct)} vs the same-window market, averaged by day (t=${excess.t.toFixed(2)}, ${excess.days} days, ${excess.casts} casts, each counted at most ±${SURGE_EXCESS_CAP_PCT}%)` : null;
  if (cfg.proven) {
    if (enough && excess.t <= -SURGE_EXCESS_T) return { allowed: false, why: `demoted: proven at discovery, but live it trails the market: ${record}` };
    return { allowed: true, why: enough ? `proven at discovery; live: ${record}`
      : `proven at discovery (significant and consistent across both chronological halves); live market comparison still accumulating (${excess?.casts || 0}/${SURGE_MIN_BASELINE_CASTS} casts, ${excess?.days || 0}/${SURGE_MIN_BASELINE_DAYS} days)` };
  }
  if (!enough) {
    return { allowed: false, why: `still proving itself against the market: ${excess?.casts || 0}/${SURGE_MIN_BASELINE_CASTS} casts, ${excess?.days || 0}/${SURGE_MIN_BASELINE_DAYS} days` };
  }
  if (excess.meanExcessPct > 0 && excess.t >= SURGE_EXCESS_T) return { allowed: true, why: `graduated: beats the market ${record}` };
  return { allowed: false, why: `does not beat the market: ${record}` };
}

// --------------------- RETROSPECTIVE / MISS ANALYSIS -------------------------
// User-requested 2026-08-31, from a specific observation: "arb and a couple
// of cryptos jumped in the past couple of hours, examine that to figure out
// what you missed so we can catch it with them or other coins next time."
// The generalisation asked for alongside it is the important half — that
// this examination should happen automatically, every day, as a permanent
// part of the module rather than as a thing someone does by hand after
// noticing a move.
//
// The functions below are the pure, testable core of that; the job that
// calls them and writes their output to D1 is scripts/retrospective.mjs.

// The earliest hour at which a move was DETECTABLE, which is a different
// and much more useful question than the hour the move happened.
//
// Given hourly bars (Binance global — see binanceGlobalKlines) and the
// index at which the move is considered to have run, this walks BACKWARD
// looking for the first bar where quote volume had already lifted clear of
// its own trailing baseline. That bar is the entry the engine should have
// been able to find; everything after it is hindsight.
//
// Quote volume, not base volume, and a MEDIAN baseline rather than a mean:
// on the ARB bars this was built against, the mean baseline is dragged up
// by the surge bars themselves the moment the window overlaps them at all,
// which understates the surge exactly when it matters most.
export function earliestDetectableSurge(bars, { baselineHours = 48, minRatio = 2.5, minTrades = 1.5, fromIndex = 0 } = {}) {
  if (!Array.isArray(bars) || bars.length < baselineHours + 4) return null;
  let first = null;
  for (let i = Math.max(baselineHours, fromIndex); i < bars.length; i++) {
    const window = bars.slice(Math.max(0, i - baselineHours), i);
    const qv = window.map((b) => b.quoteVolume).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    const tr = window.map((b) => b.trades).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    if (qv.length < baselineHours * 0.5) continue;
    const medQv = qv[Math.floor(qv.length / 2)];
    const medTr = tr.length ? tr[Math.floor(tr.length / 2)] : null;
    const bar = bars[i];
    if (!medQv || !Number.isFinite(bar.quoteVolume)) continue;
    const ratio = bar.quoteVolume / medQv;
    const tradeRatio = medTr && Number.isFinite(bar.trades) ? bar.trades / medTr : null;
    // Both volume AND participation, where participation is available. A
    // single large print from one counterparty lifts quote volume without
    // lifting the trade count, and that is noise, not a crowd arriving.
    if (ratio < minRatio) continue;
    if (tradeRatio != null && tradeRatio < minTrades) continue;
    // Direction has to agree too: a volume surge into a falling bar is a
    // liquidation, not the start of the move this is trying to catch.
    if (!(bar.close > bar.open)) continue;
    first = { index: i, at: bar.openTime, close: bar.close, ratio, tradeRatio, baselineQuoteVolume: medQv };
    break;
  }
  return first;
}

// Locate the actual episode before asking anything about it. Without
// this step the surge search is close to meaningless: over a 200-hour
// window essentially every liquid asset has SOME hour at 3x its trailing
// median, so "the first surge in the series" fires on BTC and ETH just as
// readily as on ARB. Confirmed while building this — the unanchored
// version put ARB's entry on 08-26 at 0.0928, five days and a -10.5%
// drawdown before the move that actually happened.
//
// So: find the largest trough-to-peak run in the recent window first, and
// only then look for the surge that preceded THAT run.
export function findMoveEpisode(bars, {
  windowHours = 72, minGainPct = 8, windowStartAt = null, windowEndAt = null
} = {}) {
  if (!Array.isArray(bars) || bars.length < 12) return null;
  const hasExplicitWindow = windowStartAt != null || windowEndAt != null;
  const startMs = windowStartAt == null ? null : new Date(windowStartAt).getTime();
  const endMs = windowEndAt == null ? null : new Date(windowEndAt).getTime();
  if ((windowStartAt != null && !Number.isFinite(startMs))
    || (windowEndAt != null && !Number.isFinite(endMs))
    || (startMs != null && endMs != null && !(startMs < endMs))) return null;
  const eligible = hasExplicitWindow
    ? bars.map((bar, index) => ({ bar, index, at: new Date(bar && bar.openTime).getTime() }))
      .filter(({ at }) => Number.isFinite(at)
        && (startMs == null || at >= startMs) && (endMs == null || at <= endMs))
    : bars.slice(-windowHours).map((bar, offset) => ({
      bar, index: bars.length - Math.min(windowHours, bars.length) + offset
    }));
  if (eligible.length < 2) return null;
  let best = null;
  // Running minimum, so this is one pass rather than the obvious O(n^2)
  // pair scan — the trough for any peak is just the lowest low before it.
  let troughIdx = 0;
  for (let i = 1; i < eligible.length; i++) {
    if (eligible[i].bar.low < eligible[troughIdx].bar.low) troughIdx = i;
    const gain = ((eligible[i].bar.high / eligible[troughIdx].bar.low) - 1) * 100;
    if (gain >= minGainPct && (!best || gain > best.gainPct)) {
      best = { gainPct: gain, startIdx: troughIdx, peakIdx: i };
    }
  }
  if (!best) return null;
  const start = eligible[best.startIdx], peak = eligible[best.peakIdx];
  return {
    startIndex: start.index,
    peakIndex: peak.index,
    windowEndIndex: eligible[eligible.length - 1].index,
    startAt: start.bar.openTime,
    peakAt: peak.bar.openTime,
    troughPrice: start.bar.low,
    peakPrice: peak.bar.high,
    gainPct: best.gainPct
  };
}

// What the episode looked like, and — the number that actually settles
// whether a miss mattered — how much of it was still on the table at the
// moment it first became detectable.
//
// The surge search is bounded to `preHours` before the episode's own
// start, so what comes back is the tell for THIS move rather than some
// unrelated busy hour days earlier.
// `moveDir` is required and not defaulted, deliberately. Caught while
// dry-running the retrospective against live data: PROM had fallen 16%
// over the day, and this function — which only knows how to look for
// upward episodes — dutifully found the bull trap that preceded the drop
// (a 19.3x volume surge into a rising bar, then -22.1%) and reported it
// as a detectable long. Plausible-looking, and exactly backwards.
//
// The honest fix is to admit the asymmetry rather than paper over it: a
// downside tell is not the mirror image of an upside one (distribution
// shows up as volume into FALLING bars, often without the participation
// spike that marks a bid arriving), so rather than pretend one function
// covers both, downside episodes return detected:false with a stated
// reason and are counted separately. Better an acknowledged gap in the
// ledger than a confident wrong entry in it.
export function describeMissedMove(bars, {
  preHours = 12, moveDir = 1, windowStartAt = null, windowEndAt = null
} = {}) {
  if (moveDir !== 1) return { detected: false, reason: 'downside-analysis-not-implemented', episodeGainPct: null };
  const ep = findMoveEpisode(bars, { windowStartAt, windowEndAt });
  if (!ep) return null;
  const from = Math.max(0, ep.startIndex - preHours);
  // +1 so a move that ignites on its own surge bar (the common case: ARB's
  // 17:00 bar was both the volume spike and a +7.3% close) still resolves.
  const searchable = bars.slice(0, Math.min(bars.length, ep.peakIndex + 1));
  const surge = earliestDetectableSurge(searchable, { fromIndex: from });
  const alertBar = earliestAlertBar(searchable, { fromIndex: from });
  const entryIdx = surge ? surge.index : ep.startIndex;
  const entry = bars[entryIdx];
  const peak = bars[ep.peakIndex];
  const last = bars[ep.windowEndIndex ?? (bars.length - 1)];
  let trough = entry;
  for (let i = entryIdx; i <= ep.peakIndex; i++) if (bars[i].low < trough.low) trough = bars[i];
  return {
    episodeGainPct: ep.gainPct,
    episodeStartAt: ep.startAt,
    // Null surge is itself a finding, not a failure: it means the move
    // arrived with no volume warning at all, which is the one cause no
    // amount of engine tuning can fix. Recorded as such rather than
    // silently dropped.
    detected: !!surge,
    detectableAt: surge ? surge.at : ep.startAt,
    detectablePrice: entry.close,
    surgeRatio: surge ? surge.ratio : null,
    tradeRatio: surge ? surge.tradeRatio : null,
    peakAt: peak.openTime,
    peakPrice: peak.high,
    gainToPeakPct: ((peak.high / entry.close) - 1) * 100,
    gainToLastPct: ((last.close / entry.close) - 1) * 100,
    maxDrawdownPct: ((trough.low / entry.close) - 1) * 100,
    leadHours: (new Date(peak.openTime) - new Date(surge ? surge.at : ep.startAt)) / 3600000,
    // The early-move watch's bar (scripts/move-watch.mjs, lab E050): 5x volume on an hour that moved 5%+ either way.
    alertBarAt: alertBar ? alertBar.at : null,
    alertBarRatio: alertBar ? alertBar.ratio : null,
    alertBarMovePct: alertBar ? alertBar.movePct : null,
    alertBarLeadHours: alertBar ? (new Date(peak.openTime) - new Date(alertBar.at)) / 3600000 : null
  };
}

// The first hour, from `fromIndex` on, that met the early-move watch's bar: quote volume 5x the median of the previous
// 48 hours (zero-volume hours left out, 24 needed) and an open-to-close move of 5% or more either way. Lab E050: in
// 2025-26 such hours were followed by a 12%+ move within 48 hours 69% of the time (ordinary hour 28%), about as often
// down as up. Null when no hour did, which is the common case: about 3 in 10 big moves had one beforehand.
export function earliestAlertBar(bars, { baselineHours = 48, minBaseline = 24, minRatio = 5, minMove = 0.05, fromIndex = 0 } = {}) {
  if (!Array.isArray(bars)) return null;
  for (let i = Math.max(1, fromIndex); i < bars.length; i++) {
    const earliest = new Date(bars[i].openTime).getTime() - baselineHours * 3600000;
    const vols = bars.slice(Math.max(0, i - baselineHours), i).filter((b) => new Date(b.openTime).getTime() >= earliest).map((b) => b.quoteVolume).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    if (vols.length < minBaseline) continue;
    const bar = bars[i], mid = Math.floor(vols.length / 2);
    const med = vols.length % 2 ? vols[mid] : (vols[mid - 1] + vols[mid]) / 2;
    if (!Number.isFinite(bar.quoteVolume) || !(bar.open > 0) || !(bar.close > 0)) continue;
    const ratio = bar.quoteVolume / med, move = bar.close / bar.open - 1;
    if (ratio >= minRatio && Math.abs(move) >= minMove) return { index: i, at: bar.openTime, ratio, movePct: move * 100 };
  }
  return null;
}

// Why a mover was missed. Deliberately a small, closed vocabulary rather
// than free text, because the whole point of recording it is to be able to
// count causes over time and see which one dominates — a pile of prose
// cannot be aggregated, and the aggregate is what tells the engine what to
// fix next.
//
//   out-of-universe     absent from the exact pre-window scored universe
//   filtered-out        legacy classification retained for old rows/tests
//   unranked            scored, but never reached a board
//   withheld            surfaced, but the evidence gate removed direction
//   conflicted          both directions were simultaneously published
//   wrong-side          scored, and put on the OPPOSITE board — the worst
//                       kind, since the engine had an opinion and it was
//                       backwards
//   late                on the right board, but only after the move had
//                       substantially run
//   caught              on the right board before the move ran
export const MISS_CAUSES = ['out-of-universe', 'filtered-out', 'unranked', 'withheld', 'conflicted', 'wrong-side', 'late', 'caught'];

export function classifyMiss({
  inUniverse, onBoard, boardSide, boardDirections, withheld,
  moveDir, scoredAt, detectableAt, passedFloors
}) {
  if (!inUniverse) return passedFloors === false ? 'filtered-out' : 'out-of-universe';
  if (withheld) return 'withheld';
  const directions = [...new Set((boardDirections || [])
    .map(Number).filter((direction) => direction === 1 || direction === -1))];
  if (directions.length > 1) return 'conflicted';
  if (directions.length === 1) {
    boardSide = directions[0];
    onBoard = true;
  }
  if (!onBoard) return 'unranked';
  if (boardSide && moveDir && boardSide !== moveDir) return 'wrong-side';
  if (scoredAt && detectableAt && new Date(scoredAt) > new Date(detectableAt)) return 'late';
  return 'caught';
}

// Forward % return from each bar's close to the close `horizonDays` bars
// later — bar-index-based (this archive already stores one row per real
// trading/calendar day, no weekend/holiday gaps to bridge). Returns
// { [date]: { [horizonDays]: pct } }.
export function forwardReturns(bars, horizonsDays = [1, 5]) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const out = {};
  for (let i = 0; i < sorted.length; i++) {
    const entry = {};
    for (const h of horizonsDays) {
      const future = sorted[i + h];
      if (!future || !sorted[i].close) continue;
      entry[h] = ((future.close / sorted[i].close) - 1) * 100;
    }
    if (Object.keys(entry).length) out[sorted[i].date] = entry;
  }
  return out;
}

// Splits a list of dates at the chronological midpoint — the train/test
// re-check every correlation-research hypothesis must independently clear
// before counting as a validated finding: a candidate that clears the
// pooled significance bar but doesn't hold up with the same sign in BOTH
// halves of history separately is much more likely a fluke of this
// specific historical window than a real, durable effect.
export function chronologicalHalfSplit(dates) {
  const sorted = [...new Set(dates)].sort();
  const mid = Math.floor(sorted.length / 2);
  return { firstHalf: new Set(sorted.slice(0, mid)), secondHalf: new Set(sorted.slice(mid)) };
}

// Finds every historical episode where this asset moved at least
// thresholdPct% within windowDays days, either direction — the "≥20% in a
// week or less" pattern behind correlation-research.mjs's consolidation-
// then-breakout study. Detection point is the FIRST day a trailing
// windowDays return crosses the threshold; cooldownDays then suppresses
// re-detecting the same underlying move as it keeps extending (a real
// multi-week breakout would otherwise get counted dozens of times, once
// per day it stays past the threshold — the same "don't double-count one
// underlying event" discipline evaluateMatured's seenMoves and
// walkSrLevels' broken-cluster retirement already use). Also walks forward
// up to maxForwardDays to find the actual peak/trough — the fuller move,
// not just the triggering windowDays slice — and how many days it took,
// the real magnitude/duration behind "how far do these usually go and how
// long do they take." `startIdx`/`detectedIdx` are the bar-array indices
// (not just dates), so a caller can slice bars[0:startIdx] to look at
// exactly what preceded this episode with no lookahead.
export function detectMoveEpisodes(bars, thresholdPct = 20, windowDays = 7, cooldownDays = 21, maxForwardDays = 30) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const episodes = [];
  let cooldownUntil = -1;
  for (let i = windowDays; i < sorted.length; i++) {
    if (i <= cooldownUntil) continue;
    const startClose = sorted[i - windowDays].close;
    const nowClose = sorted[i].close;
    if (!startClose || !nowClose) continue;
    const ret = ((nowClose / startClose) - 1) * 100;
    if (Math.abs(ret) < thresholdPct) continue;

    const dir = ret > 0 ? 1 : -1;
    let extremeIdx = i, extremeClose = nowClose;
    for (let j = i + 1; j < Math.min(sorted.length, i + maxForwardDays); j++) {
      const c = sorted[j].close;
      if (c == null) continue;
      if ((dir === 1 && c > extremeClose) || (dir === -1 && c < extremeClose)) { extremeClose = c; extremeIdx = j; }
    }
    episodes.push({
      startIdx: i - windowDays, startDate: sorted[i - windowDays].date,
      detectedIdx: i, detectedDate: sorted[i].date,
      dir, triggerPct: ret,
      fullMovePct: ((extremeClose / startClose) - 1) * 100,
      daysToExtreme: extremeIdx - i,
      extremeDate: sorted[extremeIdx].date
    });
    cooldownUntil = Math.max(extremeIdx, i + cooldownDays);
  }
  return episodes;
}

// Filters a symbol's own detectMoveEpisodes() output down to the ones
// that were preceded by an extended run in the OPPOSITE direction — "dipped
// suddenly after days of continuous rising" (user-requested, grounded in
// the real 2026-08-22 case: BTC/ETH/SOL/XRP/XLM/HBAR all hit fresh highs
// then pulled back 3-11% intraday after the 08-20/21 rally, while still
// net-positive for the day). A plain detectMoveEpisodes() bearish episode
// doesn't tell you whether it followed a rally or just more of the same
// downtrend — this adds that precondition, plus the piece
// detectMoveEpisodes doesn't measure at all: what happens AFTER the
// episode's own extreme. If price later reclaims the pre-episode level,
// this was an outlier/blip within a rally that resumed; if it doesn't
// within reclaimWindowDays, that's the operational definition of a
// genuine pivot used here. This is the direct answer to "when are they
// outliers and when can we know the market/asset is pivoting."
// bars: full sorted [{date, close}] history for one symbol. episodes:
// that same symbol's own detectMoveEpisodes() output (whatever extra
// fields the caller already attached, e.g. symbol/assetClass, pass
// through unchanged via spread).
export function detectExhaustionReversals(bars, episodes, priorRunLookbackDays = 10, priorRunThresholdPct = 12, reclaimWindowDays = 30) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const out = [];
  for (const e of episodes) {
    const priorIdx = e.startIdx - priorRunLookbackDays;
    if (priorIdx < 0) continue;
    const priorClose = sorted[priorIdx].close;
    const startClose = sorted[e.startIdx].close;
    if (!priorClose || !startClose) continue;
    const priorRunPct = ((startClose / priorClose) - 1) * 100;
    // Bearish episode (dip) must be preceded by a prior RISE; bullish
    // episode (spike) must be preceded by a prior DECLINE (a capitulation
    // bounce) — the opposite-direction precondition is what makes this
    // "exhaustion" rather than plain momentum/continuation, which
    // detectMoveEpisodes on its own doesn't distinguish.
    const qualifies = e.dir === -1 ? priorRunPct >= priorRunThresholdPct : priorRunPct <= -priorRunThresholdPct;
    if (!qualifies) continue;

    const extremeIdx = e.detectedIdx + e.daysToExtreme;
    let reclaimedIdx = null;
    for (let j = extremeIdx + 1; j < Math.min(sorted.length, extremeIdx + reclaimWindowDays); j++) {
      const c = sorted[j].close;
      if (c == null) continue;
      if ((e.dir === -1 && c >= startClose) || (e.dir === 1 && c <= startClose)) { reclaimedIdx = j; break; }
    }
    out.push({
      ...e,
      priorRunPct,
      outcome: reclaimedIdx != null ? 'reclaimed' : 'held',
      daysToReclaim: reclaimedIdx != null ? (reclaimedIdx - extremeIdx) : null
    });
  }
  return out;
}

// Finds every historical "bottomed, then went on a sustained multi-month/
// year moonshot" episode in one symbol's own history — user-requested
// 2026-08-24, grounded in a real, extreme, currently-unfolding case:
// ZEC's real archived low was $18.29 on 2024-07-05; as of 2026-08-23 it's
// $786.42, a confirmed 43x, still accelerating (+60% in the week before
// that last read alone). A different question from detectMoveEpisodes
// (fast, ≤7-day moves) or detectExhaustionReversals (days-to-weeks
// reversal-after-a-run) — this is deliberately long-horizon and large-
// magnitude: a genuine, isolated trough (the lowest close within
// troughWindowDays on EITHER side — not just any daily dip) that
// eventually multiplies by at least minMultiple within maxForwardDays.
// cooldownDays after the eventual peak stops one long bottoming-and-
// rallying process from being counted many times over as price
// oscillates near its own trough before the real move starts, same
// double-counting concern detectMoveEpisodes' own cooldown already
// guards against. Returns each found episode's trough and eventual
// crossing/peak — the raw material correlation-research.mjs uses to ask
// what, if anything, was different about conditions BEFORE the trough
// in cases that went on to multiply vs. troughs that didn't.
export function detectBottomThenMoonshot(bars, troughWindowDays = 90, minMultiple = 10, maxForwardDays = 1095, cooldownDays = 180) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const n = sorted.length;
  const episodes = [];
  let cooldownUntil = -1;
  for (let i = 0; i < n; i++) {
    if (i <= cooldownUntil) continue;
    const troughClose = sorted[i].close;
    if (troughClose == null || troughClose <= 0) continue;

    let isMin = true;
    const lo = Math.max(0, i - troughWindowDays), hi = Math.min(n - 1, i + troughWindowDays);
    for (let j = lo; j <= hi; j++) {
      if (j === i) continue;
      if (sorted[j].close != null && sorted[j].close < troughClose) { isMin = false; break; }
    }
    if (!isMin) continue;

    // Walk forward tracking the running peak — but if a NEW, DEEPER low
    // appears before the target multiple is ever reached, this candidate
    // wasn't really "the" trough, just an early stop on a longer, grinding
    // decline (real case found live testing this against ZEC: an isolated
    // local min in Nov 2022 — genuinely the FTX-crash-era bottom at the
    // time — got superseded by an even deeper low 20 months later in July
    // 2024, which is where the real 40x+ move actually launched from).
    // Neither recording an episode nor setting a cooldown here lets the
    // loop continue naturally and pick up that deeper point as its own
    // candidate once i reaches it.
    let firstCrossIdx = -1, peakIdx = i, peakClose = troughClose, deeperLowFound = false;
    for (let j = i + 1; j < Math.min(n, i + maxForwardDays); j++) {
      const c = sorted[j].close;
      if (c == null) continue;
      if (c < troughClose) { deeperLowFound = true; break; }
      if (c > peakClose) { peakClose = c; peakIdx = j; }
      if (firstCrossIdx === -1 && c / troughClose >= minMultiple) firstCrossIdx = j;
    }
    if (deeperLowFound || firstCrossIdx === -1) continue; // not the real trough, or never reached minMultiple within the horizon

    episodes.push({
      troughIdx: i, troughDate: sorted[i].date, troughClose,
      firstCrossIdx, firstCrossDate: sorted[firstCrossIdx].date, daysToMultiple: firstCrossIdx - i,
      peakIdx, peakDate: sorted[peakIdx].date, peakClose, peakMultiple: peakClose / troughClose
    });
    cooldownUntil = Math.max(peakIdx, i + cooldownDays);
  }
  return episodes;
}

// The LIVE counterpart to detectBottomThenMoonshot, for the "long-term
// potential" category (user-requested 2026-08-24). That function is
// necessarily retrospective — confirming a trough needs troughWindowDays
// of FUTURE price action on both sides, which a still-unfolding low
// doesn't have yet. This instead asks "is this asset CURRENTLY sitting
// near a fresh multi-month/year low that hasn't been undercut in a
// while" — the honest, forward-looking version of the same question,
// with no claim about which specific candidates will actually go on to
// multiply. Real research against this project's own archived history
// (correlation-research.mjs, 2026-08-24) found the base rate for a
// genuine isolated trough — 38% went on to >=10x within ~3 years — but
// found NONE of drawdown-depth, pre-trough volatility compression, or
// market-wide coincidence reliably distinguish which specific troughs
// succeed (the coincidence test actually ran backwards: moonshot troughs
// were LESS commonly part of a crowded, market-wide bottom than ordinary
// ones, not more). So this deliberately does not try to rank or filter
// candidates by any of those — there's no validated basis to. Purely
// descriptive: the historical base rate is the only number this, or
// anything built on it, should ever claim. Not financial advice.
export function detectPossibleLongTermBottom(bars, lookbackDays = 365, minDaysSinceLow = 30, nearLowPct = 30) {
  const sorted = bars.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const n = sorted.length;
  if (n < lookbackDays) return null;
  const window = sorted.slice(n - lookbackDays);
  let lowIdx = 0, lowClose = window[0].close;
  for (let i = 1; i < window.length; i++) {
    if (window[i].close != null && window[i].close < lowClose) { lowClose = window[i].close; lowIdx = i; }
  }
  const current = window[window.length - 1].close;
  if (current == null || lowClose == null || lowClose <= 0) return null;
  const daysSinceLow = window.length - 1 - lowIdx;
  const pctAboveLow = ((current / lowClose) - 1) * 100;
  if (daysSinceLow < minDaysSinceLow || pctAboveLow > nearLowPct) return null;
  let highClose = lowClose;
  for (const b of window) if (b.close != null && b.close > highClose) highClose = b.close;
  // A series that never moved has no fall to bottom from. Found live
  // 2026-09-23: XCN's Yahoo feed had printed one price for a year, so its
  // "low" was 251 days old with the price still on it, and it ranked 10th.
  // No traded stock or coin spends a year inside a 5% range; pegs and dead
  // feeds do.
  if (highClose / lowClose < 1.05) return null;
  // drawdownPct: how far the low sits below the window's highest close --
  // the "depth" half of rankLongTermCandidates.
  return { lowClose, lowDate: window[lowIdx].date, daysSinceLow, currentClose: current, pctAboveLow,
    highClose, drawdownPct: (lowClose / highClose - 1) * 100 };
}

// The boards list at most this many candidates per asset class
// (user-requested 2026-09-23: "limit it to a maximum of 20 ... rank them and
// choose the best 20").
export const LONG_TERM_POTENTIAL_MAX = 20;

// Rank candidates by the mean of two percentiles within their class: how
// deep the fall from the 52-week high was, and how long the low has held.
// Chosen on the archive (2016-2025, monthly, top 20 vs all candidates, median
// forward return) as the ONLY criterion positive in all eight half-periods
// -- stocks and crypto, 6 and 12 months, early and late: stocks +2.1% (6m)
// and +2.7% (12m), crypto +3.7% and +1.3%. Depth alone was larger for stocks
// but flipped sign for crypto at 12 months; nothing cleared a corrected
// significance bar, and the archive holds only survivors. It is how 20 are
// chosen, not a forecast that they will recover.
export function rankLongTermCandidates(candidates, max = LONG_TERM_POTENTIAL_MAX) {
  const pct = (key, sign) => {
    const values = candidates.map(c => c.status?.[key]).filter(Number.isFinite).map(v => sign * v).sort((a, b) => a - b);
    return c => {
      const v = c.status?.[key];
      if (!Number.isFinite(v) || !values.length) return null;
      let k = 0;
      while (k < values.length && values[k] <= sign * v) k++;
      return k / values.length;
    };
  };
  const depth = pct('drawdownPct', -1), base = pct('daysSinceLow', 1);
  return candidates
    .map(c => {
      const parts = [depth(c), base(c)].filter(v => v != null);
      return { ...c, rankScore: parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0 };
    })
    .sort((a, b) => (b.rankScore - a.rankScore)
      || ((a.status?.drawdownPct ?? 0) - (b.status?.drawdownPct ?? 0))
      || String(a.symbol).localeCompare(String(b.symbol)))
    .slice(0, max)
    .map((c, i) => ({ ...c, rank: i + 1 }));
}

// The level change over lookbackDays index-positions, ending at the latest
// bar on or before targetDate — used by correlation-research.mjs to ask
// "how much did this yield series move in the N trading days before this
// crypto episode started." Index-based, not calendar-day-based, so a
// 5-day-a-week series (Treasury yields, weekends/holidays) is handled
// correctly without special-casing gaps — the same reasoning
// detectMoveEpisodes' own windowDays already relies on for a series with
// its own natural cadence. Returns the raw level difference (e.g. yield
// percentage points), not a % return — the economically meaningful unit
// for something like a Treasury yield, where "4.5% -> 4.3%" is a "-0.2"
// move, not a "-4.4% return." `sortedBars`: [{date, close}], ascending.
export function levelChangeBefore(sortedBars, targetDate, lookbackDays) {
  if (!sortedBars || !sortedBars.length) return null;
  let idx = -1;
  for (let i = sortedBars.length - 1; i >= 0; i--) {
    if (sortedBars[i].date <= targetDate) { idx = i; break; }
  }
  if (idx < lookbackDays) return null;
  const now = sortedBars[idx].close, then = sortedBars[idx - lookbackDays].close;
  return (now == null || then == null) ? null : now - then;
}

// Cross-sectional utility/community "quality" score (user-requested "spot
// crypto with the most useful utility and community") — percentile rank
// against every other tracked asset with data that day, not an absolute
// number: raw GitHub/community counts are wildly different scales per
// project, and coverage is genuinely uneven (loadQualityData's own docs,
// reliability.mjs — many coins have no linked GitHub repo on CoinGecko at
// all, confirmed live). Deliberately informational only, never a
// directional vote — a coin can have excellent fundamentals and still
// chop sideways short-term, so this never touches confluence()'s score,
// the same discipline the earningsrisk technique already uses for a
// different kind of non-directional flag. `basis` is how many of the 4
// metrics actually contributed for this symbol, so a thin single-metric
// score can be shown differently from a well-rounded one.
export function computeQualityScores(qualityData) {
  const metrics = ['githubCommits4w', 'githubPrContributors', 'communityReach', 'watchlistUsers'];
  const sorted = {};
  for (const metric of metrics) {
    sorted[metric] = Object.values(qualityData).map((q) => q[metric]).filter((v) => v != null).sort((a, b) => a - b);
  }
  const out = {};
  for (const [symbol, q] of Object.entries(qualityData)) {
    const percentiles = [];
    for (const metric of metrics) {
      if (q[metric] == null || sorted[metric].length < 10) continue; // too few peers with this metric yet to rank meaningfully
      percentiles.push(percentileRank(sorted[metric], q[metric]));
    }
    if (percentiles.length) {
      out[symbol] = { score: Math.round((percentiles.reduce((a, b) => a + b, 0) / percentiles.length) * 100), basis: percentiles.length };
    }
  }
  return out;
}

// Detects sustained multi-month outperformance vs a benchmark — the "new
// entrant rotates into relevance" pattern (Solana's 2020-21 rise; the
// question behind whether Hyperliquid is doing the same now, user-
// requested 2026-08-21). Deliberately NOT "did this asset pump this
// week" — detectMoveEpisodes/srbreak/accum already cover that — this
// wants PERSISTENCE: the asset's own trailing-windowDays relative return
// vs the benchmark has stayed at or above thresholdPct at
// minConsecutiveChecks separate checkpoints in a row, spaced stepDays
// apart, not just touched it once. `assetBars`/`benchmarkBars`:
// [{date, close}], any order. Returns every such streak found (a symbol
// can rotate more than once across its history), each with when it
// started, how many checkpoints it held, and the peak relative strength
// reached — the real magnitude/duration behind "is this a genuine
// rotation, and how strong."
export function detectOutperformanceRotation(assetBars, benchmarkBars, windowDays = 90, thresholdPct = 50, stepDays = 30, minConsecutiveChecks = 3) {
  const assetSorted = assetBars.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const benchByDate = {};
  for (const b of benchmarkBars) benchByDate[b.date] = b.close;
  const benchDates = Object.keys(benchByDate).sort();

  const nearestBenchClose = (targetDate) => {
    let lo = 0, hi = benchDates.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (benchDates[mid] < targetDate) lo = mid + 1; else hi = mid; }
    const idx = (lo < benchDates.length && benchDates[lo] === targetDate) ? lo : lo - 1;
    return idx >= 0 ? benchByDate[benchDates[idx]] : null;
  };

  const rotations = [];
  let streak = null; // { startIdx, startDate, checkpoints, peakRel }
  for (let i = windowDays; i < assetSorted.length; i += stepDays) {
    const now = assetSorted[i], then = assetSorted[i - windowDays];
    if (!now.close || !then.close) continue;
    const assetRet = ((now.close / then.close) - 1) * 100;
    const benchNow = nearestBenchClose(now.date), benchThen = nearestBenchClose(then.date);
    if (benchNow == null || benchThen == null || !benchThen) continue;
    const benchRet = ((benchNow / benchThen) - 1) * 100;
    const rel = assetRet - benchRet;

    if (rel >= thresholdPct) {
      if (!streak) streak = { startIdx: i, startDate: now.date, checkpoints: 0, peakRel: -Infinity };
      streak.checkpoints++;
      streak.peakRel = Math.max(streak.peakRel, rel);
      streak.endDate = now.date;
    } else {
      if (streak && streak.checkpoints >= minConsecutiveChecks) rotations.push(streak);
      streak = null;
    }
  }
  if (streak && streak.checkpoints >= minConsecutiveChecks) rotations.push(streak);
  return rotations;
}

// Buckets each bar's forward return by that DAY's Fear & Greed reading,
// using the same >=75/<=25 "extreme" thresholds the live `sentiment`
// technique already acts on (evaluateTechniques, marketContext.fearGreed)
// — not new arbitrary cutoffs. `sentimentByDate` is a plain {date: value}
// map (alternative.me's daily fear_greed_altme reading). Returns
// {[horizonDays]: {low: [{date,value}], high: [{date,value}], normal: [{date,value}]}}
// for the caller to pool across symbols and hand to twoSampleZTest — same
// pooled-not-per-symbol discipline as every other correlation-research
// hypothesis here.
export function sentimentExtremeForwardReturns(bars, sentimentByDate, horizonsDays = [1, 5]) {
  const fwd = forwardReturns(bars, horizonsDays);
  const out = Object.fromEntries(horizonsDays.map((h) => [h, { low: [], high: [], normal: [] }]));
  for (const bar of bars) {
    const fg = sentimentByDate[bar.date];
    if (fg == null) continue;
    const entry = fwd[bar.date];
    if (!entry) continue;
    const bucket = fg <= 25 ? 'low' : fg >= 75 ? 'high' : 'normal';
    for (const h of horizonsDays) {
      if (entry[h] == null) continue;
      out[h][bucket].push({ date: bar.date, value: entry[h] });
    }
  }
  return out;
}

// Does this asset's own price history contain a period that behaved like
// its last `windowDays`, roughly one or more "years" (cycleLength bars —
// 365 for continuously-traded crypto, ~252 trading days for equities) ago?
// If so, what happened in the `forwardDays` right after that analog period
// is a genuine, data-grounded forward hint, distinct from anything the
// other techniques compute — most assets are too young to have any
// candidate years at all (returns null, not a guess), and a real 5-6 year
// history is really only common for the oldest large-caps (BTC, ETH,
// long-listed equities). Uses the exact same correlation math as
// correlationWithBenchmark, just against the asset's own past instead of a
// different asset, and requires a real resemblance (|corr| >= 0.5) before
// it counts at all — with only a handful of candidate years to compare
// against, a looser bar would just be fitting noise.
export function seasonalAnalog(closes, cycleLength, windowDays = 90, forwardDays = 7, maxCycles = 6) {
  if (!closes || closes.length < cycleLength + windowDays + forwardDays) return null;
  const currentWindow = closes.slice(-windowDays);
  let best = null;
  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    const anchor = closes.length - cycle * cycleLength; // "cycle years ago" from now, in bars
    const start = anchor - windowDays;
    const forwardEnd = anchor + forwardDays;
    if (start < 0 || forwardEnd > closes.length) continue;
    const pastWindow = closes.slice(start, anchor);
    if (pastWindow.length < windowDays || !closes[anchor]) continue;
    const corr = correlationWithBenchmark(currentWindow, pastWindow, windowDays - 1);
    if (corr == null) continue;
    if (!best || Math.abs(corr) > Math.abs(best.corr)) {
      const forwardReturnPct = ((closes[forwardEnd] / closes[anchor]) - 1) * 100;
      best = { cycle, corr, forwardReturnPct };
    }
  }
  if (!best || Math.abs(best.corr) < 0.5) return null;
  const dir = best.forwardReturnPct > 0.5 ? 1 : best.forwardReturnPct < -0.5 ? -1 : 0;
  return { cycle: best.cycle, corr: best.corr, forwardReturnPct: best.forwardReturnPct, dir };
}

// Surfaces "this asset leans on certain indicators more than others" —
// the best individually-proven technique for this specific asset, once
// one exists with enough of its own matured history to trust (same bar as
// reliabilityMultiplier/horizonEstimate). Returns null, not a guess, until
// then.
export function topIndicator(reliability, symbol, assetClass, baselines) {
  if (!reliability) return null;
  let best = null;
  for (const id of Object.keys(TECHNIQUE_META)) {
    if (TECHNIQUE_META[id].paused) continue;
    const rec = reliability[`${symbol}|${id}`];
    if (!rec || rec.total < MIN_RELIABILITY_SAMPLES) continue;
    const baseline = baselineFor(baselines, assetClass, null, rec);
    const skill = skillOverBaseline(rec.correct, rec.total, baseline);
    if (!skill || !skill.significant || skill.lowerEdge <= 0) continue;
    if (!best || skill.lowerEdge > best.lowerEdge) best = {
      id, accuracy: rec.correct / rec.total, total: rec.total,
      baseline, lowerEdge: skill.lowerEdge
    };
  }
  return best;
}

// Every technique's measured accuracy for one asset — not just the single
// best one topIndicator returns above, the full per-technique picture,
// including the 24h-vs-168h split technique_reliability already tracks per
// (symbol, technique). That split is itself an empirically-measured
// leading/lagging read for THIS specific asset (does RSI resolve faster or
// slower for DOGE than the static TECHNIQUE_META guess assumes?) distinct
// from the hardcoded methodology table — surfaced here rather than only
// used internally by horizonEstimate's blended average. This is drill-down
// detail (see the /api/asset/:symbol route), not something every hourly
// dashboard row needs, so it stays out of the main payload.
export function techniqueBreakdown(reliability, reliabilityByHorizon, symbol) {
  const out = [];
  for (const id of Object.keys(TECHNIQUE_META)) {
    const rec = reliability && reliability[`${symbol}|${id}`];
    if (!rec || rec.total < MIN_RELIABILITY_SAMPLES) continue;
    const byHorizon = {};
    for (const h of [24, 168]) {
      const hr = reliabilityByHorizon && reliabilityByHorizon[h] && reliabilityByHorizon[h][`${symbol}|${id}`];
      if (hr && hr.total >= MIN_RELIABILITY_SAMPLES) byHorizon[h] = { accuracy: hr.correct / hr.total, total: hr.total };
    }
    out.push({
      id, accuracy: rec.accuracy, total: rec.total,
      leading: TECHNIQUE_META[id].leading,
      ...(Object.keys(byHorizon).length ? { byHorizon } : {})
    });
  }
  return out.sort((a, b) => b.accuracy - a.accuracy);
}

// A single track-record score out of 100 for this asset, pooling three
// kinds of matured, falsifiable calls this engine actually makes:
//  - "composite": did price move in the direction the overall confluence
//    score called, by the horizon's end (technique_id 'composite', logged
//    once per asset per run in rankBoards).
//  - "reversal"/"dwell": did the two pivot-style techniques' calls pan
//    out — reused directly from their existing per-technique reliability
//    rows rather than logging a separate synthetic vote, since they
//    already are exactly "this asset is at/near an extreme and about to
//    turn" calls.
//  - range containment: was the realized price actually inside the
//    predicted [low, high] band at maturity (range_reliability, pooled
//    across both horizons by loadRangeReliability).
// Pooled by raw sample count rather than a hand-picked weighting across
// the three (e.g. "40% direction, 30% range, 30% pivot") — an arbitrary
// split would itself be a fabricated-precision choice; treating every
// matured prediction as one equally-weighted vote is the plain, honest
// default. Returns null below MIN_RELIABILITY_SAMPLES pooled outcomes —
// "a reasonable number of predictions" before a score means anything,
// the same bar every other reliability read in this engine uses.
// This previously pooled range containment in with the directional records
// and reported one blended percentage as an asset's "prediction accuracy."
// That was measuring two incomparable things: a range band is BUILT to
// contain the price (it ran 61.2% across the live table, and rises with band
// width), while a directional call sits near its no-skill baseline. Pooling
// them let containment carry the average, which is what produced assets
// showing 95%+ "prediction accuracy" on a directional leaderboard.
//
// The two are now reported separately and the headline is directional skill
// measured against noSkillBaseline, not a raw hit rate. `proven` is the only
// field that should ever gate publication: it requires the Wilson lower bound
// on the accuracy to clear the baseline, so neither a thin lucky streak nor a
// hit rate that merely matches what constant guessing would have achieved can
// present as an edge.
export function assetPredictionScore(symbol, reliability, rangeReliability, assetClass, baselines) {
  const pick = (techniqueId) => {
    const rec = reliability && reliability[`${symbol}|${techniqueId}`];
    return rec && rec.total
      ? { correct: rec.correct, total: rec.total, votes_up: rec.votes_up, votes_down: rec.votes_down }
      : { correct: 0, total: 0, votes_up: 0, votes_down: 0 };
  };
  // Headline skill is the composite call alone. Reversal and dwell are inputs
  // to that same composite and are scored on the same underlying moves; pooling
  // them here counted correlated components as extra predictions. Their own
  // records remain visible in the technique drill-down.
  const directional = ['composite'].map(pick);
  const correct = directional.reduce((a, r) => a + r.correct, 0);
  const total = directional.reduce((a, r) => a + r.total, 0);
  const votesUp = directional.reduce((a, r) => a + (r.votes_up || 0), 0);
  const votesDown = directional.reduce((a, r) => a + (r.votes_down || 0), 0);

  const rangeRec = (rangeReliability && rangeReliability[symbol]) || null;
  const range = rangeRec && rangeRec.total
    ? { containment: Math.round(100 * rangeRec.hits / rangeRec.total), samples: rangeRec.total }
    : null;

  if (total < MIN_RELIABILITY_SAMPLES) return null;

  const dist = assetClass && baselines ? baselines[`${assetClass}|all`] : null;
  const baseline = noSkillBaseline(dist, votesUp, votesDown);
  const skill = skillOverBaseline(correct, total, baseline);

  return {
    score: Math.round(100 * correct / total),
    samples: total,
    baseline: Math.round(100 * baseline),
    edge: skill ? Math.round(1000 * skill.edge) / 10 : null,
    lowerEdge: skill ? Math.round(1000 * skill.lowerEdge) / 10 : null,
    proven: !!(skill && skill.lowerEdge > 0 && skill.significant),
    range
  };
}

// A conservative one-sided Wilson bound prevents a tiny perfect-looking
// history from being presented as an equally certain result. The returned
// value is an evidence-aware lower estimate, not a guaranteed probability.
export function lowerConfidenceBound(correct, total, z = ALERT_CONFIDENCE_Z) {
  if (!Number.isFinite(correct) || !Number.isFinite(total) || !Number.isFinite(z) || total <= 0 || z < 0) return null;
  const n = total;
  const p = clamp(correct / n, 0, 1);
  const zSq = z * z;
  const denominator = 1 + zSq / n;
  const center = p + zSq / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + zSq / (4 * n)) / n);
  return clamp((center - margin) / denominator, 0, 1);
}

// Empirical confidence for THIS current directional call, not the asset's
// whole long-run track record. It combines the score bucket's calibration
// with this asset's own composite-call record at the matching 24h or 168h
// horizon. Detailed calibration is preferred once it has enough evidence:
// asset class, direction, horizon, and score bucket; the legacy pooled curve
// remains a fallback while that cell warms up. Historical range/horizon basis
// and current agreement are gates only, never invented probability inputs.
// Whether a whole asset class has demonstrated directional skill, pooled
// across every direction, horizon and score bucket its composite has been
// scored on. Measured against the class's own no-skill baseline, so "no
// demonstrated edge" means "no better than constant guessing in this class"
// rather than "under 50%".
//
// Live at the time this was written: crypto cleared its baseline decisively
// (+22.6pts at 24h, +15.0pts at 168h) while stocks sat significantly BELOW a
// constant call (-10.2pts at both horizons, n=481). Pooling the two produced a
// 49.8% headline that read as "no edge anywhere" and hid both results.
//
// Nothing here is hardcoded per class: a class is published when its own
// numbers earn it and suppressed when they don't, so stocks re-qualify
// automatically if they start clearing the bar.
export function assetClassSkill(detailedCalibration, baselines, assetClass) {
  if (!detailedCalibration || !assetClass) return null;
  let correct = 0, total = 0, votesUp = 0, votesDown = 0;
  for (const [key, rec] of Object.entries(detailedCalibration)) {
    const [cls, dir] = key.split('|');
    if (cls !== assetClass || !rec || !rec.total) continue;
    correct += rec.correct;
    total += rec.total;
    if (dir === '1') votesUp += rec.total;
    else if (dir === '-1') votesDown += rec.total;
  }
  if (total < CLASS_SKILL_MIN_SAMPLES) return null;
  const dist = baselines ? baselines[`${assetClass}|all`] : null;
  const baseline = noSkillBaseline(dist, votesUp, votesDown);
  // Cross-sectional calls cast in the same market window are correlated. When
  // the loader supplies a count of independent time clusters, use that smaller
  // effective n for uncertainty while retaining the raw hit rate.
  const classMeta = detailedCalibration.__classMeta && detailedCalibration.__classMeta[assetClass];
  const effectiveSamples = classMeta && Number.isFinite(classMeta.independentPeriods)
    ? Math.min(total, classMeta.independentPeriods)
    : total;
  if (effectiveSamples < CLASS_SKILL_MIN_SAMPLES) return null;
  const accuracy = correct / total;
  const skill = skillOverBaseline(accuracy * effectiveSamples, effectiveSamples, baseline);
  if (!skill) return null;
  return {
    ...skill, accuracy, samples: total, effectiveSamples,
    assetClass,
    // Publish only on positive evidence. A class whose lower bound sits at or
    // below its baseline has not shown an edge, and is abstained on rather
    // than shipped with a caveat — the same abstain-rather-than-guess rule the
    // engine already applies to thin per-asset records.
    proven: skill.lowerEdge > 0 && skill.significant
  };
}

// Strips the directional call from a board whose asset class has not
// demonstrated skill, while leaving every descriptive field (price, ranges,
// indicators, track record) intact. Votes are still logged and still scored by
// evaluateMatured, so the class keeps accumulating the evidence it needs to
// re-qualify — abstaining from publishing a call is not the same as stopping
// measurement of it.
export function abstainBoards(boards, skill) {
  if (!boards || (skill && skill.proven)) return boards;
  const note = {
    reason: skill ? 'no-demonstrated-edge' : 'insufficient-evidence',
    measured: skill ? { accuracy: Math.round(1000 * skill.accuracy) / 10, baseline: Math.round(1000 * skill.baseline) / 10, edge: Math.round(1000 * skill.edge) / 10, samples: skill.samples } : null
  };
  const strip = (rows) => (Array.isArray(rows) ? rows.map((r) => (
    r && (r.dir === 1 || r.dir === -1)
      ? { ...r, dir: 0, horizon: null, range: null, abstained: note }
      : r
  )) : rows);
  const out = {};
  for (const [k, v] of Object.entries(boards)) out[k] = strip(v);
  return out;
}

// Even when an asset class is broadly useful, a particular row is not a trade
// call until this exact direction/score/horizon has both calibrated class-level
// evidence and the asset's own independent composite record. This prevents a
// good class aggregate from laundering a cold or weak symbol into a call.
export function gateBoardsBySignalConfidence(boards, assetClass, reliabilityByHorizon, calibration, baselines, rangeReliability) {
  if (!boards) return boards;
  const gate = (rows) => (Array.isArray(rows) ? rows.map((row) => {
    if (!row || !(row.dir === 1 || row.dir === -1)) return row;
    const horizonHours = row.horizon && Number.isFinite(row.horizon.days)
      ? (row.horizon.days <= 4 ? 24 : 168)
      : null;
    const assetRecord = horizonHours != null && reliabilityByHorizon && reliabilityByHorizon[horizonHours]
      ? reliabilityByHorizon[horizonHours][`${assetClass}|${row.symbol}|composite|${row.dir}`]
      : null;
    const rangeRecord = horizonHours != null && rangeReliability
      ? rangeReliability[`${assetClass}|${row.symbol}|${horizonHours}`]
      : null;
    const signal = {
      ...row,
      asset_class: assetClass,
      agree: row.conf && row.conf.agree,
      total: row.conf && row.conf.total
    };
    const confidence = currentSignalConfidence(signal, calibration, assetRecord, baselines, rangeRecord);
    if (!confidence || !confidence.actionable) {
      const measured = confidence ? {
        conservative_win_rate: Math.round(confidence.estimatedWinRate * 1000) / 10,
        baseline: Math.round(confidence.baseline * 1000) / 10,
        edge: Math.round(confidence.edgeOverBaseline * 1000) / 10,
        asset_samples: confidence.assetCompositeRecord && confidence.assetCompositeRecord.samples,
        calibration_samples: confidence.calibration && confidence.calibration.samples
      } : null;
      return {
        ...row,
        dir: 0,
        horizon: null,
        range: null,
        abstained: { reason: 'unproven-current-setup', measured }
      };
    }
    return {
      ...row,
      confidence: {
        conservative_win_rate: confidence.estimatedWinRate,
        raw_win_rate: confidence.rawEstimatedWinRate,
        baseline: confidence.baseline,
        conservative_edge: confidence.edgeOverBaseline,
        agreement: confidence.agreementRatio,
        asset_samples: confidence.assetCompositeRecord.samples,
        asset_effective_samples: confidence.assetCompositeRecord.effectiveSamples,
        calibration_samples: confidence.calibration.samples,
        calibration_effective_samples: confidence.calibration.effectiveSamples,
        calibration_source: confidence.calibration.source,
        asset_record_scope: confidence.assetCompositeRecord.source,
        range_coverage: confidence.rangeCalibration.accuracy,
        range_samples: confidence.rangeCalibration.samples,
        range_effective_samples: confidence.rangeCalibration.effectiveSamples,
        range_nominal_coverage: confidence.rangeCalibration.nominalCoverage,
        range_calibrated: confidence.rangeCalibration.qualified
      }
    };
  }) : rows);
  return Object.fromEntries(Object.entries(boards).map(([key, value]) => [key, gate(value)]));
}

// Last-line publication invariant. The scoring path already performs these
// gates; this sanitizer protects against an old KV payload, a future rendering
// path that bypasses rankBoards, or a partial refactor. It intentionally strips
// only trade-like fields and leaves descriptive measurements available.
export function sanitizePayloadForPublication(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = typeof structuredClone === 'function'
    ? structuredClone(payload)
    : JSON.parse(JSON.stringify(payload));
  const skills = out.classSkill || {};
  for (const [sectionName, assetClass] of [['crypto', 'crypto'], ['stocks', 'stock']]) {
    const section = out[sectionName];
    if (!section || typeof section !== 'object') continue;
    for (const value of Object.values(section)) {
      if (!Array.isArray(value)) continue;
      for (const row of value) {
        if (!row || typeof row !== 'object') continue;
        const exactEvidence = row.confidence
          && row.confidence.calibration_source === 'asset-class-direction-horizon'
          && Number(row.confidence.asset_effective_samples) >= MIN_RELIABILITY_SAMPLES
          && row.confidence.asset_record_scope === 'asset-direction-horizon'
          && Number(row.confidence.calibration_effective_samples) >= DETAILED_CALIBRATION_CONFIDENCE_MIN_SAMPLES
          && row.confidence.range_calibrated === true
          && Number(row.confidence.range_effective_samples) >= RANGE_CALIBRATION_MIN_SAMPLES;
        const authorized = skills[assetClass] && skills[assetClass].proven === true
          && (row.dir === 1 || row.dir === -1)
          && exactEvidence
          && row.horizon && row.horizon.basis === 'historical' && Number.isFinite(row.horizon.days)
          && row.range && row.range.basis === 'historical';
        if (!authorized) {
          row.dir = 0;
          row.horizon = null;
          row.range = null;
          row.confidence = null;
          row.abstained = row.abstained || { reason: 'publication-invariant' };
        }
      }
    }
  }
  // This is a lifetime track-record panel, never a statement about today's
  // setup. Current clocks/bands from the raw universe cannot leak through it.
  if (Array.isArray(out.highAccuracy)) {
    for (const row of out.highAccuracy) {
      if (!row || typeof row !== 'object') continue;
      delete row.dir;
      delete row.side;
      delete row.entry;
      delete row.target;
      delete row.horizon;
      delete row.range;
    }
  }
  if (out.dayRange && typeof out.dayRange === 'object') {
    for (const row of Object.values(out.dayRange)) {
      if (!row || typeof row !== 'object') continue;
      delete row.entry;
      delete row.side;
      delete row.target;
    }
  }
  return out;
}

export function rangeCalibrationEvidence(record) {
  if (!record || !Number.isFinite(record.hits) || !Number.isFinite(record.total)
    || record.total < RANGE_CALIBRATION_MIN_SAMPLES) return null;
  const effectiveSamples = Number.isFinite(record.effectiveSamples)
    ? Math.max(1, Math.min(record.total, record.effectiveSamples))
    : record.total;
  if (effectiveSamples < RANGE_CALIBRATION_MIN_SAMPLES) return null;
  const accuracy = clamp(record.hits / record.total, 0, 1);
  const lowerBound = lowerConfidenceBound(accuracy * effectiveSamples, effectiveSamples);
  const calibrationError = Math.abs(accuracy - RANGE_NOMINAL_COVERAGE);
  // A high containment rate is not automatically good: without a separate
  // sharpness model it can simply mean the interval is too wide to be useful.
  // Require both non-trivial coverage and proximity to the declared 68% band.
  const qualified = lowerBound != null && lowerBound >= 0.50
    && calibrationError <= RANGE_MAX_CALIBRATION_ERROR;
  return {
    accuracy, lowerBound, calibrationError,
    samples: record.total, effectiveSamples,
    nominalCoverage: RANGE_NOMINAL_COVERAGE, qualified
  };
}

export function currentSignalConfidence(signal, calibration, assetCompositeRecord, baselines, rangeRecord) {
  if (!signal || !(signal.dir === 1 || signal.dir === -1) || !Number.isFinite(signal.score)) return null;
  const bucket = scoreBucket(signal.score);
  const horizonHours = signal.horizon && Number.isFinite(signal.horizon.days)
    ? (signal.horizon.days <= 4 ? 24 : 168)
    : null;
  const pooledCalibration = calibration && calibration.pooled ? calibration.pooled : calibration;
  const detailedCalibration = calibration && calibration.detailed;
  const detailedKey = horizonHours != null && signal.asset_class
    ? `${signal.asset_class}|${signal.dir}|${horizonHours}|${bucket}`
    : null;
  const detailed = detailedKey && detailedCalibration && detailedCalibration[detailedKey];
  const pooled = pooledCalibration && pooledCalibration[bucket];
  const calibrationRecord = detailed && detailed.total >= DETAILED_CALIBRATION_CONFIDENCE_MIN_SAMPLES
    ? { ...detailed, source: 'asset-class-direction-horizon' }
    : pooled && pooled.total >= CALIBRATION_CONFIDENCE_MIN_SAMPLES
      ? { ...pooled, source: 'pooled' }
      : null;

  const components = [];
  const addComponent = (record, minSamples, source) => {
    if (!record || !Number.isFinite(record.correct) || !Number.isFinite(record.total) || record.total < minSamples) return null;
    const accuracy = clamp(record.correct / record.total, 0, 1);
    const effectiveSamples = Number.isFinite(record.effectiveSamples)
      ? Math.max(1, Math.min(record.total, record.effectiveSamples))
      : record.total;
    if (effectiveSamples < minSamples) return null;
    const lowerBound = lowerConfidenceBound(accuracy * effectiveSamples, effectiveSamples);
    if (lowerBound == null) return null;
    const component = { accuracy, lowerBound, samples: record.total, effectiveSamples, source };
    components.push(component);
    return component;
  };
  const calibrationComponent = calibrationRecord
    ? addComponent(calibrationRecord, calibrationRecord.source === 'pooled' ? CALIBRATION_CONFIDENCE_MIN_SAMPLES : DETAILED_CALIBRATION_CONFIDENCE_MIN_SAMPLES, calibrationRecord.source)
    : null;
  const assetComponent = addComponent(assetCompositeRecord, MIN_RELIABILITY_SAMPLES, 'asset-direction-horizon');
  const rangeCalibration = rangeCalibrationEvidence(rangeRecord);
  if (!components.length) return null;

  // Calibration and the asset record are computed from overlapping subsets of
  // the same calls, so averaging them pretends they are independent evidence.
  // Use the weaker lower bound (and weaker raw rate) instead.
  const estimatedWinRate = Math.min(...components.map((c) => c.lowerBound));
  const rawEstimatedWinRate = Math.min(...components.map((c) => c.accuracy));
  const agreementRatio = signal.total ? signal.agree / signal.total : 0;
  const historicalHorizon = !!(signal.horizon && signal.horizon.basis === 'historical' && Number.isFinite(signal.horizon.days));
  const historicalRange = !!(signal.range && signal.range.basis === 'historical');
  const historicalBasis = historicalHorizon && historicalRange;
  const hasAssetCompositeRecord = !!assetComponent;
  // A pooled score bucket is useful diagnostic context, but it is not evidence
  // for this exact class + side + horizon. Only the matching detailed cell may
  // authorize publication; otherwise the row keeps learning while withheld.
  const hasExactCalibration = !!(calibrationComponent && calibrationComponent.source === 'asset-class-direction-horizon');

  // The bar is skill over this class's measured no-skill line, not a flat
  // 0.68 hit rate. A flat threshold means wildly different things in different
  // classes: at 24h a crypto call guesses right ~38% of the time with no
  // information at all, while a stock call at 168h guesses right ~52% — so
  // "68%" was demanding +30pts of edge in one place and +16pts in another,
  // purely as an artifact of where each baseline happens to sit.
  // estimatedWinRate is already a Wilson lower bound, so this reads as: at 95%
  // confidence, at least MIN_ACTIONABLE_EDGE better than guessing.
  const baseline = noSkillBaseline(
    baselines && signal.asset_class ? baselines[`${signal.asset_class}|${horizonHours != null ? horizonHours : 'all'}`] : null,
    signal.dir === 1 ? 1 : 0,
    signal.dir === -1 ? 1 : 0
  );
  const edgeOverBaseline = estimatedWinRate - baseline;
  const actionable = !!(assetComponent && hasExactCalibration && rangeCalibration && rangeCalibration.qualified)
    && edgeOverBaseline >= MIN_ACTIONABLE_EDGE
    && signal.score >= (hasAssetCompositeRecord || historicalBasis ? 78 : 88)
    && agreementRatio >= (hasAssetCompositeRecord ? 0.45 : 0.55)
    && historicalBasis;

  return {
    estimatedWinRate,
    rawEstimatedWinRate,
    baseline,
    edgeOverBaseline,
    bucket,
    horizonHours,
    agreementRatio,
    actionable,
    historicalBasis,
    calibration: calibrationComponent,
    assetCompositeRecord: assetComponent,
    rangeCalibration
  };
}

// Expected price range for the horizon estimate above — a band, never a
// point figure, and its width comes from real volatility (this asset's own
// historical realized move size at this horizon once there's enough of
// its own history logged via evaluateMatured, falling back to its recent
// realized daily volatility scaled by the square root of time, the
// standard random-walk approximation, until then). The band's center
// shifts modestly toward the called direction only once the score shows
// real conviction (score <= 50 gives a symmetric band with no directional
// assumption at all), and the shift is capped well inside the band so it
// never collapses into a false point prediction.
export function predictedRange(price, horizonDays, score, dir, moveStats, symbol, fallbackVolPct, historicalK = null) {
  if (price == null || horizonDays == null || !dir) return null;
  const bucket = horizonDays <= 4 ? 24 : 168;
  const learned = moveStats && moveStats[`${symbol}|${bucket}`];
  const k = historicalK && historicalK[bucket];
  let movePct, basis;
  if (learned && learned.n >= MIN_RELIABILITY_SAMPLES && learned.meanAbsPct > 0 && k > 0) {
    // The width that contains 68% of this class's moves (applyBandCalibration),
    // on this asset's own typical move: robust where a +-1 sd band over-covers.
    movePct = learned.meanAbsPct * k;
    basis = 'historical';
  } else if (learned && learned.n >= MIN_RELIABILITY_SAMPLES && learned.stdevPct > 0) {
    movePct = learned.stdevPct;
    basis = 'historical';
  } else if (fallbackVolPct != null) {
    movePct = fallbackVolPct * Math.sqrt(Math.max(horizonDays, 0.5));
    basis = 'methodology';
  } else {
    return null;
  }
  if (!(movePct > 0)) return null;
  const conviction = clamp((score - 50) / 50, 0, 1) * 0.5; // 0 at score<=50, up to 0.5x the band width at score=100
  const driftPct = dir * conviction * movePct;
  return {
    low: price * (1 + (driftPct - movePct) / 100),
    high: price * (1 + (driftPct + movePct) / 100),
    basis
  };
}

// Fraction of `sortedValues` that sit at or below `value` — a plain
// percentile rank, used to turn an absolute reading (funding rate, open
// interest) into an asset-relative one ("high for THIS asset," not high
// against an arbitrary fixed number every asset is judged by alike).
// Binary search since `sortedValues` is already sorted ascending by the
// caller (see loadFundingHistory in reliability.mjs).
export function percentileRank(sortedValues, value) {
  if (!sortedValues || !sortedValues.length || value == null) return null;
  let lo = 0, hi = sortedValues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedValues[mid] < value) lo = mid + 1; else hi = mid;
  }
  return lo / sortedValues.length;
}

// Within this % of a level counts as "at" it for the Fibonacci technique
// below — tight enough that "near" means a genuine reaction zone, not
// price merely passing through on its way elsewhere.
const FIB_PROXIMITY_PCT = 1.2;

// Fibonacci retracement levels of the most recent swing (highest-high /
// lowest-low over `lookback` bars) — a plain statistic, not a full zigzag/
// pivot detector, matching this engine's existing preference for
// explainable reads over heavier pattern recognition elsewhere (Donchian,
// dwellAtExtreme). Which extreme is more recent decides the live leg
// direction: if the high came after the low, the swing ran up and price is
// now expected to retrace DOWN toward these levels as support; if the low
// came after the high, the swing ran down and price is expected to bounce
// UP toward these levels as resistance. The technique below only ever
// watches whichever side is live, never both at once — the standard way
// this tool is actually used.
export function fibonacciLevels(closes, lookback = 90) {
  if (!closes || closes.length < lookback) return null;
  const window = closes.slice(-lookback);
  let hiIdx = 0, loIdx = 0;
  for (let i = 1; i < window.length; i++) {
    if (window[i] > window[hiIdx]) hiIdx = i;
    if (window[i] < window[loIdx]) loIdx = i;
  }
  const hi = window[hiIdx], lo = window[loIdx];
  if (!(hi > lo)) return null;
  const span = hi - lo;
  return {
    hi, lo,
    legUp: hiIdx > loIdx,
    l382: hi - 0.382 * span,
    l500: hi - 0.5 * span,
    l618: hi - 0.618 * span
  };
}

// Local hour-of-day in an arbitrary IANA timezone for a given instant,
// DST-aware via Intl rather than a hardcoded fixed offset — so "midnight
// ET"/"London open"/"Tokyo open" all fall out of the same one calculation
// correctly year-round, with no separate DST branch to get wrong twice a
// year (Tokyo has no DST at all, so it's just as correct there by not
// needing to special-case it).
export function hourInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  return Number(parts.find((p) => p.type === 'hour').value);
}

// Kept as a thin wrapper (rather than removed) since it's already used
// directly elsewhere (tests, docs) — NY-local hour specifically.
export function etHour(date) {
  return hourInZone(date, 'America/New_York');
}

// The clock "slots" a given instant belongs to, for the time-of-day
// behavioral profile (time_of_day_stats) and the swing-time-of-day profile
// (swing_time_stats): UTC hour-of-day (captures midnight UTC, and crypto
// funding settlement hours 00/08/16 UTC directly, since perp funding times
// are themselves UTC-aligned), NY/London/Tokyo-local hour-of-day (captures
// midnight ET and the NYSE's 9am/4pm hours, London's open around 8am
// local, and Tokyo's open around 9am local — all without any separate
// named-session list, DST-aware via hourInZone above), and UTC day-of-week
// (Sunday=0..Saturday=6, JS's own convention). Deliberately generic rather
// than a hardcoded list of "named sessions": every slot here falls out of
// the same handful of calendar reads, so there's nothing bespoke to
// maintain as sessions change.
export function slotsForTimestamp(iso) {
  const d = new Date(iso);
  const hourUtc = String(d.getUTCHours()).padStart(2, '0');
  const hourEt = String(hourInZone(d, 'America/New_York')).padStart(2, '0');
  const hourLdn = String(hourInZone(d, 'Europe/London')).padStart(2, '0');
  const hourTyo = String(hourInZone(d, 'Asia/Tokyo')).padStart(2, '0');
  return [`hour_utc_${hourUtc}`, `hour_et_${hourEt}`, `hour_ldn_${hourLdn}`, `hour_tyo_${hourTyo}`, `dow_utc_${d.getUTCDay()}`];
}

// Below this many observations, a slot's measured mean/stdev is too noisy
// to act on — same reasoning as MIN_RELIABILITY_SAMPLES elsewhere, applied
// to time-of-day stats specifically since they accumulate at only 1-2
// samples/day/slot (far slower than technique votes, which get one sample
// per applicable run) and would otherwise fire on a handful of coincidental
// observations.
const TOD_MIN_SAMPLES = 20;
// How many standard deviations the slot's mean return sits from zero —
// below this, a positive or negative mean is indistinguishable from noise
// even with enough raw sample count. Deliberately modest (not a strict
// statistical-significance bar): this is one vote among many in the
// confluence score, not a standalone claim, and the per-asset reliability
// loop will down-weight it over time if it doesn't actually pan out.
const TOD_MIN_EFFECT = 0.4;

// Does this asset have a real, measured behavioral bias at the CURRENT
// clock slot(s)? Checks every slot `nowIso` belongs to, across both
// tracked horizons (1h, 4h ahead), and returns whichever candidate has the
// strongest effect size — not the first match, so a asset's occasional
// coincidentally-large mean at a thin slot can't crowd out a better-
// supported one. Returns null (abstain) until a slot has both real sample
// depth and a real effect size, same "no data yet" pattern as every other
// technique here.
// Shared with scripts/reliability.mjs's evaluateTimeOfDay (imports this
// instead of declaring its own copy) — previously duplicated independently
// in two places (a bare [1, 4] literal here, a separate const there),
// which is exactly the kind of drift risk a positional-arg mismatch
// elsewhere in this codebase already got caught for once.
export const TOD_HORIZONS_HOURS = [1, 4];

export function timeOfDaySignal(todStats, symbol, nowIso) {
  if (!todStats) return null;
  let best = null;
  for (const slot of slotsForTimestamp(nowIso)) {
    for (const h of TOD_HORIZONS_HOURS) {
      const rec = todStats[`${symbol}|${slot}|${h}`];
      if (!rec || rec.n < TOD_MIN_SAMPLES || !(rec.stdevPct > 0)) continue;
      const effect = Math.abs(rec.meanPct) / rec.stdevPct;
      if (effect < TOD_MIN_EFFECT) continue;
      if (!best || effect > best.effect) best = { slot, horizonHours: h, meanPct: rec.meanPct, effect, n: rec.n };
    }
  }
  if (!best) return null;
  return { dir: best.meanPct > 0 ? 1 : -1, slot: best.slot, horizonHours: best.horizonHours, meanPct: best.meanPct, n: best.n };
}

// How far a matched bar is allowed to sit from the ideal "h hours ahead"
// target instant — mirrors reliability.mjs's TOD_MATCH_TOLERANCE_MIN (40)
// exactly (same reasoning: builds run on an imperfect cadence, small
// jitter shouldn't reject an otherwise-good match), duplicated as a value
// rather than imported since reliability.mjs already imports FROM this
// file — the reverse direction would be circular.
const TOD_TALLY_TOLERANCE_MIN = 40;

// Historical bootstrap for time_of_day_stats: given one symbol's hourly
// bars (`{ts, close}`, any order — the exact shape yahooHourlyBars/
// computeSwingTimeTallies already produce, and what a Binance-klines
// mapper produces too), computes the same running (sumPct, sumPctSq, n)
// aggregate evaluateTimeOfDay (reliability.mjs) tallies live off
// asset_price_log, just from deep history in one pass instead of one
// sample at a time. Bucketed by the slot of the EARLIER bar (the one h
// hours before the move), not the later one — matches evaluateTimeOfDay's
// own semantics exactly: "did this clock-time historically precede a
// move," not "what time did the move land at." Nearest-bar-within-
// tolerance matching (not a fixed array-index offset) because hourly bars
// for equities have real gaps (market hours only) that a naive index
// offset would misread as consecutive real hours.
export function computeTimeOfDayTallies(hourlyBars, horizons = TOD_HORIZONS_HOURS) {
  const sorted = hourlyBars.slice().sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  const toleranceMs = TOD_TALLY_TOLERANCE_MIN * 60 * 1000;
  const tallies = {}; // "slot|h" -> { sumPct, sumPctSq, n }
  for (let i = 0; i < sorted.length; i++) {
    const before = sorted[i];
    const beforeMs = new Date(before.ts).getTime();
    for (const h of horizons) {
      const targetMs = beforeMs + h * 3600 * 1000;
      let best = null, bestDiff = Infinity;
      for (let j = i + 1; j < sorted.length; j++) {
        const diff = new Date(sorted[j].ts).getTime() - targetMs;
        if (diff > toleranceMs) break; // sorted ascending — nothing further out can be closer
        if (Math.abs(diff) <= toleranceMs && Math.abs(diff) < bestDiff) { bestDiff = Math.abs(diff); best = sorted[j]; }
      }
      if (!best || !before.close) continue;
      const pct = ((best.close / before.close) - 1) * 100;
      for (const slot of slotsForTimestamp(before.ts)) {
        const key = `${slot}|${h}`;
        if (!tallies[key]) tallies[key] = { sumPct: 0, sumPctSq: 0, n: 0 };
        tallies[key].sumPct += pct;
        tallies[key].sumPctSq += pct * pct;
        tallies[key].n += 1;
      }
    }
  }
  return tallies;
}

// The compound question behind the user's own "00:00 EST" example: does a
// SPECIFIC clock slot's forward-return behavior differ between
// sentiment-extreme and sentiment-normal days, not just "is there a
// time-of-day effect" in isolation? Given one symbol's raw hourly bars
// (same shape as above) and a day-level Fear & Greed reading per date,
// isolates every bar whose timestamp falls in `slot` (matching
// slotsForTimestamp's own naming), matches forward to `horizonHours`
// ahead via the same nearest-bar-within-tolerance logic
// computeTimeOfDayTallies uses just above (real gaps in equity hourly
// bars make a fixed index offset wrong), and buckets the resulting %
// moves by that day's sentiment reading (same >=75/<=25 extreme
// thresholds as sentimentExtremeForwardReturns). Returns
// {extreme: [{date,value}], normal: [{date,value}]} for the caller to
// twoSampleZTest. Deliberately restricted by the caller to a small named
// set of headline slots (hour_et_00 plus UTC 00/08/16), not all ~50
// possible slots — see correlation-research.mjs for the Bonferroni
// correction across that small set.
export function timeOfDaySentimentSplit(hourlyBars, sentimentByDate, slot, horizonHours) {
  const sorted = hourlyBars.slice().sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  const toleranceMs = TOD_TALLY_TOLERANCE_MIN * 60 * 1000;
  const out = { extreme: [], normal: [] };
  for (let i = 0; i < sorted.length; i++) {
    const before = sorted[i];
    if (!before.close || !slotsForTimestamp(before.ts).includes(slot)) continue;
    const beforeMs = new Date(before.ts).getTime();
    const targetMs = beforeMs + horizonHours * 3600 * 1000;
    let best = null, bestDiff = Infinity;
    for (let j = i + 1; j < sorted.length; j++) {
      const diff = new Date(sorted[j].ts).getTime() - targetMs;
      if (diff > toleranceMs) break; // sorted ascending — nothing further out can be closer
      if (Math.abs(diff) <= toleranceMs && Math.abs(diff) < bestDiff) { bestDiff = Math.abs(diff); best = sorted[j]; }
    }
    if (!best) continue;
    const date = before.ts.slice(0, 10);
    const fg = sentimentByDate[date];
    if (fg == null) continue;
    const pct = ((best.close / before.close) - 1) * 100;
    const bucket = fg <= 25 || fg >= 75 ? 'extreme' : 'normal';
    out[bucket].push({ date, value: pct });
  }
  return out;
}

// Below this many observed days, a slot's tallied high/low probability is
// too noisy to act on. Days accumulate far slower than hourly technique-
// vote samples (one tally per day per slot, not one per hour), so this
// bar is lower than MIN_RELIABILITY_SAMPLES/TOD_MIN_SAMPLES — still real
// depth, just calibrated to this statistic's slower cadence.
const SWING_TIME_MIN_DAYS = 40;
// How many times above the naive uniform baseline (1/24 for an hour slot,
// 1/7 for day-of-week) a slot's observed probability must be to count as
// a real pattern rather than noise.
const SWING_TIME_MIN_RATIO = 2;

function swingTimeBaseline(slot) {
  return slot.startsWith('dow_utc_') ? 1 / 7 : 1 / 24;
}

// Does this asset have a proven tendency for its daily high or low to
// specifically land in the CURRENT clock slot? Distinct from
// timeOfDaySignal (which measures directional bias in the hour(s) AFTER a
// slot) — this measures where the extreme ITSELF tends to fall. Checks
// every slot `nowIso` belongs to and every extreme type, keeps whichever
// candidate has the strongest ratio-over-baseline with enough days
// observed — same "best candidate, not every candidate" discipline as
// timeOfDaySignal.
export function swingTimeSignal(swingTimeStats, symbol, nowIso) {
  if (!swingTimeStats) return null;
  let best = null;
  for (const slot of slotsForTimestamp(nowIso)) {
    const baseline = swingTimeBaseline(slot);
    for (const extremeType of ['high', 'low']) {
      const rec = swingTimeStats[`${symbol}|${slot}|${extremeType}`];
      if (!rec || rec.totalDays < SWING_TIME_MIN_DAYS) continue;
      const prob = rec.count / rec.totalDays;
      const ratio = prob / baseline;
      if (ratio < SWING_TIME_MIN_RATIO) continue;
      if (!best || ratio > best.ratio) best = { slot, extremeType, prob, ratio, totalDays: rec.totalDays };
    }
  }
  return best;
}

// How many days back a hack/exploit event still counts as "recent" for
// the eventshock technique — a real shock's price impact is overwhelmingly
// concentrated in the first days, not weeks.
const EVENT_SHOCK_WINDOW_DAYS = 14;

// Picks the worst (highest severity-relative-to-mcap × recency) of an
// asset's recent events, or null if none qualify. Severity relative to
// THIS asset's own market cap, not an absolute dollar figure — a $50M
// hack means something very different to a $200M-cap token than a $200B
// one. An unknown dollar amount gets a modest default impact rather than
// being treated as zero, on the theory that DeFiLlama still thought it
// worth recording even without a confirmed figure.
export function selectWorstRecentEvent(events, nowMs, mcap, windowDays = EVENT_SHOCK_WINDOW_DAYS) {
  if (!events || !events.length) return null;
  let best = null;
  for (const ev of events) {
    const ageDays = (nowMs - new Date(ev.date).getTime()) / 86400000;
    if (ageDays < 0 || ageDays > windowDays) continue;
    const relSeverity = ev.severityUsd != null && mcap > 0 ? ev.severityUsd / mcap : 0.05;
    const recencyFactor = clamp(1 - ageDays / windowDays, 0.15, 1);
    const score = relSeverity * recencyFactor;
    if (!best || score > best.score) best = { ...ev, ageDays, relSeverity, recencyFactor, score };
  }
  return best;
}

// `ctx` bundles every param past `reliability` — grew to 7 positional
// fields across several rounds (swing-time, event-severity, sector
// lead-lag) and a mis-ordered positional pair was already caught once
// before running. One object, destructured here and passed through
// confluence/rankBoards unchanged, so a future new field is one extra
// destructured name here, not a new position everywhere up the chain.
export function evaluateTechniques(m, kind, reliability, ctx = {}) {
  const { marketContext, todStats, nowIso, leadLagSignals, leaderReturns, swingTimeStats, recentEvents, tvlSeries, reliabilityByRegime, srLevels, srBreakStats, marketReturn, yieldSpreadChange, techniquePriors, comboReliability, directionBaselines } = ctx;
  const T = [];
  const regime = regimeOf(m.structure);
  const push = (id, w, dir, note) => T.push({ id, w: w * reliabilityMultiplierForAssetClass(reliability, m.symbol, id, reliabilityByRegime, regime, kind, techniquePriors, directionBaselines), dir, note });
  const cS = m.chgShort, c24 = m.chg24h, c7 = m.chg7d, c30 = m.chg30d;

  // T1 multi-horizon momentum
  if (c24 != null && c7 != null) {
    const s = cS ?? c24;
    if (s >= 0 && c24 >= 0 && c7 > 1) push('momentum', 1.2, 1, 'momentum aligned across horizons');
    else if (s <= 0 && c24 <= 0 && c7 < -1) push('momentum', 1.2, -1, 'momentum negative across horizons');
    else push('momentum', 1.2, 0, null);
  } else push('momentum', 1.2, null, null);

  // T2 RSI regime + direction
  if (m.rsi != null) {
    const rising = m.rsiPrev != null ? m.rsi > m.rsiPrev : null;
    if (m.rsi >= 80) push('rsi', 1.2, -1, `RSI ${m.rsi.toFixed(0)} extreme`);
    else if (m.rsi >= 70) push('rsi', 1.2, -1, `RSI ${m.rsi.toFixed(0)} overbought`);
    else if (m.rsi < 30 && (c24 ?? 0) > 0) push('rsi', 1.2, 1, `RSI ${m.rsi.toFixed(0)} washed out, turning`);
    else if (m.rsi >= 40 && m.rsi <= 65 && rising !== false) push('rsi', 1.2, 1, `RSI ${m.rsi.toFixed(0)} rebuilding`);
    else if (m.rsi < 40 && rising === false) push('rsi', 1.2, -1, `RSI ${m.rsi.toFixed(0)} sinking`);
    else push('rsi', 1.2, 0, null);
  } else push('rsi', 1.2, null, null);

  // T3 MACD
  if (m.macdHist != null && m.macdPrevHist != null) {
    if (m.macdHist > 0 && m.macdHist >= m.macdPrevHist) push('macd', 1.0, 1, 'MACD histogram rising');
    else if (m.macdHist < 0 && m.macdHist <= m.macdPrevHist) push('macd', 1.0, -1, 'MACD histogram falling');
    else if (m.macdHist < m.macdPrevHist && m.rsi != null && m.rsi > 65) push('macd', 1.0, -1, 'MACD rolling over while hot');
    else push('macd', 1.0, 0, null);
  } else push('macd', 1.0, null, null);

  // T4 moving-average structure. Crypto gets the real SMA20/50/200 stack
  // too now, when getCryptoDailyHistory succeeded for that coin (same
  // branch as stocks); falls back to the coarser 7-day-mean check otherwise.
  if ((kind === 'stock' || kind === 'crypto') && m.sma20 != null && m.sma50 != null) {
    const above200 = m.sma200 != null ? m.price > m.sma200 : true;
    if (m.price > m.sma20 && m.sma20 > m.sma50 && above200) push('ma', 1.0, 1, 'price > SMA20 > SMA50 stack');
    else if (m.price < m.sma20 && m.sma20 < m.sma50) push('ma', 1.0, -1, 'below falling MA stack');
    else push('ma', 1.0, 0, null);
  } else if (kind === 'crypto' && m.mean7d != null) {
    if (m.price > m.mean7d && (m.slope ?? 0) > 0) push('ma', 1.0, 1, 'above 7d mean, slope up');
    else if (m.price < m.mean7d && (m.slope ?? 0) < 0) push('ma', 1.0, -1, 'below 7d mean, slope down');
    else push('ma', 1.0, 0, null);
  } else push('ma', 1.0, null, null);

  // T5 Bollinger
  if (m.bb) {
    if (m.bb.pctB > 1.05) push('bollinger', 0.8, -1, 'closed outside upper band');
    else if (m.bb.pctB >= 0.55 && m.bb.pctB <= 1.0 && m.bb.expanding) push('bollinger', 0.8, 1, m.bb.squeezed ? 'squeeze releasing upward' : 'riding upper band, bands expanding');
    else if (m.bb.pctB < 0.05 && (c24 ?? 0) > 0) push('bollinger', 0.8, 1, 'reversal off lower band');
    else if (m.bb.pctB < 0.3 && (c24 ?? 0) < 0) push('bollinger', 0.8, -1, 'pressing lower band');
    else push('bollinger', 0.8, 0, null);
  } else push('bollinger', 0.8, null, null);

  // T6 stochastic
  if (m.stoch) {
    if (m.stoch.crossUp && m.stoch.k < 45) push('stoch', 0.8, 1, 'stochastic cross up from lows');
    else if (m.stoch.crossDown && m.stoch.k > 60) push('stoch', 0.8, -1, 'stochastic cross down from highs');
    else if (m.stoch.k > m.stoch.d && m.stoch.k >= 40 && m.stoch.k <= 82) push('stoch', 0.8, 1, null);
    else if (m.stoch.k < m.stoch.d && m.stoch.k > 75) push('stoch', 0.8, -1, null);
    else push('stoch', 0.8, 0, null);
  } else push('stoch', 0.8, null, null);

  // T7 Donchian 20 breakout / breakdown
  if (m.donchianHi != null && m.donchianLo != null) {
    if (m.price > m.donchianHi) push('range', 1.0, 1, 'fresh 20-bar breakout');
    else if (m.price >= m.donchianHi * 0.97) push('range', 1.0, 1, 'pressing 20-bar high');
    else if (m.price < m.donchianLo) push('range', 1.0, -1, 'fresh 20-bar breakdown');
    else if (m.price <= m.donchianLo * 1.03) push('range', 1.0, -1, 'pressing 20-bar low');
    else push('range', 1.0, 0, null);
  } else push('range', 1.0, null, null);

  // T8 volume confirmation
  if (m.volRatio != null) {
    if (m.volRatio >= 1.3 && (c24 ?? 0) > 0 && (m.rsi ?? 50) < 75) push('volume', 1.0, 1, `volume ${m.volRatio.toFixed(1)}x baseline on strength`);
    else if (m.volRatio >= 2.5 && ((m.rangePos ?? 0) > 0.85 || (c24 ?? 0) < 0)) push('volume', 1.0, -1, `volume climax ${m.volRatio.toFixed(1)}x`);
    else if (m.volRatio >= 1.5 && (c24 ?? 0) < 0) push('volume', 1.0, -1, 'heavy volume on weakness');
    else push('volume', 1.0, 0, null);
  } else push('volume', 1.0, null, null);

  // T9 OBV. Stocks always have per-bar volume; crypto only has it when
  // getCryptoDailyHistory succeeded (m.obv is null otherwise, so this
  // abstains cleanly on the sparkline-fallback path, same as any other
  // technique with insufficient data).
  if (m.obv != null) {
    if (m.obv > 0.5 && (c7 ?? 0) > 0) push('obv', 0.8, 1, 'OBV confirming');
    else if (m.obv < -0.5 && (c7 ?? 0) > 2) push('obv', 0.8, -1, 'OBV diverging from price');
    else if (m.obv < -0.5 && (c7 ?? 0) < 0) push('obv', 0.8, -1, 'distribution in volume');
    else push('obv', 0.8, 0, null);
  } else push('obv', 0.8, null, null);

  // T10 swing structure
  if (m.structure != null) {
    if (m.structure === 1) push('structure', 1.0, 1, 'higher highs and higher lows');
    else if (m.structure === -1) push('structure', 1.0, -1, 'lower highs and lower lows');
    else push('structure', 1.0, 0, null);
  } else push('structure', 1.0, null, null);

  // T11 divergence proxy
  if (m.divergence != null) {
    if (m.divergence === -1) push('divergence', 0.9, -1, 'new highs without momentum support');
    else if (m.divergence === 1) push('divergence', 0.9, 1, 'new lows rejected by momentum');
    else push('divergence', 0.9, 0, null);
  } else push('divergence', 0.9, null, null);

  // T12 volatility regime
  if (m.volReg != null) {
    const bigMove = kind === 'crypto' ? 20 : 10;
    if (m.volReg < 0.7 && (m.rangePos ?? 0) > 0.6) push('volatility', 0.7, 1, 'volatility compressed near highs (coiled)');
    else if (m.volReg > 2.2 && (c7 ?? 0) > bigMove) push('volatility', 0.7, -1, 'climactic volatility expansion');
    else push('volatility', 0.7, 0, null);
  } else push('volatility', 0.7, null, null);

  // T13 valuation / positioning
  if (kind === 'stock') {
    if (m.val && m.val.upside != null) {
      if (m.val.upside >= 12 && (m.val.recMean == null || m.val.recMean <= 2.6)) push('valuation', 1.1, 1, `${m.val.upside.toFixed(0)}% below consensus target`);
      else if (m.val.upside <= -5) push('valuation', 1.1, -1, `${Math.abs(m.val.upside).toFixed(0)}% above consensus target`);
      else if (m.val.recMean != null && m.val.recMean >= 3.6) push('valuation', 1.1, -1, 'street rated underperform');
      else push('valuation', 1.1, 0, null);
    } else push('valuation', 1.1, null, null);
  } else {
    const f = m.funding;
    const bigMove = 20;
    // Prefers this asset's own funding-rate percentile (learned from
    // funding_rate_daily, the permanent archive — see loadFundingHistory
    // in reliability.mjs) once enough of its own history exists: a coin
    // whose funding always runs hot needs a different bar than one where
    // it never does, the same "asset teaches the model its own behavior"
    // idea bestVolLookback already applies to volatility. Falls back to
    // fixed fraction thresholds only when rate units are known; vendor-native
    // snapshots abstain until their same-source percentile is available. Same
    // historical-vs-methodology basis switch used throughout this engine.
    if (f != null) {
      if (m.fundingPercentile != null) {
        const p = m.fundingPercentile;
        if (p >= 0.9 && (c7 ?? 0) > bigMove) push('positioning', 1.0, -1, `crowded longs, funding in its own ${(p * 100).toFixed(0)}th percentile`);
        else if (p <= 0.1 && (c7 ?? 0) > 0) push('positioning', 1.0, 1, 'rally with funding in its own bottom decile');
        else if (p >= 0.97) push('positioning', 1.0, -1, 'funding at a historic extreme for this asset');
        else push('positioning', 1.0, 0, null);
      } else if (m.fundingRateUnit === 'provider-native') push('positioning', 1.0, null, null);
      else if (f >= 0.0005 && (c7 ?? 0) > bigMove) push('positioning', 1.0, -1, `crowded longs, funding ${(f * 100).toFixed(3)}%`);
      else if (f <= 0 && (c7 ?? 0) > 0) push('positioning', 1.0, 1, 'rally with skeptical funding');
      else if (f >= 0.0008) push('positioning', 1.0, -1, 'extreme positive funding');
      else push('positioning', 1.0, 0, null);
    } else push('positioning', 1.0, null, null);
    if (m.trending) {
      if ((m.rsi ?? 50) >= 72) push('attention', 0.6, -1, 'trending list + overbought = crowded');
      else if ((m.rsi ?? 50) >= 40 && (m.rsi ?? 50) <= 65) push('attention', 0.6, 1, 'attention building, not stretched');
      else push('attention', 0.6, 0, null);
    }

    // T-open interest: OI relative to this asset's OWN recent history
    // (learned the same way, not an absolute dollar figure that means
    // wildly different things for BTC vs. a small-cap alt), combined with
    // price direction. Elevated OI backing a rally reads as participation;
    // elevated OI during a selloff is a crowded, liquidation-prone setup.
    // Thin OI on a big move either way is left neutral, not fabricated
    // into a direction — a big move on thin participation is genuinely
    // ambiguous, not a hidden bullish or bearish tell.
    //
    // WHAT THIS PERCENTILE IS MEASURED ON, and why the copy now says so:
    // funding_rate_daily.open_interest is USD NOTIONAL (BTC reads ~8.3e9, not
    // ~80k contracts), and notional is contracts x mark price. So a high
    // percentile is partly just a high price, and "elevated OI backing a
    // rally" is partly the rally restated — the same coupling measured at
    // r = 0.998 over 274 live rows in docs/PREDICTION_WEIGHTS_EVIDENCE.md.
    // The firing rule is deliberately UNCHANGED here, because this technique
    // carries fitted reliability that a redefinition would silently
    // invalidate. What changed is that the reader is now told the unit and
    // shown the price move next to it, which is the comparison that makes the
    // reading interpretable either way.
    if (m.openInterest != null && m.oiPercentile != null) {
      const oiBigMove = 8;
      const oiPct = (m.oiPercentile * 100).toFixed(0);
      const px7 = c7 == null ? 'n/a' : `${c7 > 0 ? '+' : ''}${c7.toFixed(1)}%`;
      const carries = 'dollar open interest is contracts x price, so part of that percentile is the price';
      if (m.oiPercentile >= 0.8 && (c7 ?? 0) > oiBigMove) push('openinterest', 0.8, 1, `rally backed by elevated open interest (${oiPct}th pct in dollars, price ${px7} over 7d; ${carries})`);
      else if (m.oiPercentile >= 0.8 && (c7 ?? 0) < -oiBigMove) push('openinterest', 0.8, -1, `selloff with crowded open interest, liquidation risk (${oiPct}th pct in dollars, price ${px7} over 7d; ${carries})`);
      else push('openinterest', 0.8, 0, null);
    } else {
      push('openinterest', 0.8, null, null);
    }

    // T13b oi/price divergence: leverage building while price has NOT yet moved.
    //
    // Distinct from `openinterest` above, which reads an OI LEVEL percentile.
    // docs/DERIVATIVES_EVIDENCE measured that construction as carrying nothing
    // (best |t| 2.01) and saturating at 1.00 for fourteen consecutive days
    // through ZEC's entire run — maximally uninformative exactly when the thing
    // it measures was most extreme. The CHANGE-based form is the one that
    // survives a price-reversal control, and the cross-sectional lane selected
    // it out of a 35-feature panel at t=3.79 Newey-West.
    //
    // That selection was on EXCESS RETURN though, and this is a DIRECTION vote,
    // which is a different claim about the same quantity — a feature can rank
    // the cross-section without calling either side's absolute direction. It is
    // added here to be measured on that question, and carries the same static
    // prior weight as any other unproven technique until its own record says
    // otherwise.
    //
    // Sign: positive divergence is OI rising faster than price, i.e. positions
    // opening into a move price has not made yet. The flush lane's rule — new
    // money taking a side means the move continues, forced closing means it
    // reverses — says that leans with the prevailing direction, so it is read
    // as continuation of chg7d rather than as a standalone up/down call.
    if (m.oiPxDivergence != null && c7 != null) {
      const strong = 10;
      if (m.oiPxDivergence >= strong && c7 > 0) push('oidivergence', 0.8, 1, `open interest building faster than price (${m.oiPxDivergence.toFixed(0)}pt divergence) into an advance`);
      else if (m.oiPxDivergence >= strong && c7 < 0) push('oidivergence', 0.8, -1, `open interest building faster than price (${m.oiPxDivergence.toFixed(0)}pt divergence) into a decline`);
      else push('oidivergence', 0.8, 0, null);
    } else {
      push('oidivergence', 0.8, null, null);
    }
  }

  // T13c move extension: has this asset already done its day's work?
  //
  // Every other size-aware technique here measures a move against an ABSOLUTE
  // threshold — chg7d >= 45, |chg7d| > 8, RSI 70 — which means the same number
  // has to serve BTC and a microcap that routinely moves 15% before breakfast.
  // This one measures the move against the asset's OWN median absolute daily
  // move, which is already computed on every build (dailyMovementStats) and
  // until now was only ever DISPLAYED. Same asset-teaches-the-model-its-own-
  // behaviour idea as bestVolLookback, applied to extension rather than range.
  //
  // Pre-specified at 2x and read as EXHAUSTION — an asset that has done twice a
  // normal day is voted against — because that is the textbook reading and
  // picking the threshold or the sign from the data is how this project has
  // twice manufactured a result. If the sign is backwards the inversion test
  // will say so against a properly widened bar, and that is a cleaner way to
  // find out than trying both and keeping the better one.
  //
  // NOTE this is deliberately NOT conditioned on open interest, even though the
  // flush lane's rule (new money in = continues, forced closing = reverses)
  // says participation is what decides continuation vs reversal. Conditioning
  // it here would test two hypotheses at once and leave neither interpretable;
  // the unconditional version is measured first, and the conditional refinement
  // is a follow-up if it earns one.
  // CRYPTO ONLY, on measured evidence rather than on a story about why.
  //
  //   crypto  +1.77 pts, NW t=7.55 over 1,336 periods, and the chronological
  //           70/30 split gives +1.77 train / +1.75 test — the same number
  //           either side, which is the strongest validation available here.
  //   stocks  +0.29, t=0.97, and the sign FLIPS across the split (+0.43 train,
  //           -0.04 test). That is a regime artefact, not a weaker version of
  //           the same effect.
  //
  // The asymmetry is at least coherent: daily mean reversion is far stronger in
  // a retail-dominated market than one where the reversal is arbitraged. But the
  // gate is set by the split, not by that reasoning — a feature that worked
  // identically in both classes would be MORE suspicious, not less.
  if (kind === 'crypto') {
    if (m.dailyMoves && m.dailyMoves.medianAbsPct > 0 && c24 != null) {
      const extension = Math.abs(c24) / m.dailyMoves.medianAbsPct;
      if (extension >= MOVE_EXTENSION_STRETCHED) {
        push('moveext', 0.9, c24 > 0 ? -1 : 1, `already moved ${extension.toFixed(1)}x its own typical day`);
      } else push('moveext', 0.9, 0, null);
    } else push('moveext', 0.9, null, null);
  }

  // T14 reversal: not a static RSI level ("RSI < 30") but a genuine
  // trough-and-turn or peak-and-turn pattern — RSI actually bottomed or
  // topped over the recent window and has started reversing back — and it
  // never fires on RSI alone. At least one independent signal (stochastic
  // cross, a Bollinger band extreme, swing structure, OBV, or the
  // divergence proxy) has to agree before this votes. Market-wide
  // sentiment (Fear & Greed for crypto, where VIX sits in its own recent
  // range for equities — both fetched already but otherwise unused in any
  // per-asset scoring) doesn't create the signal, it just adds weight when
  // it lines up: an asset-level bottom during broad capitulation is a more
  // reliable read than the same pattern in isolation.
  const troughedAndTurning = m.rsiRecentMin != null && m.rsi != null && m.rsiPrev != null
    && m.rsiRecentMin < 32 && m.rsi > m.rsiRecentMin + 5 && m.rsi > m.rsiPrev;
  const peakedAndTurning = m.rsiRecentMax != null && m.rsi != null && m.rsiPrev != null
    && m.rsiRecentMax > 68 && m.rsi < m.rsiRecentMax - 5 && m.rsi < m.rsiPrev;
  const bullConfirm = (m.stoch && m.stoch.crossUp)
    || (m.bb && m.bb.pctB < 0.1)
    || m.structure === 1
    || m.divergence === 1
    || (m.obv != null && m.obv > 0);
  const bearConfirm = (m.stoch && m.stoch.crossDown)
    || (m.bb && m.bb.pctB > 0.9)
    || m.structure === -1
    || m.divergence === -1
    || (m.obv != null && m.obv < 0);

  if (troughedAndTurning && bullConfirm) {
    let w = 1.1, note = `RSI bottomed near ${m.rsiRecentMin.toFixed(0)}, turning up`;
    if (kind === 'crypto' && marketContext && marketContext.fearGreed != null && marketContext.fearGreed <= 25) {
      w += 0.3; note = 'oversold bottom + market-wide extreme fear';
    } else if (kind === 'stock' && marketContext && marketContext.vixRangePos != null && marketContext.vixRangePos >= 0.7) {
      w += 0.3; note = 'oversold bottom + VIX spiking';
    }
    push('reversal', w, 1, note);
  } else if (peakedAndTurning && bearConfirm) {
    let w = 1.1, note = `RSI topped near ${m.rsiRecentMax.toFixed(0)}, turning down`;
    if (kind === 'crypto' && marketContext && marketContext.fearGreed != null && marketContext.fearGreed >= 75) {
      w += 0.3; note = 'overbought top + market-wide extreme greed';
    } else if (kind === 'stock' && marketContext && marketContext.vixRangePos != null && marketContext.vixRangePos <= 0.3) {
      w += 0.3; note = 'overbought top + VIX complacent';
    }
    push('reversal', w, -1, note);
  } else if (m.rsiRecentMin != null && m.rsiRecentMax != null) {
    push('reversal', 1.1, 0, null);
  } else {
    push('reversal', 1.1, null, null);
  }

  // T15 dwell: not just "is this asset at an extreme" but "how long has it
  // been coiled there" — a fresh one-day touch and a multi-week base at
  // the same level are different setups. Long dwell at a low, especially
  // while decoupled from the broader market (its own move, not just
  // riding the market down), is treated as stored energy for a bounce —
  // classic accumulation-at-lows/distribution-at-highs — and the mirror
  // case at highs. This is a prior, not a certainty: it starts at a
  // modest weight and the adaptive-weighting loop corrects it per asset
  // from real outcomes exactly like every other technique here, so if
  // dwell-at-lows turns out to actually predict further downside for a
  // specific asset, its weight (and the reversal direction it's paired
  // with) gets pushed down for that asset over time, not just left wrong.
  const MIN_DWELL_DAYS = 5;
  if (m.dwell && m.dwell.dir !== 0 && m.dwell.days >= MIN_DWELL_DAYS) {
    const decoupled = m.corr != null && Math.abs(m.corr) < 0.3;
    const w = decoupled ? 1.0 : 0.7;
    if (m.dwell.dir === -1) push('dwell', w, 1, `coiled near its own long-run low for ${m.dwell.days}d${decoupled ? ', decoupled from the broader market' : ''}`);
    else push('dwell', w, -1, `coiled near its own long-run high for ${m.dwell.days}d${decoupled ? ', decoupled from the broader market' : ''}`);
  } else if (m.dwell) {
    push('dwell', 0.8, 0, null);
  } else {
    push('dwell', 0.8, null, null);
  }

  // T16 seasonal: does this asset's own history contain a period that
  // looks like where it is right now (roughly a year, or several years,
  // ago), and if so what happened next back then? Only fires when there's
  // a real resemblance (seasonalAnalog already gates on correlation
  // strength) — most assets are too young to have any candidate years at
  // all, which is the common case, not an error.
  if (m.seasonal) {
    const conf = clamp((Math.abs(m.seasonal.corr) - 0.5) / 0.5, 0, 1); // 0 right at the 0.5 gate, 1 at a perfect match
    const w = 0.7 + 0.4 * conf;
    const cycleLabel = m.seasonal.cycle === 1 ? 'last year' : `${m.seasonal.cycle} years ago`;
    if (m.seasonal.dir === 1) push('seasonal', w, 1, `resembles ${cycleLabel}'s pattern, which rallied next`);
    else if (m.seasonal.dir === -1) push('seasonal', w, -1, `resembles ${cycleLabel}'s pattern, which fell next`);
    else push('seasonal', w, 0, null);
  } else {
    push('seasonal', 0.9, null, null);
  }

  // T17 Fibonacci retracement: price sitting within a tight band of the
  // 38.2/50/61.8% retracement of the recent swing (the "golden pocket" and
  // its immediate neighbors — the shallower/deeper 23.6%/78.6% levels
  // exist but are too weak a reaction zone on their own to vote from).
  // Never fires on proximity alone — same independent-confirmation bar as
  // the reversal technique (T14): a stochastic cross, Bollinger extreme,
  // swing structure, or the divergence proxy has to agree before a level
  // touch counts as a real reaction rather than price just passing
  // through. Only the swing's live leg direction (see fibonacciLevels)
  // counts — a pullback holding support after an up-leg is bullish, a
  // bounce rejected at resistance after a down-leg is bearish, never both.
  if (m.fib) {
    const price = m.price;
    const band = price * FIB_PROXIMITY_PCT / 100;
    const levels = [['38.2%', m.fib.l382], ['50%', m.fib.l500], ['61.8%', m.fib.l618]];
    const near = levels.find(([, v]) => Math.abs(price - v) <= band);
    const confirmBull = (m.stoch && m.stoch.crossUp) || (m.bb && m.bb.pctB < 0.15) || m.structure === 1 || m.divergence === 1;
    const confirmBear = (m.stoch && m.stoch.crossDown) || (m.bb && m.bb.pctB > 0.85) || m.structure === -1 || m.divergence === -1;
    if (near && m.fib.legUp && confirmBull) push('fibonacci', 0.8, 1, `holding ${near[0]} retracement of its recent up-leg`);
    else if (near && !m.fib.legUp && confirmBear) push('fibonacci', 0.8, -1, `rejected at ${near[0]} retracement of its recent down-leg`);
    else push('fibonacci', 0.8, 0, null);
  } else {
    push('fibonacci', 0.8, null, null);
  }

  // T18 time-of-day: does this asset have a proven, measured behavioral
  // bias at the current UTC hour, NY-local hour (midnight ET, NYSE's
  // 9am/4pm hours), or day of week? See timeOfDaySignal's docs — only
  // fires once a slot has real sample depth and a real effect size, never
  // on a handful of coincidental observations. `nowIso` is required (the
  // technique needs to know what time it is to look itself up); silently
  // abstains without it rather than guessing at "now".
  if (todStats && nowIso) {
    const tod = timeOfDaySignal(todStats, m.symbol, nowIso);
    if (tod) push('timeofday', 0.7, tod.dir, `${tod.dir > 0 ? 'tends to rise' : 'tends to fall'} in the ${tod.horizonHours}h after ${tod.slot.replace(/_/g, ' ')} (${tod.n} obs)`);
    else push('timeofday', 0.7, 0, null);
  } else {
    push('timeofday', 0.7, null, null);
  }

  // T19 sentiment: market-wide extremes — Fear & Greed for crypto, VIX's
  // position in its own recent range for equities — now also scored as
  // their own standalone, falsifiable vote (not just the confidence
  // kicker they already are inside 'reversal'), combined with per-asset
  // community/news sentiment (m.sentimentScore, -1..1, pooled from
  // CoinGecko's up-vote % and CryptoPanic's bullish/bearish news balance
  // by loadSentimentMap — see reliability.mjs) once it exists. Same
  // contrarian read as 'reversal' already uses for VIX: an extreme (fear,
  // or a VIX spike) leans bullish, complacency (greed, or a quiet VIX)
  // leans bearish — consistent with how this engine already treats those
  // two elsewhere, not a new interpretation invented here.
  if (kind === 'crypto') {
    const fg = marketContext && marketContext.fearGreed;
    const per = m.sentimentScore;
    let dir = null, note = null;
    if (fg != null && fg <= 20) { dir = 1; note = 'market-wide extreme fear'; }
    else if (fg != null && fg >= 80) { dir = -1; note = 'market-wide extreme greed'; }
    if (dir == null && per != null && Math.abs(per) >= 0.3) {
      dir = per > 0 ? 1 : -1;
      note = per > 0 ? 'net-bullish community/news sentiment' : 'net-bearish community/news sentiment';
    }
    if (dir != null) push('sentiment', 0.6, dir, note);
    else if (fg != null || per != null) push('sentiment', 0.6, 0, null);
    else push('sentiment', 0.6, null, null);
  } else {
    const vix = marketContext && marketContext.vixRangePos;
    if (vix != null) {
      if (vix >= 0.85) push('sentiment', 0.6, 1, 'VIX near a recent extreme, fear already priced in');
      else if (vix <= 0.15) push('sentiment', 0.6, -1, 'VIX complacent near recent lows');
      else push('sentiment', 0.6, 0, null);
    } else push('sentiment', 0.6, null, null);
  }

  // T20 lead/lag: has ANOTHER asset — not necessarily in the same asset
  // class; crypto can lead stocks, DXY/Gold/Oil can lead either — proven,
  // over the permanent archive, to predict THIS asset's move some number
  // of days later? See computeLeadLag (scripts/archive.mjs, run daily) for
  // how relationships are discovered and scored, and loadLeadLagSignals
  // (reliability.mjs) for how they're loaded each hour. Votes in the
  // direction the relationship implies (correlation sign × the leader's
  // own actual recent move direction) only once the leader has moved
  // meaningfully over the matching window — a flat leader implies nothing
  // either way, so this abstains rather than fabricating a direction from
  // noise. When an asset has several registered leaders, only the
  // strongest-correlation one that actually moved gets to vote — same
  // "best candidate, not every candidate" discipline as timeOfDaySignal.
  // Scored through the exact same technique_reliability pipeline as every
  // other technique, so a relationship that stops working gets weighted
  // down automatically, same as any other technique here.
  const registeredLeaders = leadLagSignals && leadLagSignals[m.symbol];
  if (registeredLeaders && registeredLeaders.length && leaderReturns) {
    let best = null;
    for (const rel of registeredLeaders) {
      const bars = leaderReturns[rel.leaderSymbol];
      const move = bars ? nDayReturnFromBars(bars, rel.lagDays) : null;
      if (move == null || Math.abs(move) < 1) continue; // flat leader this run: no signal to relay
      if (!best || Math.abs(rel.corr) > Math.abs(best.corr)) best = { ...rel, move };
    }
    if (best) {
      const dir = (best.corr > 0 ? 1 : -1) * (best.move > 0 ? 1 : -1);
      // A leader can be a real symbol or a SECTOR:<name> composite (see
      // computeSectorCompositeSeries) — same relationship, just a nicer
      // label than the raw pseudo-symbol string in the displayed note.
      const leaderLabel = best.leaderSymbol.startsWith('SECTOR:') ? `the ${best.leaderSymbol.slice(7)} sector` : best.leaderSymbol;
      push('leadlag', 0.8, dir, `${leaderLabel} moved ${best.move > 0 ? '+' : ''}${best.move.toFixed(1)}% ${best.lagDays}d ago (proven leader, corr ${best.corr.toFixed(2)})`);
    } else {
      push('leadlag', 0.8, 0, null);
    }
  } else {
    push('leadlag', 0.8, null, null);
  }

  // T21 swing-time-of-day: has this asset's daily high or low proven to
  // specifically land in the CURRENT clock slot (see swingTimeSignal) —
  // not just "does it tend to move up/down around now" (timeofday already
  // answers that), but "does the actual swing extreme tend to happen right
  // now"? Never fires on timing alone: also needs the asset to be sitting
  // near its own recent high/low right now (rangePos, already computed),
  // same discipline as reversal/fibonacci — a well-timed slot with price
  // sitting mid-range isn't a real setup, just a coincidence of the clock.
  if (swingTimeStats && nowIso) {
    const swing = swingTimeSignal(swingTimeStats, m.symbol, nowIso);
    const pos = m.rangePos;
    const slotLabel = swing ? swing.slot.replace(/_/g, ' ') : null;
    if (swing && pos != null && swing.extremeType === 'low' && pos <= 0.15) {
      push('swingtime', 0.7, 1, `daily low tends to land at ${slotLabel} for this asset (${(swing.prob * 100).toFixed(0)}% of ${swing.totalDays}d, ${swing.ratio.toFixed(1)}x baseline), and it's there now`);
    } else if (swing && pos != null && swing.extremeType === 'high' && pos >= 0.85) {
      push('swingtime', 0.7, -1, `daily high tends to land at ${slotLabel} for this asset (${(swing.prob * 100).toFixed(0)}% of ${swing.totalDays}d, ${swing.ratio.toFixed(1)}x baseline), and it's there now`);
    } else {
      push('swingtime', 0.7, 0, null);
    }
  } else {
    push('swingtime', 0.7, null, null);
  }

  // T22 event shock: a matched hack/exploit within the last two weeks
  // (see selectWorstRecentEvent, DeFiLlama-sourced — archive.mjs/
  // reliability.mjs) votes bearish, weighted by recency and by severity
  // relative to THIS asset's own market cap. Unlike most techniques here,
  // a real matched event is not treated as ambiguous/abstain-worthy — the
  // direction is unambiguous (this engine's own reasoning, matching how
  // the user who asked for this framed it: a hack "would almost certainly
  // create a crazy downtrend") — but the reliability loop still calibrates
  // the WEIGHT per asset over time if it turns out to over- or under-react
  // for a given one, same as every other technique. Crypto-only (hacks
  // are a crypto-specific concept in this engine).
  if (kind === 'crypto' && recentEvents && nowIso) {
    const best = selectWorstRecentEvent(recentEvents[m.symbol], new Date(nowIso).getTime(), m.mcap);
    if (best) {
      const w = clamp(0.6 + best.relSeverity * 3, 0.6, 1.8) * best.recencyFactor;
      const ageLabel = best.ageDays < 1 ? 'today' : `${Math.round(best.ageDays)}d ago`;
      const sevLabel = best.severityUsd ? `, ~$${(best.severityUsd / 1e6).toFixed(0)}M` : '';
      push('eventshock', w, -1, `${best.type} ${ageLabel}${sevLabel} (${best.description})`);
    } else {
      push('eventshock', 0.6, 0, null);
    }
  } else {
    push('eventshock', 0.6, null, null);
  }

  // T23 TVL trend: sustained capital flowing into or out of a matched
  // DeFiLlama protocol (see matchProtocolsToUniverse, archive.mjs — exact
  // gecko_id match only), reusing nDayReturnFromBars over the archived
  // TVL:<symbol> series the same way the leadlag technique reads a
  // registered leader's own recent bars. TVL alone doesn't prove
  // causation for price (it can rise just from the price appreciation of
  // already-locked collateral, not new capital), so this pairs with price
  // direction before firing — same "real participation, not fabricated
  // from one signal" discipline as openinterest/positioning. Crypto-only
  // (TVL is a DeFi-specific concept; no stock equivalent).
  if (kind === 'crypto' && tvlSeries && tvlSeries[m.symbol]) {
    const trend = nDayReturnFromBars(tvlSeries[m.symbol], 7);
    if (trend != null) {
      const tvlBigMove = 15;
      if (trend > tvlBigMove && (c7 ?? 0) > 0) push('tvltrend', 0.7, 1, `TVL up ${trend.toFixed(0)}% over 7d, capital flowing in`);
      else if (trend < -tvlBigMove && (c7 ?? 0) < 0) push('tvltrend', 0.7, -1, `TVL down ${trend.toFixed(0)}% over 7d, capital flowing out`);
      else push('tvltrend', 0.7, 0, null);
    } else {
      push('tvltrend', 0.7, null, null);
    }
  } else {
    push('tvltrend', 0.7, null, null);
  }

  // T24 implied vol: options-implied volatility (forward-looking — distinct
  // from the REALIZED-vol regime the 'volatility' technique reads via
  // volReg) at an extreme relative to THIS asset's own history, same
  // percentile-vs-own-history pattern as funding/OI. Same contrarian "fear
  // priced in" read already proven for VIX in the sentiment technique
  // (elevated implied vol often precedes reversion, not continuation) —
  // but unlike VIX/sentiment, this only fires paired with the asset's own
  // price actually being stretched toward a recent extreme (rangePos),
  // same "never fire on one signal alone" discipline as reversal/fibonacci.
  // Source differs by kind (Deribit DVOL for crypto — BTC/ETH only, the
  // only two currencies it publishes; Yahoo's front-month ATM-ish options
  // IV for stocks) but both land in the same iv_daily archive and the same
  // m.ivPercentile field (buildCryptoMetrics/buildStockMetrics), so no
  // kind-specific branching is needed here at all.
  if (m.ivPercentile != null && m.rangePos != null) {
    if (m.ivPercentile >= 0.8 && m.rangePos <= 0.15) push('impliedvol', 0.7, 1, `implied vol at its own ${(m.ivPercentile * 100).toFixed(0)}th pct near a recent low, fear priced in`);
    else if (m.ivPercentile >= 0.8 && m.rangePos >= 0.85) push('impliedvol', 0.7, -1, `implied vol at its own ${(m.ivPercentile * 100).toFixed(0)}th pct near a recent high, euphoria priced in`);
    else push('impliedvol', 0.7, 0, null);
  } else {
    push('impliedvol', 0.7, null, null);
  }

  // T25 earnings risk: not a directional call — a flag. When this stock's
  // next reported earnings date falls inside the technique's own horizon
  // window (below), an active call in that window is exposed to gap risk
  // an ordinary technical read doesn't price in, so this votes neutral
  // (dir 0) rather than staying silent, which dilutes confluence's total
  // weight and pulls conviction down without asserting a direction — the
  // same "suppress false confidence" idea as the significance guardrail,
  // applied per-event instead of per-sample. Stocks only (crypto has no
  // earnings calendar); always abstains outside the window or when Yahoo
  // has no estimate on file for this symbol (common for thinner names).
  if (kind === 'stock') {
    const earningsWindowDays = 3;
    const d = m.daysToEarnings;
    if (d != null && d >= 0 && d <= earningsWindowDays) {
      const daysLabel = d < 1 ? 'today' : `in ${Math.round(d)} day${Math.round(d) === 1 ? '' : 's'}`;
      push('earningsrisk', 0.6, 0, `earnings ${daysLabel} — elevated gap risk`);
    } else {
      push('earningsrisk', 0.6, null, null);
    }
  } else {
    push('earningsrisk', 0.6, null, null);
  }

  // T26 support/resistance break, with a calibrated typical move size (see
  // asset_sr_levels/sr_break_stats, computed daily by archive.mjs off the
  // permanent price archive — added after a post-mortem on the 2026-08-19
  // pump found BTC's composite score suppressed through the entire move by
  // chop-era blended technique_reliability; see schema.sql's docs on those
  // two tables for the full finding). A level only ever reaches
  // asset_sr_levels once price has reversed off it more than once
  // (SR_MIN_TOUCHES, archive.mjs) — a real, tested level, not an arbitrary
  // N-bar high/low the way the existing `range` technique's 20-bar
  // Donchian channel is (T7 above, unrelated and unchanged). Confirming,
  // not leading, same family as `range`/`structure`: this describes a
  // break that's already happened, it doesn't anticipate one. The buffer
  // below must stay in sync with archive.mjs's SR_BREAK_BUFFER_PCT — it's
  // what "broken" meant when sr_break_stats' calibration was computed, so
  // using a different one here would make the note's own numbers wrong.
  {
    const SR_LIVE_BREAK_BUFFER_PCT = 0.75;
    const levels = (srLevels && srLevels[m.symbol]) || [];
    let best = null;
    for (const lvl of levels) {
      const brokeDown = lvl.levelType === 'support' && m.price < lvl.level * (1 - SR_LIVE_BREAK_BUFFER_PCT / 100);
      const brokeUp = lvl.levelType === 'resistance' && m.price > lvl.level * (1 + SR_LIVE_BREAK_BUFFER_PCT / 100);
      if (!brokeDown && !brokeUp) continue;
      if (!best || lvl.touches > best.lvl.touches) best = { lvl, dir: brokeDown ? -1 : 1 };
    }
    if (best) {
      const lvlStr = best.lvl.level >= 1 ? best.lvl.level.toFixed(2) : best.lvl.level.toPrecision(3);
      const stat = srBreakStats && (srBreakStats[`${m.symbol}|24`] || srBreakStats[`${kind}|${best.lvl.levelType}|24`]);
      const note = stat
        ? `broke ${best.lvl.levelType} $${lvlStr} — historically ${stat.meanPct >= 0 ? '+' : ''}${stat.meanPct.toFixed(1)}% over 24h (${stat.n} prior break${stat.n === 1 ? '' : 's'})`
        : `broke ${best.lvl.levelType} $${lvlStr} (${best.lvl.touches} prior touches)`;
      push('srbreak', 1.0, best.dir, note);
    } else if (levels.length) {
      push('srbreak', 1.0, 0, null);
    } else {
      push('srbreak', 1.0, null, null);
    }
  }

  // T27 accumulation/distribution: fires WHILE price is still coiled,
  // unlike the 'obv' technique above (T9) which requires real c7 price
  // confirmation before it votes at all — this is deliberately its leading
  // counterpart, answering "is this asset quietly building pressure before
  // it moves" rather than "did volume confirm a move that already
  // happened." Coiled = Bollinger bands actively tightening (bb.squeezed,
  // and not yet releasing) or realized vol well under its own recent
  // baseline (volReg) — with price itself still flat (|chg7d| < 5%), so
  // this is a real base, not just a quiet hour inside an ongoing trend.
  // Within that state, OBV's own slope (used here with no price-
  // confirmation requirement, unlike T9) is the only available read on
  // which way the coiling is leaning — same 0.5 significance threshold T9
  // already uses for "a real lean, not noise."
  //
  // chg7d must be a real number, not merely "not big". Note the asymmetry
  // against the `?? 0` idiom used freely elsewhere in this function: in
  // every other case (`(c24 ?? 0) > 0`, `(m.slope ?? 0) < 0`) a missing
  // value defaults into making the condition FALSE, so the technique
  // abstains — the safe direction. Here the test is `|chg7d| < 5`, so a
  // missing value would default to 0 and assert the strongest possible
  // evidence of flatness. That is the same shape as the USDG bug fixed
  // 2026-08-31: an asset the engine knows nothing about being reported as
  // quietly coiling. A newly listed coin is both the likeliest source of
  // a missing chg7d and the worst place to invent a consolidation.
  if (m.obv != null && (m.bb || m.volReg != null)) {
    const coiled = ((m.bb && m.bb.squeezed && !m.bb.expanding) || (m.volReg != null && m.volReg <= 0.65))
      && Number.isFinite(m.chg7d) && Math.abs(m.chg7d) < 5;
    if (coiled && m.obv > 0.5) push('accum', 0.9, 1, 'coiled range, OBV building ahead of price');
    else if (coiled && m.obv < -0.5) push('accum', 0.9, -1, 'coiled range, OBV fading ahead of price');
    else push('accum', 0.9, 0, null);
  } else {
    push('accum', 0.9, null, null);
  }

  // T28 market-wide outlier: compares this asset's own recent move against
  // the broad crypto market's (marketReturn — MCAP:TOTAL's real figure
  // once it has enough days, else MCAP:BROAD's proxy composite; see
  // loadMarketReturn's docs, archive.mjs). Crypto only. Genuine
  // idiosyncratic strength/weakness — this asset moving well beyond what
  // the market itself is doing, not just riding it — reads differently
  // than a move fully explained by the market moving too, same
  // "decoupling from the benchmark is informative" reasoning the `dwell`
  // technique (T17) already uses against BTC/SPY specifically; this is
  // the market-wide counterpart. Both figures are 7-day, not 24h: the
  // daily-cadence market archive can be up to ~24h stale relative to this
  // hour's live m.chg7d, which would swamp a 24h comparison but is
  // negligible noise against a 7-day window.
  if (kind === 'crypto' && marketReturn && marketReturn.chg7d != null && m.chg7d != null) {
    const gap = m.chg7d - marketReturn.chg7d;
    const oppositeSign = Math.sign(m.chg7d) !== 0 && Math.sign(marketReturn.chg7d) !== 0 && Math.sign(m.chg7d) !== Math.sign(marketReturn.chg7d);
    if (gap >= 12 || (oppositeSign && m.chg7d >= 3)) push('mktoutlier', 0.8, 1, `up ${m.chg7d.toFixed(0)}% over 7d vs. the broad market's ${marketReturn.chg7d.toFixed(0)}%`);
    else if (gap <= -12 || (oppositeSign && m.chg7d <= -3)) push('mktoutlier', 0.8, -1, `down ${m.chg7d.toFixed(0)}% over 7d vs. the broad market's ${marketReturn.chg7d.toFixed(0)}%`);
    else push('mktoutlier', 0.8, 0, null);
  } else {
    push('mktoutlier', 0.8, null, null);
  }

  // T29 yield curve: the ONE hypothesis (of 19 tested) that survived
  // correlation-research.mjs's pooled + chronological-half-split guardrail
  // in its 2026-08-21 consolidation-then-breakout research pass — real,
  // both halves of history independently significant (z=-2.85 / z=-3.22):
  // the 2s10s Treasury yield spread moving more negative over the
  // preceding 5 days measurably precedes a crypto breakdown episode
  // (>=20% down within <=7 days). Pooled means: -0.003 on an ordinary day
  // vs. -0.029 in the 5 days before such an episode — -0.015 sits roughly
  // halfway, a real move past ordinary noise without requiring the full
  // extreme before firing (this needs to lead, not just confirm).
  // Deliberately asymmetric: the mirror hypothesis (spread rising before
  // a BULLISH episode) was also tested and did NOT clear the guardrail —
  // this only ever votes bearish, never bullish, and crypto only (the
  // spread-level tests, and stocks, weren't part of what validated).
  if (kind === 'crypto' && yieldSpreadChange && yieldSpreadChange.chg5d != null) {
    if (yieldSpreadChange.chg5d <= -0.015) push('yieldcurve', 0.8, -1, `2s10s spread moved ${yieldSpreadChange.chg5d.toFixed(2)}pts over 5d — historically precedes crypto weakness`);
    else push('yieldcurve', 0.8, 0, null);
  } else {
    push('yieldcurve', 0.8, null, null);
  }

  const directional = T.filter((t) => t.dir === 1 || t.dir === -1);
  if (directional.length >= 2 && comboReliability) {
    for (const t of directional) {
      t.w *= comboReinforcementMultiplier(comboReliability, m.symbol, t.id, t.dir, directional, kind, techniquePriors);
    }
  }

  return T;
}

export function confluence(m, kind, reliability, ctx = {}) {
  const { reliabilityByHorizon } = ctx;
  const T = evaluateTechniques(m, kind, reliability, ctx);
  const applicable = T.filter(t => t.dir !== null);
  const totalW = applicable.reduce((a, t) => a + t.w, 0) || 1;
  let bullW = 0, bearW = 0, bullN = 0, bearN = 0;
  for (const t of applicable) {
    if (t.dir === 1) { bullW += t.w; bullN++; }
    else if (t.dir === -1) { bearW += t.w; bearN++; }
  }
  let long = 100 * (bullW - 0.5 * bearW) / totalW;
  let short = 100 * (bearW - 0.5 * bullW) / totalW;

  // Both former "setup extremity" kickers were removed 2026-09-06 after being
  // measured against this project's own daily archive. They were never
  // evidence-derived — they encoded the textbook contrarian reading of an
  // extended move — and both were inverted against 8+ years of realized
  // forward returns:
  //
  //   short += 10 when chg7d >= 45 (crypto)
  //     crypto, 2018+, vol > $1M, n=4,572 : +9.97% mean forward 7d return
  //     vs a +1.21% base rate. Restricted to 20 majors that existed in 2018
  //     and still exist (no survivorship selection at all), n=635: +5.87%
  //     vs a +0.98% base rate. The stock form of the same rule (huge=22),
  //     n=1,825 since 2010: +2.32% vs a +0.64% base rate.
  //     The single most bullish screenable condition in the archive was
  //     adding ten points to the SHORT score.
  //
  //   long += 8 when chg30d < -15 and chg7d > 0 and rsi < 55
  //     crypto, n=16,189: -1.08% mean forward 7d return vs +1.21% base.
  //     Majors only, n=3,343: -0.95% vs +0.98%. Stocks, n=3,687: +0.84%
  //     vs +0.64%, i.e. no edge. A falling asset that has ticked up for a
  //     few days is not a bottom; it is the middle of the distribution.
  //
  // Note both conditions' *hit rates* sit within a point or two of the base
  // rate (chg7d >= 45 resolves up 47.9% of the time against a 46.6% base).
  // The entire effect is in the size of the move, not its frequency, which
  // is why a direction-accuracy scoreboard never flagged either rule. See
  // xsForecast below for the lane that measures magnitude directly.
  //
  // They are deleted rather than sign-flipped on purpose: a magnitude effect
  // does not belong in a direction vote at all, and flipping would just be
  // the same category error pointed the other way.

  const notes = (dir) => applicable
    .filter(t => t.dir === dir && t.note)
    .sort((a, b) => b.w - a.w)
    .slice(0, 3)
    .map(t => t.note);

  return {
    long: clamp(Math.round(long)),
    short: clamp(Math.round(short)),
    bull: bullN,
    bear: bearN,
    total: applicable.length,
    longNotes: notes(1),
    shortNotes: notes(-1),
    longHorizon: horizonEstimate(applicable, 1, m.symbol, reliabilityByHorizon, kind, ctx.directionBaselines),
    shortHorizon: horizonEstimate(applicable, -1, m.symbol, reliabilityByHorizon, kind, ctx.directionBaselines),
    // Directional-only (dir 0/null are not falsifiable predictions), for
    // scripts/reliability.mjs to log and later score against actual outcomes.
    // Not part of the served payload — rankBoards/buildPayload strip this
    // into a separate log structure before the payload goes to KV.
    votes: applicable.filter(t => t.dir === 1 || t.dir === -1).map(t => ({ id: t.id, dir: t.dir }))
  };
}

// One directional read per asset, distinct from the long/short pair above
// (those are independent bullish-lean/bearish-lean scores, not a
// complementary pair — an asset can score high on both at once). This is
// "which way does this asset's confluence actually point, if either,"
// used to log a single composite vote per asset per run and to size its
// logged range prediction (see rankBoards) — the basis for the per-asset
// track record surfaced once enough of these have matured. Null when
// neither side leads: an exact tie carries no falsifiable direction to
// log, same abstain logic as any per-technique vote.
export function compositeCall(c) {
  if (!c || c.long === c.short) return null;
  return c.long > c.short ? { dir: 1, score: c.long } : { dir: -1, score: c.short };
}

// Finds every point where this ONE symbol's own logged composite-call
// history reversed direction — user-requested 2026-08-22, grounded in a
// real live case (WLFI: called a bottom a few hours before switching to
// breakdown risk). compositeCall's dir is always +-1, never 0 (an exact
// tie logs nothing at all — see its own docs), so a flip is simply two
// chronologically ADJACENT rows whose dir differs; nothing more elaborate
// is needed to define one. `rows`: this symbol's own composite rows,
// [{run_at, dir, score}], any order (sorted internally) — the caller
// reads these straight from technique_votes WHERE technique_id='composite'
// (reliability.mjs's detectAndLogCallFlips), not a new log: the composite
// call was already being recorded every run for the calibration curve
// (logRun/evaluateMatured), this just reads that existing history from a
// new angle instead of adding a parallel one.
export function detectCallFlips(rows) {
  const sorted = rows.slice().sort((a, b) => (a.run_at < b.run_at ? -1 : a.run_at > b.run_at ? 1 : 0));
  const flips = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i];
    if (cur.dir === prev.dir) continue;
    const hoursBetween = (new Date(cur.run_at) - new Date(prev.run_at)) / 3600000;
    flips.push({
      priorRunAt: prev.run_at, priorDir: prev.dir, priorScore: prev.score,
      newRunAt: cur.run_at, newDir: cur.dir, newScore: cur.score,
      hoursBetween
    });
  }
  return flips;
}

// ----------------------------- FETCH HELPERS --------------------------------

async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept': 'application/json,text/plain,*/*', ...(opts.headers || {}) }
    });
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, opts) {
  const res = await fetchWithTimeout(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}`);
  return res.json();
}

async function fetchText(url, opts) {
  const res = await fetchWithTimeout(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}`);
  return res.text();
}

export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx]); }
      catch (e) { out[idx] = { _error: String((e && e.message) || e), _item: items[idx] }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// Batched-with-pauses pool, distinct from pool() above: CoinGecko's free
// public tier has no documented per-minute rate limit, and issuing ~100
// per-coin history calls at plain concurrency risks silent 429s. This trades
// a slower build (still fine under GitHub Actions, no wall-clock pressure
// like a Worker request has) for staying well under any plausible limit.
export async function poolPaced(items, batchSize, delayMs, fn) {
  const out = new Array(items.length);
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const results = await Promise.all(batch.map((item) =>
      fn(item).catch((e) => ({ _error: String((e && e.message) || e), _item: item }))
    ));
    for (let j = 0; j < results.length; j++) out[i + j] = results[j];
    if (i + batchSize < items.length) await new Promise((r) => setTimeout(r, delayMs));
  }
  return out;
}

// ----------------------------- DATA SOURCES ---------------------------------

// CoinGecko's free tier rate-limits by IP, and CI runners share heavily
// used IP ranges — the same reasoning getCryptoDailyHistory's own retry
// was written for, below. This call had no retry at all, which is how a
// single 429 took down the whole Signals Daily job on both 2026-08-31 and
// 2026-09-01: daily-refresh.mjs calls this first, so one rate-limited
// response aborted the run before any of the sentiment/lead-lag/composite
// work behind it could start.
//
// Shared rather than a second hand-copied backoff loop, and now also used
// by scripts/retrospective.mjs, which makes the same class of call on its
// own daily schedule and would have inherited the identical failure.
export const COINGECKO_BACKOFFS_MS = [3000, 6000, 12000];

// Is this failure worth asking again about?
//
// The original rule here was "429 and nothing else", on the reasoning that a
// 404 or a malformed payload will not fix itself and retrying it only turns a
// fast, legible failure into a slow one. That reasoning is right about 4xx and
// wrong about everything else, because it treats "not 429" as "the server
// answered and meant it". A 502 from CoinGecko's edge, a 503 while it sheds
// load, or a dropped connection are all transient by definition — and on the
// free tier they are ordinary, not exceptional.
//
// The cost of getting this wrong is asymmetric and was being paid daily: these
// jobs make their wide market scan FIRST, so a single unretried blip aborts the
// whole run before any of the work behind it starts, and a daily cron turns
// that into a 24-hour feedback loop.
//
// Retried: 429, any 5xx, and transport-level failures (DNS, reset, timeout —
// these surface as a TypeError or AbortError with no "HTTP nnn" prefix).
// Not retried: every other 4xx. A 404 still fails fast, as it should.
export function isRetryableFetchError(e) {
  const message = String((e && e.message) || e);
  const status = /^HTTP (\d{3})/.exec(message);
  if (!status) return true;              // no HTTP status => transport failure
  const code = Number(status[1]);
  return code === 429 || code >= 500;
}

// CoinGecko stopped answering /coins/markets and /simple/price without a key
// on 2026-09-29: a CloudFront 403, from GitHub's runners and from a home IP
// alike, first seen about 04:00 UTC. /global, /search/trending and
// market_chart still answer anonymously. The hourly build lost every crypto
// asset and served carried-forward boards for hours until it sent the Demo
// key, the same one the archive jobs already pass.
//
// The key comes from COINGECKO_API_KEY in Node, i.e. the Actions jobs. The
// Worker has no `process` and no such secret, so its /api/prices call stays
// keyless on purpose: it refetches about once a minute, the Demo plan caps
// calls per month, and that budget belongs to the build. Binance's global
// book serves most of those live ticks anyway (binanceGlobalTicker24hr).
export function coingeckoHeaders(key = (typeof process !== 'undefined' && process.env && process.env.COINGECKO_API_KEY) || '') {
  return key ? { 'x-cg-demo-api-key': key } : {};
}

export async function fetchJsonRetryingTransient(url, backoffsMs = COINGECKO_BACKOFFS_MS, opts) {
  let lastErr;
  for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
    try {
      return await fetchJson(url, opts);
    } catch (e) {
      lastErr = e;
      if (!isRetryableFetchError(e) || attempt === backoffsMs.length) break;
      await new Promise((r) => setTimeout(r, backoffsMs[attempt]));
    }
  }
  throw lastErr;
}

// CoinGecko caps per_page at 250, so a CRYPTO_UNIVERSE above that has to page.
// Pages are fetched SEQUENTIALLY, not in parallel: two simultaneous calls from
// a shared CI IP is exactly the burst shape that gets this project throttled
// (see CRYPTO_HISTORY_BATCH's note), and one extra second on an hourly build is
// not worth the risk.
//
// A page that fails does NOT fail the build. The first page is the one that
// matters — it carries every large-cap and every favorite — so a later page
// returning nothing degrades coverage for that run and leaves the rest intact,
// rather than throwing away a good page 1 because page 2 was rate-limited.
export const CRYPTO_MARKETS_PAGE_SIZE = 250;
// Whether a coin enters the scored universe at all. Extracted from buildPayload
// so the rule can be tested directly rather than only through a full build.
//
// Three tiers, in order:
//   favorite            always, bypassing both the floors and the tail gate
//   rank <= CRYPTO_CHEAP_TAIL_RANK   floors only, unchanged behaviour
//   rank >  that rank   floors AND a ticker-keyed venue that serves it free
//
// The last tier is the economics of the 250 -> 500 widening; see
// CRYPTO_CHEAP_TAIL_RANK for the measurements behind it. An unknown or missing
// rank is treated as in-range rather than tail, so a coin CoinGecko failed to
// rank is judged on its floors like it always was instead of being silently
// dropped by a field it never had.
//
// An empty `binancePairs` (its discovery call failed this run) makes the tail
// gate reject everything past the boundary, which degrades to exactly the
// pre-widening universe. That is the right failure: the tail is only admitted
// because it is cheap, and it is only cheap if that venue answered.
//
// Since 2026-10-04 (owner's call, to cut the Cloudflare bill) a fourth rule sits
// above the rank tiers: a coin Binance global lists neither as a spot USDT pair
// nor as a perpetual is not admitted at any rank. Those were ~115 symbols
// (exchange tokens like OKB/CRO/KCS/HTX, tokenized stocks, Bittensor subnets,
// pegged coins) that no bot here can trade, paid for in daily bars, hourly votes
// and ledger rows. Perp-only coins (XMR, KAS, FARTCOIN...) stay: they trade on
// Binance futures. See binanceGlobalTradable for the fail-open contract.
export function admitsCryptoCandidate(coin, { favorite = false, binancePairs = null, binancePerps = null } = {}) {
  if (!coin) return false;
  if (favorite) return true;
  if (!((coin.market_cap || 0) >= CRYPTO_MIN_MCAP && (coin.total_volume || 0) >= CRYPTO_MIN_VOLUME)) return false;
  if (binanceGlobalTradable(coin.symbol, { spot: binancePairs, perps: binancePerps }) === false) return false;
  const rank = Number(coin.market_cap_rank);
  if (!Number.isFinite(rank) || rank <= CRYPTO_CHEAP_TAIL_RANK) return true;
  const pairs = binancePairs instanceof Set ? binancePairs : new Set();
  return pairs.has(String(coin.symbol || '').toUpperCase());
}

// true / false when both Binance listings answered this run, null when either
// lookup failed. Callers treat null as "keep the coin": one failed fetch must
// not drop a third of the universe for an hour and then re-add it with a gap.
export function binanceGlobalTradable(symbol, { spot = null, perps = null } = {}) {
  if (!(spot instanceof Set) || !spot.size || !(perps instanceof Set) || !perps.size) return null;
  const sym = String(symbol || '').toUpperCase();
  const venue = BINANCE_TICKER_ALIASES[sym] || sym;
  return spot.has(sym) || perps.has(sym) || spot.has(venue) || perps.has(venue);
}

// Coins Binance lists under a different ticker from CoinGecko's. Found
// 2026-10-04 by matching the 115 purge candidates to Binance by CoinGecko coin
// id (/exchanges/binance/tickers), not by ticker: exactly these three trade.
export const BINANCE_TICKER_ALIASES = Object.freeze({ BEAM: 'BEAMX', RON: 'RONIN', BTT: 'BTTC' });

// Binance USD-M perpetuals, read from the website's copy of the futures listing.
// fapi.binance.com answers HTTP 451 to US addresses, GitHub's runners included;
// www.binance.com serves the same document (checked 2026-10-04: byte-identical
// to the Oracle host's fapi read). Bases are normalised past the 1000x, 1000000x
// and 1M contract scaling, so 1000PEPE counts as PEPE and 1MBABYDOGE as BABYDOGE.
export const BINANCE_PERP_LISTING_URL = 'https://www.binance.com/fapi/v1/exchangeInfo';
export function perpBasesFromExchangeInfo(j) {
  const set = new Set();
  for (const s of (j && j.symbols) || []) {
    if (s.status !== 'TRADING' || s.contractType !== 'PERPETUAL' || !s.baseAsset) continue;
    const base = String(s.baseAsset).toUpperCase();
    set.add(base);
    const m = /^(1000000|1000|1M)(.+)$/.exec(base);
    if (m) set.add(m[2]);
  }
  return set;
}
export async function binanceGlobalPerpBases() {
  return perpBasesFromExchangeInfo(await fetchJson(BINANCE_PERP_LISTING_URL));
}

export async function getCryptoMarkets() {
  const pages = Math.max(1, Math.ceil(CRYPTO_UNIVERSE / CRYPTO_MARKETS_PAGE_SIZE));
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const url = 'https://api.coingecko.com/api/v3/coins/markets'
      + `?vs_currency=usd&order=market_cap_desc&per_page=${CRYPTO_MARKETS_PAGE_SIZE}&page=${page}`
      + '&sparkline=true&price_change_percentage=1h,24h,7d,30d';
    try {
      const rows = await fetchJsonRetryingTransient(url, COINGECKO_BACKOFFS_MS, { headers: coingeckoHeaders() });
      if (!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if (rows.length < CRYPTO_MARKETS_PAGE_SIZE) break;
    } catch (e) {
      if (page === 1) throw e;
      console.warn(`crypto markets page ${page} unavailable (${(e && e.message) || e}) — continuing with ${out.length} coins`);
      break;
    }
  }
  return out.slice(0, CRYPTO_UNIVERSE);
}

// Real daily bars (close + volume) per coin, so crypto's indicators mean the
// same thing they do for equities — "RSI(14)" computed off 14 hourly points
// (the old sparkline-only approach) is a materially different, noisier
// number than the conventional daily RSI(14). Free tier auto-returns daily
// granularity for days > 90; https://docs.coingecko.com/reference/coins-id-market-chart.
//
// Retries on 429 specifically (with backoff): CI runners share IP ranges
// that are already heavily used against CoinGecko's free tier, so a burst
// of ~100 per-coin calls is more likely to get rate-limited here than the
// same calls from an arbitrary residential IP — worth one or two retries
// before giving up and falling back to the 7-day sparkline for that coin.
// The forecast ledger keys crypto by symbol. Distinct IDs sharing a ticker
// cannot safely share one return, calibration or forecast. Keep known primary
// IDs for the tracked universe and surface other collisions for review.
const FORECAST_IDS = new Map(Object.entries({
  BTC:'bitcoin', ETH:'ethereum', SOL:'solana', XRP:'ripple', XLM:'stellar',
  HYPE:'hyperliquid', HBAR:'hedera-hashgraph', ARB:'arbitrum', NEAR:'near',
  BNB:'binancecoin', TRX:'tron', DOGE:'dogecoin', ZEC:'zcash', LINK:'chainlink'
}));
export function uniqueForecastCoins(rows) {
  const groups = new Map();
  for (const row of rows) {
    const sym = String(row.symbol || '').toUpperCase();
    if (!sym || !row.id) continue;
    if (!groups.has(sym)) groups.set(sym,new Map());
    const group = groups.get(sym);
    if (!group.has(row.id)) group.set(row.id,row);
  }
  const coins=[], ambiguous=[];
  for (const [sym, group] of groups) {
    const primary = FORECAST_IDS.get(sym);
    if (group.size>1 || (primary && !group.has(primary))) ambiguous.push(sym);
    const chosen = primary ? group.get(primary) : group.size===1 ? group.values().next().value : null;
    if (chosen) coins.push(chosen);
  }
  return {coins,ambiguous};
}

// Ticker-identified series must agree with the coin-specific market price.
// A missing day in the latest 30 would silently turn a multi-day move into
// a single daily return. Reject that source and let the next supplier try.
export function validateCryptoSeries(bars, ref, nowMs, source) {
  const day=86400000;
  if (bars.length<60) throw Error('thin daily history for '+source);
  if (!Number.isFinite(ref)||ref<=0) throw Error('no reference price for '+source);
  const recent = Math.floor(nowMs/day)-Date.parse(bars.at(-1).date)/day;
  if (!(recent>=0 && recent<BINANCE_DAILY_MAX_STALE_DAYS)) throw Error('stale or future series for '+source);
  const ratio=bars.at(-1).close/ref;
  if (!(ratio>=1/1.5 && ratio<=1.5)) throw Error('different asset or price disagreement for '+source);
  let prev;
  for (let i=0;i<bars.length;i++) {
    const {date,close,high,low}=bars[i], t=Date.parse(date);
    if (!Number.isFinite(t) || t%day!==0 || t<=prev) throw Error('invalid or duplicate date for '+source);
    if (i>bars.length-30 && t-prev!==day) throw Error('recent history gap for '+source);
    if (!Number.isFinite(close)||close<=0||
        (high!=null && (!Number.isFinite(high)||high<close))||
        (low!=null && (!Number.isFinite(low)||low<=0||low>close))) throw Error('invalid daily prices for '+source);
    prev=t;
  }
}

export async function getCryptoDailyHistory(id, days = CRYPTO_HISTORY_DAYS, nowMs = Date.now(), refPrice = undefined) {
  const url = `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id)}/market_chart`
    + `?vs_currency=usd&days=${days}&interval=daily`;
  const backoffsMs = [3000, 6000];
  let lastErr;
  for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
    try {
      const j = await fetchJson(url);
      const points = [], volumesByTime = new Map(j?.total_volumes || []);
      for (const [t, close] of j?.prices || []) {
        const last=points.at(-1);
        if (!Number.isSafeInteger(t) || t>nowMs+60000 || (last&&t<=last.t)) throw Error('invalid price time for '+id);
        const date=new Date(t).toISOString().slice(0,10);
        // CoinGecko appends the latest quote to its midnight samples.
        // Count a UTC date once and match volume by timestamp, never position.
        if (last?.date===date) {
          if (date!==new Date(nowMs).toISOString().slice(0,10)) throw Error('duplicate daily history for '+id);
          points.pop();
        }
        points.push({t,date,close});
      }
      const bars=points.map(({date,close})=>({date,close}));
      validateCryptoSeries(bars,refPrice===undefined?bars.at(-1)?.close:refPrice,nowMs,id);
      const vols=points.map(p=>volumesByTime.get(p.t)), times=points.map(p=>p.t);
      const aligned=vols.every(v=>Number.isFinite(v)&&v>=0);
      return {bars,closes:points.map(p=>p.close),priceTimes:times,
        volumes:aligned?vols:null,volumeTimes:aligned?times:[]};
    } catch (e) {
      lastErr = e;
      const is429 = /^HTTP 429/.test(String(e && e.message));
      if (!is429 || attempt === backoffsMs.length) break;
      await new Promise((r) => setTimeout(r, backoffsMs[attempt]));
    }
  }
  throw lastErr;
}

// Live spot price + 24h change for a batch of CoinGecko ids in one call —
// used by the /api/prices route for between-build price ticks, distinct
// from getCryptoMarkets (which the hourly build uses for the full metrics
// set). Never throws on a bad/missing id: just omits it from the result,
// since one delisted or renamed id shouldn't take down every other price.
export async function coingeckoSimplePrice(ids) {
  if (!ids.length) return {};
  const url = 'https://api.coingecko.com/api/v3/simple/price'
    + `?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`;
  const j = await fetchJson(url, { headers: coingeckoHeaders() });
  const out = {};
  for (const id of ids) {
    const v = j && j[id];
    if (v && v.usd != null) out[id] = { price: v.usd, chg24h: v.usd_24h_change != null ? v.usd_24h_change : null, ...(v.last_updated_at > 0 ? { at: v.last_updated_at * 1000 } : {}) };
  }
  return out;
}

// Binance GLOBAL market data, after all — user-requested 2026-08-31.
//
// api.binance.com itself stays out of reach: every one
// of its hosts is geo-blocked from this project's infra, re-confirmed the
// same day (api.binance.com, api1.binance.com, api-gcp.binance.com,
// fapi.binance.com — all HTTP 451). What had been missed is that Binance
// publishes the identical read-only /api/v3 market-data surface on a
// separate public data host that is NOT geo-blocked, and it answers 200
// from here: data-api.binance.vision. Same klines/exchangeInfo/ticker
// endpoints, same global order book behind them, no key, no account.
//
// "From here" is GitHub Actions and the trading host. The Worker itself gets
// HTTP 403 for every request to it (measured 2026-12-20, at least 12-13 on):
// Worker code must read the host's relayed copy, see relayed().
//
// Worth the addition because the difference in what the two venues can
// see is not marginal. Checked on ARB during the 2026-08-31 move that
// prompted this work, hour by hour:
//
//   Binance.US    17:00 bar = 5,504 units, and 14 of the preceding 24
//                 hourly bars had literally ZERO volume
//   Binance global 17:00 bar = 24,649,023 units / $2.25M / 11,955 trades
//
// The intraday leg was reading a venue where the move did not happen.
// Global also lists 485 TRADING USDT pairs against Binance.US's far
// smaller set, which is what lets the retrospective (scripts/
// retrospective.mjs) reconstruct movers that were never in the ranked
// universe at all — OP, CRV and JASMY on 2026-08-31 all trade here and
// none trade usefully on Binance.US.
//
// Read-only and unauthenticated by design: this host serves market data
// only, so it can never be used for the trading-bot's order flow (that
// stays on its own authenticated endpoint).
export const BINANCE_GLOBAL_BASE = 'https://data-api.binance.vision/api/v3';

// Which base symbols have a live USDT pair on Binance global, as a Set of base
// assets. Rejects only when the fetch itself does.
export async function binanceGlobalTradablePairs() {
  const j = await fetchJson(`${BINANCE_GLOBAL_BASE}/exchangeInfo`);
  const set = new Set();
  for (const s of (j && j.symbols) || []) {
    if (s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.baseAsset) set.add(s.baseAsset.toUpperCase());
  }
  return set;
}

// Last price and 24h change for a batch of base symbols on Binance global. One
// unlisted pair fails the whole batch, so callers pass only symbols the hourly
// build has just read daily bars for. A zero price is not a price.
// closeTime moves on without a trade in a thin pair (measured 2026-12-20: 41 s
// against a last trade 17 minutes back), so a pair must trade often enough for
// its last price to be recent. The thinnest coin on the boards did 1,957 a day.
export const BINANCE_LIVE_MIN_TRADES_24H = 500;

// Binance refuses Cloudflare's network (HTTP 403, every day checked up to
// 2026-12-20), so the trading host stores its prices in D1 each minute
// (scripts/quote-relay.mjs). A row that is missing, old or from the future is
// null here, and the caller falls back.
const RELAY_MAX_AGE_MS = 5 * 60_000;
// D1 refuses everyone while the hourly build runs its long scans ("overloaded.
// Too many resources consumed within a 10 second window": 38 refused reads on
// 2026-12-22). The cron can wait that window out; a page request cannot. All
// reads of one cron tick share one deadline (`retryUntil`, by the real clock).
export const RELAY_WAIT_MS = 20_000;
const RELAY_RETRY_MS = Object.freeze([1000, 4000, 8000]);
const d1Busy = (error) => /overloaded|too many (requests|resources)|\b7429\b/i.test(String(error?.message || error));
export async function relayed(...args) {
  return (await relayedRow(...args))?.body ?? null;
}
// With the time it was stored, for a caller that waits on something else before using it.
async function relayedRow(env, name, nowMs = Date.now(), maxAgeMs = RELAY_MAX_AGE_MS, retryUntil = 0) {
  if (!env?.FCS_DB) return null;
  const started = Date.now();
  const read = async (tries = 0) => {
    try { return await env.FCS_DB.prepare('SELECT observed_at, body FROM live_quotes WHERE name = ?').bind(name).first(); }
    catch (error) {
      const wait = RELAY_RETRY_MS[tries];
      if (!wait || !d1Busy(error) || Date.now() + wait > retryUntil) throw error;
      await new Promise((done) => setTimeout(done, wait));
      return read(tries + 1);
    }
  };
  try {
    const row = await read();
    const at = Date.parse(row?.observed_at), age = nowMs + (Date.now() - started) - at; // the wait counts
    if (!(age >= -LIVE_QUOTE_MAX_AHEAD_MS && age <= maxAgeMs)) throw new Error(row ? `stored at ${row.observed_at}` : 'no row');
    return { at, body: JSON.parse(row.body) };
  } catch (error) {
    console.error(`Relayed ${name} not usable:`, error.message);
    return null;
  }
}

// Direct call, for code that runs where Binance answers (Node) and as a last try.
export async function binanceGlobalTicker24hr(baseSymbols) {
  if (!baseSymbols.length) return {};
  const pairs = [...new Set(baseSymbols.map((s) => `${s.toUpperCase()}USDT`))]; // a repeated pair is refused too (two AERO listings, 2026-12-20)
  const j = await fetchJson(`${BINANCE_GLOBAL_BASE}/ticker/24hr?type=MINI&symbols=${encodeURIComponent(JSON.stringify(pairs))}`);
  const out = {};
  for (const t of Array.isArray(j) ? j : []) {
    if (!t.symbol || !t.symbol.endsWith('USDT') || t.count < BINANCE_LIVE_MIN_TRADES_24H) continue;
    const price = parseFloat(t.lastPrice), open = parseFloat(t.openPrice);
    if (price > 0) out[t.symbol.slice(0, -4)] = { price, chg24h: open > 0 ? (price / open - 1) * 100 : null, ...(t.closeTime > 0 ? { at: t.closeTime } : {}) };
  }
  return out;
}

// Hourly (or any-interval) bars for one base symbol from Binance global.
// Returns oldest-first rows carrying quote volume and trade count as well
// as price, because those two are the actual signal in the retrospective
// work: a 21.9x surge in QUOTE volume is what preceded ARB's move, and
// base-unit volume alone would not have said the same thing on a token
// whose price was simultaneously moving 30%.
export async function binanceGlobalKlines(baseSymbol, interval = '1h', limit = 200) {
  const pair = `${String(baseSymbol).toUpperCase()}USDT`;
  const url = `${BINANCE_GLOBAL_BASE}/klines?symbol=${encodeURIComponent(pair)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const j = await fetchJson(url);
  if (!Array.isArray(j)) return [];
  return j.map((r) => ({
    openTime: new Date(r[0]).toISOString(),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
    quoteVolume: Number(r[7]),
    trades: Number(r[8])
  })).filter((b) => Number.isFinite(b.close) && b.close > 0);
}

// A second, independent supplier of the same daily series getCryptoDailyHistory
// returns, in the identical { closes, volumes, bars } shape so callers never
// branch on which venue answered.
//
// Why a second supplier at all: CoinGecko's free tier rate-limits per IP, and
// this engine runs on GitHub Actions' shared runner ranges. The 2026-09-05
// 20:00Z build landed 32 of 70 per-coin histories — 38 coins 429'd — and since
// the queue order was just CoinGecko's market-cap page, WHICH 38 was close to a
// coin toss. That is how SOL, XLM, XRP and HYPE fell out of FAVORITE_SYMBOLS'
// pinned board that build: nothing about the model rejected them, their data
// fetch simply lost a lottery. Retrying the same rate-limited host harder does
// not fix a per-IP budget; asking a different host does. Binance's public data
// mirror (see BINANCE_GLOBAL_BASE) is unauthenticated, not geo-blocked here,
// and its 1d closes were verified against CoinGecko's same-day values for the
// whole favorites set on 2026-09-05 — BTC 79748 vs 79763, XRP 1.4173 vs 1.4175,
// SOL 103.43 vs 103.44, XLM 0.1844 vs 0.1845, HBAR 0.08086 vs 0.0808. Inside
// 0.03% on every one, i.e. the same asset, not a lookalike.
//
// `refPrice` is the caller's already-known spot price and is REQUIRED, because
// a base ticker is not a globally unique asset id: this is the exact shape of
// the HYPE/SUI/UNI defect archive.mjs' isYahooCryptoDataTrustworthy was written
// for, where a venue's same-named series belonged to a different token
// entirely. Rather than import that (worker.js is what every script imports
// FROM, never the reverse), the same two tests are applied here — the newest
// bar must be recent, and within 1.5 times the price we already
// hold — so a collision is rejected instead of quietly entering the model.
export const BINANCE_DAILY_MAX_STALE_DAYS = 2; // exclusive UTC day distance
export async function binanceGlobalDailyHistory(baseSymbol, refPrice, days = CRYPTO_HISTORY_DAYS, nowMs = Date.now()) {
  const rows = await binanceGlobalKlines(baseSymbol, '1d', days);
  const bars = rows.map((b) => ({
    date: b.openTime.slice(0, 10),
    close: b.close,
    // Binance carries real high/low, which CoinGecko's free market_chart does
    // not (see migrations/0004_asset_daily_range.sql — close-only bars are
    // exactly why HYPE has no measured daily range). Kept rather than dropped
    // to match the CoinGecko shape: it is real data, and nothing downstream is
    // harmed by a bar knowing more than the minimum.
    high: b.high,
    low: b.low
  })).filter((b) => Number.isFinite(b.close) && b.close > 0);
  if (bars.length < 60) throw new Error(`thin daily history for ${baseSymbol} (binance)`);
  validateCryptoSeries(bars,refPrice,nowMs,baseSymbol+' (binance)');
  if (rows.some(b=>!(b.open>0 && b.open<=b.high && b.open>=b.low))) throw Error('invalid daily open for '+baseSymbol);
  const volumes = rows.map(b => b.volume).filter(v => Number.isFinite(v) && v>=0);
  return {
    closes: bars.map((b) => b.close),
    volumes: volumes.length === bars.length ? volumes : null,
    bars
  };
}

// A failed daily-history fetch worth asking about again. Same distinction
// getCryptoDailyHistory's own backoff already draws, lifted out so the
// favorites rescue pass in buildPayload can apply it too: rate limiting and
// server/transport faults are conditions of the moment, while a 404 or a series
// that is genuinely too short is a fact about the coin and will read the same
// on the next call.
export function isRetryableHistoryFailure(result) {
  if (!result || !result._error) return false;
  const msg = String(result._error);
  if (/^HTTP 429/.test(msg) || /^HTTP 5\d\d/.test(msg)) return true;
  if (/^HTTP \d/.test(msg)) return false;
  return !/^thin daily history/.test(msg); // no HTTP status at all: timeout/network
}

// A THIRD independent supplier of the same daily series, in the same shape as
// getCryptoDailyHistory and binanceGlobalDailyHistory. Yahoo quotes most
// listed coins as `<TICKER>-USD`, and scripts/backfill-history.mjs has been
// using exactly this source (with exactly these guards, its
// isYahooCryptoDataTrustworthy) to build the permanent archive since it was
// written — this is that same already-proven path, made available to the
// hourly build instead of only the daily archive job.
//
// Why a third one: Binance global lists 108 of the 168 qualifying coins in the
// widened universe. Measured live on the remaining 60, Yahoo answers for 30 of
// them in 0.8s — assets like XMR, CRO, KAS, FLR and BSV that are simply not on
// Binance and would otherwise have to queue behind CoinGecko's rate limiter.
//
// `refPrice` is REQUIRED for the same reason binanceGlobalDailyHistory
// requires it, and the same two tests are applied: a ticker is not a globally
// unique asset id. That is not theoretical here — the same live sweep had
// Yahoo return a series ~10,600x off spot for AERO and ~16x off for REAL, both
// correctly rejected by the ratio test below rather than entering the model as
// that coin's price history.
export async function yahooCryptoDailyHistory(baseSymbol, refPrice, days = CRYPTO_HISTORY_DAYS, nowMs = Date.now()) {
  const sym = String(baseSymbol || '').toUpperCase();
  // Yahoo takes a named range, not a day count. Ask for the smallest range
  // that covers `days` so a 365-day request doesn't drag 10 years of bars.
  const range = days <= 365 ? '2y' : days <= 730 ? '5y' : '10y';
  const r = await yahooDaily(`${sym}-USD`, range);
  const bars = [];
  for (let i = 0; i < r.closes.length; i++) {
    bars.push({ date: r.dates[i], close: r.closes[i], high: r.highs[i], low: r.lows[i] });
  }
  const trimmed = bars.slice(-days);
  if (trimmed.length < 60) throw new Error(`thin daily history for ${sym} (yahoo)`);
  validateCryptoSeries(trimmed,refPrice,nowMs,sym+' (yahoo)');
  const volumes = r.volumes.slice(-trimmed.length);
  return {
    closes: trimmed.map((b) => b.close),
    volumes: volumes.length === trimmed.length ? volumes : null,
    bars: trimmed
  };
}

// How many coins the pooled (non-CoinGecko) tiers fetch at once. Binance's
// public data mirror and Yahoo's chart endpoint both answered a full
// 168-coin sweep at this concurrency without a single rate-limit response
// (Binance: 108 series in 7.9s, peak used-weight 80 of the 6000/min ceiling;
// Yahoo: 30 series in 0.8s). Deliberately NOT the CoinGecko treatment — the
// whole point of these tiers is that they are not the rate-limited host.
const CRYPTO_HISTORY_POOL = 6;

// Where a coin's daily bars actually came from, in the order they are tried.
// Order is by cost to the one supplier that rations us, not by preference:
// tiers 1 and 2 are effectively free and answer in seconds, so everything they
// can serve is served there, and CoinGecko's paced queue is left to handle only
// what genuinely has no other source.
//
// The prior design ran every qualifying coin through CoinGecko's paced queue
// and nothing else. That is what capped the live boards at 36 of 71 qualifying
// coins (health.crypto_daily_ok=36 / crypto_daily_total=70 on the 2026-09-06
// 05:00Z build): roughly half the queue 429'd, and WHICH half was close to a
// coin toss — the same lottery binanceGlobalDailyHistory's own docs describe
// costing the favorites board SOL/XLM/XRP/HYPE. Asking a rate-limited host
// harder never fixed that. Asking three hosts does.
//
// Measured on the live top-250 the day this shipped: 108 of 168 from Binance
// (7.9s), 30 more from Yahoo (0.8s), leaving 30 for CoinGecko's 3s-per-coin
// queue (~90s) — where a ~50% success rate now costs ~15 coins instead of ~35.
// Net ~150 of 168 with trustworthy daily bars, against 36 before, in LESS
// wall-clock time than the old single-supplier loop took on its own.
//
// Every tier returns the identical { closes, volumes, bars } shape and every
// tier's result faces the identical inputInterval='1d' gate downstream, so
// this changes which assets HAVE a trustworthy series, never what counts as
// one. The two ticker-keyed tiers additionally prove the series belongs to
// this asset (recent enough, and within an order of magnitude of the spot
// price CoinGecko already gave us) before returning it.
export async function fetchCryptoDailyHistories(qualifying, binanceGlobalPairs, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const pooled = opts.pool || pool;
  const paced = opts.poolPaced || poolPaced;
  const binancePairs = binanceGlobalPairs instanceof Set ? binanceGlobalPairs : new Set();
  const out = new Array(qualifying.length).fill(null);
  const sources = new Array(qualifying.length).fill(null);
  const sym = (c) => String((c && c.symbol) || '').toUpperCase();

  // Tier 1 — Binance global, for the coins it actually lists. Real OHLC, so
  // these assets also gain a measured daily range/high/low that CoinGecko's
  // close-only free endpoint could never give them (see
  // migrations/0004_asset_daily_range.sql).
  const t1 = [];
  for (let i = 0; i < qualifying.length; i++) if (binancePairs.has(sym(qualifying[i]))) t1.push(i);
  if (t1.length) {
    const res = await pooled(t1, CRYPTO_HISTORY_POOL, async (i) => {
      const c = qualifying[i];
      try { return await binanceGlobalDailyHistory(sym(c), c.current_price, CRYPTO_HISTORY_DAYS, nowMs); }
      catch (e) { return { _error: String((e && e.message) || e), _item: c }; }
    });
    for (let k = 0; k < t1.length; k++) {
      out[t1[k]] = res[k];
      if (res[k] && !res[k]._error) sources[t1[k]] = 'binance';
    }
  }

  // Tier 2 — Yahoo <TICKER>-USD, for everything tier 1 could not serve.
  const t2 = [];
  for (let i = 0; i < qualifying.length; i++) if (!out[i] || out[i]._error) t2.push(i);
  if (t2.length) {
    const res = await pooled(t2, CRYPTO_HISTORY_POOL, async (i) => {
      const c = qualifying[i];
      try { return await yahooCryptoDailyHistory(sym(c), c.current_price, CRYPTO_HISTORY_DAYS, nowMs); }
      catch (e) { return { _error: String((e && e.message) || e), _item: c }; }
    });
    for (let k = 0; k < t2.length; k++) {
      if (res[k] && !res[k]._error) { out[t2[k]] = res[k]; sources[t2[k]] = 'yahoo'; }
    }
  }

  // Tier 3 — CoinGecko's paced per-coin queue, now carrying only the
  // remainder. Fetched by coin id rather than ticker, so this tier is the
  // ambiguity-free backstop as well as the last resort: an asset no venue
  // lists under a clean ticker (HYPE is the standing example) still has a
  // path to a series, and it no longer has to win a lottery against 100+
  // other coins to get one.
  const t3 = [];
  for (let i = 0; i < qualifying.length; i++) if (!out[i] || out[i]._error) t3.push(i);
  if (t3.length) {
    const res = await paced(t3, CRYPTO_HISTORY_BATCH, CRYPTO_HISTORY_DELAY_MS, (i) => getCryptoDailyHistory(qualifying[i].id, CRYPTO_HISTORY_DAYS, opts.nowMs ?? Date.now(), qualifying[i].current_price ?? null));
    for (let k = 0; k < t3.length; k++) {
      const r = res[k];
      if (r && !r._error) { out[t3[k]] = r; sources[t3[k]] = 'coingecko'; }
      // Keep whichever error is most informative for the log: a tier-3 result
      // exists for every unfilled slot, so prefer it over tier 1's.
      else if (r) out[t3[k]] = r;
    }
  }

  for (let i = 0; i < out.length; i++) {
    if (!out[i]) out[i] = { _error: 'no daily-history supplier answered', _item: qualifying[i] };
  }
  return { histories: out, sources };
}

export async function getGlobal() {
  const j = await fetchJson('https://api.coingecko.com/api/v3/global');
  const d = j && j.data;
  if (!d) return null;
  return {
    total_mcap: d.total_market_cap && d.total_market_cap.usd,
    mcap_chg24h: d.market_cap_change_percentage_24h_usd,
    btc_dominance: d.market_cap_percentage && d.market_cap_percentage.btc,
    volume_24h: d.total_volume?.usd ?? null,
    volume_change_24h: d.volume_change_percentage_24h_usd ?? null,
    updated_at: Number.isFinite(d.updated_at) ? new Date(d.updated_at * 1000).toISOString() : null
  };
}

async function getFearGreed() {
  const j = await fetchJson('https://api.alternative.me/fng/?limit=1');
  const d = j && j.data && j.data[0];
  return d ? { value: Number(d.value), label: d.value_classification } : null;
}

async function getTrending() {
  const j = await fetchJson('https://api.coingecko.com/api/v3/search/trending');
  const set = new Set();
  for (const c of (j && j.coins) || []) {
    if (c.item && c.item.symbol) set.add(c.item.symbol.toUpperCase());
  }
  return set;
}

// CoinGecko's aggregated derivatives listing: one call returns funding rate
// + open interest for every tracked perpetual across every major exchange.
// Replaced the previous Bybit-only tickers call after that endpoint started
// returning HTTP 403 from GitHub Actions (confirmed live 2026-08-02 —
// technique_reliability had zero 'positioning' rows across its entire
// lifetime, meaning funding had silently never once worked since the
// reliability system shipped on 2026-07-24, masked by the existing
// Promise.allSettled fallback to `funding: {}`). This reuses CoinGecko,
// already the pipeline's proven-reliable primary dependency, instead of
// swapping in yet another single exchange with its own unknown access risk.
// For each base symbol, keeps the USDT-margined perpetual market with the
// highest open interest when more than one exchange lists it — the most
// liquid, representative venue, not just whichever happens to sort first.
// Perp-vs-spot basis: how far the perpetual's own last price sits from its
// spot index, as a %. Computed here rather than trusting CoinGecko's own
// "basis" field on each derivatives record — a live spot-check (price
// 77006.7, index 76902.25) didn't reconcile against that field's reported
// value (-1.81%, vs. the +0.14% this formula gives), and CoinGecko doesn't
// document its exact definition (plausibly annualized or otherwise
// adjusted) — this way the number this project stores and archives
// (funding_rate_daily.basis_pct, schema.sql) has a formula this codebase
// actually understands and can reason about later.
export function perpBasisPct(price, index) {
  if (price == null || index == null || !index) return null;
  return ((price / index) - 1) * 100;
}

// Retries on 429 with the same backoff getCryptoDailyHistory already uses
// against this same CoinGecko host — added after a live 429 (confirmed via
// the real GitHub Actions log, 2026-08-21/22) took out the ENTIRE
// funding/OI/basis snapshot for the day with a single failed request and
// no retry at all. This isn't just about the new basis_pct archiving: the
// live `positioning`/`openinterest` techniques call this same function
// every hourly build too, so an un-retried 429 here silently degrades
// them mid-day exactly the way the old Bybit-403 outage once did (see
// this function's own history) — just from a transient rate limit instead
// of a dead endpoint this time.
export async function getFundingMap() {
  const backoffsMs = [3000, 6000];
  let j, lastErr;
  for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
    try {
      j = await fetchJson('https://api.coingecko.com/api/v3/derivatives');
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      const is429 = /^HTTP 429/.test(String(e && e.message));
      if (!is429 || attempt === backoffsMs.length) break;
      await new Promise((r) => setTimeout(r, backoffsMs[attempt]));
    }
  }
  if (lastErr) throw lastErr;

  const map = {};
  let bestOi = {};
  for (const t of j || []) {
    if (t.contract_type !== 'perpetual') continue;
    if (!t.index_id || !t.symbol || !t.symbol.toUpperCase().endsWith('USDT')) continue;
    const fundingRate = parseFloat(t.funding_rate);
    if (!Number.isFinite(fundingRate)) continue;
    const oiParsed = parseFloat(t.open_interest);
    const openInterest = Number.isFinite(oiParsed) ? oiParsed : null;
    const priceParsed = parseFloat(t.price);
    const indexParsed = parseFloat(t.index);
    const price = Number.isFinite(priceParsed) ? priceParsed : null;
    const index = Number.isFinite(indexParsed) ? indexParsed : null;
    const base = t.index_id.toUpperCase();
    const rank = openInterest ?? -1;
    if (!(base in bestOi) || rank > bestOi[base]) {
      bestOi[base] = rank;
      map[base] = { fundingRate, fundingRateUnit: 'provider-native', openInterest, market: t.market || null, contractId: t.symbol, basisPct: perpBasisPct(price, index) };
    }
  }
  if (!Object.keys(map).length) throw new Error('empty derivatives map');
  return map;
}

// Yahoo's daily bars with a blank close filled in from the same source.
//
// From 2026-12-22 the newest session came back with `close: null` for every
// ticker while its high, low and official last price were there. The blank was
// skipped, so "one day" of change spanned two sessions, every indicator missed
// a day, and the archive stored nothing for 287 stocks without a warning.
//
//   newest session blank   -> meta.regularMarketPrice, when its trade time is
//                             in that same session;
//   the one before blank   -> the previous close Yahoo reports with a one-day
//                             chart (`oneDay`, asked for only then), when no
//                             weekday lies between the two sessions. Without
//                             that proof it could be another day's close.
//
// `final` is for the archive, whose rows are never corrected: only a US stock
// or fund whose last trade is at the closing bell counts. Anything not certain
// stays blank.
const nyClock = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const isNewYork = (meta) => meta?.exchangeTimezoneName === 'America/New_York';
// "2026-12-22 16:00" on the exchange's own clock; New York by the calendar, so
// a trade before a clock change is not read with the offset after it.
function exchangeTime(seconds, meta) {
  if (!isNewYork(meta)) return new Date((seconds + (meta?.gmtoffset || 0)) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const p = Object.fromEntries(nyClock.formatToParts(new Date(seconds * 1000)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
// The NYSE closes at 13:00 on the day after Thanksgiving, and on July 3 and
// December 24 when they fall from Monday to Thursday. Otherwise at 16:00.
export function usEarlyClose(day) {
  const d = new Date(`${day}T00:00:00Z`), week = d.getUTCDay(), md = day.slice(5);
  if (md === '07-03' || md === '12-24') return week >= 1 && week <= 4;
  return week === 5 && d.getUTCMonth() === 10 && d.getUTCDate() >= 23 && d.getUTCDate() <= 29;
}
function weekdayBetween(from, to) {
  for (let t = Date.parse(from) + 86400000; t < Date.parse(to); t += 86400000) if (![0, 6].includes(new Date(t).getUTCDay())) return true;
  return false;
}
export async function yahooCloses(result, { final = false, oneDay = null } = {}) {
  const q = result.indicators.quote[0], t = result.timestamp, meta = result.meta || {};
  const closes = [...(q.close || [])], n = t.length - 1, dayOf = (i) => exchangeTime(t[i], meta).slice(0, 10);
  const inBar = (price, i) => Number.isFinite(price) && price > 0
    && (q.high?.[i] == null ? !final : price <= q.high[i] * 1.001) && (q.low?.[i] == null ? !final : price >= q.low[i] * 0.999);
  const stock = /^(EQUITY|ETF)$/.test(meta.instrumentType || '') && isNewYork(meta);
  // A second bar for the same session is not another day: filling it would make the day's change zero.
  if (n >= 0 && closes[n] == null && meta.regularMarketTime > 0 && !(n >= 1 && dayOf(n - 1) >= dayOf(n))) {
    const [day, at] = exchangeTime(meta.regularMarketTime, meta).split(' ');
    const atBell = usEarlyClose(day) ? at >= '13:00' && at < '13:20' : at >= '16:00' && at < '16:20';
    if (day === dayOf(n) && (!final || (stock && atBell)) && inBar(meta.regularMarketPrice, n)) closes[n] = meta.regularMarketPrice;
  }
  if (n >= 1 && closes[n - 1] == null && oneDay && (!final || stock) && dayOf(n - 1) < dayOf(n) && !weekdayBetween(dayOf(n - 1), dayOf(n))) {
    try {
      const d = await oneDay(), last = d?.timestamp?.at(-1), prev = d?.meta?.chartPreviousClose;
      if (last && exchangeTime(last, d.meta).slice(0, 10) === dayOf(n) && inBar(prev, n - 1)) closes[n - 1] = prev;
    } catch { /* still blank, and the daily job's input check reports it */ }
  }
  return closes;
}

// The Treasury's own daily yields for the last months, oldest first:
// [{ date, y2, y10 }] in percent. FRED republishes the same figures a day
// later and stands in when the Treasury site does not answer.
export function parseYields(csv, [dateCol, twoCol, tenCol]) {
  const [head, ...lines] = String(csv).trim().split(/\r?\n/).map((l) => l.split(',').map((c) => c.replace(/"/g, '').trim()));
  const [d, two, ten] = [dateCol, twoCol, tenCol].map((c) => head.indexOf(c));
  if (d < 0 || two < 0 || ten < 0) throw new Error('yield table has other columns');
  return lines.map((c) => {
    const m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(c[d]);
    return { date: m ? `${m[3]}-${m[1]}-${m[2]}` : c[d], y2: parseFloat(c[two]), y10: parseFloat(c[ten]) };
  }).filter((r) => /^\d{4}-\d\d-\d\d$/.test(r.date) && [r.y2, r.y10].every((y) => y > -5 && y < 25)).sort((a, b) => a.date.localeCompare(b.date));
}
export async function treasuryYields(nowMs = Date.now(), getText = fetchText) {
  const from = new Date(nowMs - 200 * 86400000).toISOString().slice(0, 10), year = new Date(nowMs).getUTCFullYear();
  const good = (rows) => {
    const kept = rows.filter((r) => r.date >= from && Date.parse(r.date) <= nowMs);
    if (kept.length < 2 || nowMs - Date.parse(kept.at(-1).date) > 7 * 86400000) throw new Error(`yields end ${kept.at(-1)?.date || 'nowhere'}`);
    return kept;
  };
  try {
    const years = from.startsWith(String(year)) ? [year] : [year - 1, year];
    const rows = [];
    for (const y of years) rows.push(...parseYields(await getText(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`), ['Date', '2 Yr', '10 Yr']));
    return good(rows);
  } catch (error) {
    console.error('Treasury yields failed, asking FRED:', error.message);
    return good(parseYields(await getText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS2,DGS10&cosd=${from}`), ['observation_date', 'DGS2', 'DGS10']));
  }
}
const benchmarkDaily = async (b) => {
  if (!b.treasury) return { ...(await yahooDaily(b.yahoo, '6mo')), symbol: b.symbol };
  const closes = (await treasuryYields()).map((r) => r.y2);
  return { symbol: b.symbol, price: closes.at(-1), closes };
};

async function yahooDaily(symbol, range = '1y', host = 'query1') {
  const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`
    + `?range=${range}&interval=1d&includePrePost=false&events=div%2Csplit`;
  const j = await fetchJson(url);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error(`empty chart for ${symbol}`);
  const q = r.indicators.quote[0];
  const filled = await yahooCloses(r, { oneDay: async () => (await fetchJson(url.replace(`range=${range}`, 'range=1d')))?.chart?.result?.[0] });
  const closes = [], volumes = [], highs = [], lows = [], dates = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (filled[i] != null) {
      closes.push(filled[i]);
      volumes.push(q.volume[i] || 0);
      highs.push(q.high[i] != null ? q.high[i] : filled[i]);
      lows.push(q.low[i] != null ? q.low[i] : filled[i]);
      dates.push(new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10));
    }
  }
  const price = (r.meta && r.meta.regularMarketPrice) || closes[closes.length - 1];
  return { symbol, price, closes, volumes, highs, lows, dates, source: 'yahoo' };
}

// Live spot price + 24h change for one equity symbol — the same chart
// endpoint yahooDaily uses, but the smallest request that still returns a
// fresh meta.regularMarketPrice (no need for a year of daily bars just to
// read today's tick). Used by /api/prices, called once per displayed
// symbol in parallel (see pool() at the call site), not per build.
export async function yahooQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
  const j = await fetchJson(url);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const meta = r && r.meta;
  if (!meta || meta.regularMarketPrice == null) throw new Error(`no live quote for ${symbol}`);
  const prevClose = meta.previousClose != null ? meta.previousClose : meta.chartPreviousClose;
  const price = meta.regularMarketPrice;
  // Outside market hours this is the last session's price, so its time travels with it.
  const tradedAt = meta.regularMarketTime > 0 ? meta.regularMarketTime * 1000 : null;
  return { symbol, price, chg24h: prevClose ? ((price / prevClose) - 1) * 100 : null, ...(tradedAt ? { traded_at: tradedAt } : {}) };
}

// The fallback used to be Stooq. By 2026-09 Stooq answered every request with a
// JavaScript browser check (HTTP 200, an HTML page, no CSV), so it could never
// succeed, and on 2026-09-25 22:35 UTC, when Yahoo's query1 host timed out for
// all 290 equities, the build published a board with zero stocks. Yahoo serves
// the same chart API from a second host, which is a real second chance for the
// transient failures that actually happen (timeouts, 429s, 5xx). A 404 still
// fails fast: a delisted ticker will not appear on the other host either.
export const YAHOO_RETRY_PAUSE_MS = 1500;

async function getStock(symbol) {
  // '10y', not the default '1y': seasonalAnalog() needs multiple years of
  // history to find calendar-analogous periods. Same single request either
  // way, just a longer response.
  try { return await yahooDaily(symbol, '10y'); }
  catch (e) {
    if (!isRetryableFetchError(e)) throw e;
    await new Promise((r) => setTimeout(r, YAHOO_RETRY_PAUSE_MS));
    return await yahooDaily(symbol, '10y', 'query2');
  }
}

// ---- carrying a collapsed class forward -------------------------------------
// One asset class's feed can fail completely while the other is fine. Before
// this, a build published whatever it had, so on 2026-09-25 a Yahoo outage
// replaced 290 good equity rows with an empty board for over an hour even
// though every crypto row was current. buildPayload only refused to publish
// when BOTH classes were empty.
//
// A class that comes back with under half of what the previous build scored
// keeps the previous build's section instead, stamped with when it was built.
// Prices on those rows still tick, because the Worker overlays live prices on
// whatever board it serves. The carry is bounded: past
// CLASS_CARRY_FORWARD_MAX_HOURS the old section is dropped and the board shows
// what this build really has, empty or not, so a dead feed can never hide
// behind an ever-older copy. The health block says which class was carried, so
// the monitor still reports the outage.
export const CLASS_CARRY_FORWARD_MAX_HOURS = 6;
export const CLASS_COLLAPSE_FRACTION = 0.5;

export function carryForwardCollapsedClasses(next, previous, nowMs = Date.now()) {
  if (!next || typeof next !== 'object') return next;
  const out = { ...next, health: { ...(next.health || {}) } };
  const carried = [];
  for (const [key, assetClass] of [['crypto', 'crypto'], ['stocks', 'stock']]) {
    const fresh = next[key];
    const prior = previous && previous[key];
    if (!fresh || !prior) continue;
    const freshUniverse = Number(fresh.universe) || 0;
    const priorUniverse = Number(prior.universe) || 0;
    if (!(priorUniverse > 0) || freshUniverse >= priorUniverse * CLASS_COLLAPSE_FRACTION) continue;
    // A section that was itself carried keeps its ORIGINAL build time, so the
    // age limit measures how old the rows really are, not how long ago they
    // were last copied.
    const from = (prior.carriedForward && prior.carriedForward.from) || previous.generated_at;
    const ageHours = (nowMs - Date.parse(from)) / 3_600_000;
    if (!Number.isFinite(ageHours) || ageHours < 0 || ageHours > CLASS_CARRY_FORWARD_MAX_HOURS) continue;
    out[key] = { ...prior, carriedForward: { from, freshUniverse, priorUniverse } };
    // Which tickers Binance prices belongs to the board it was matched for.
    if (key === 'crypto') out.binanceSpotSymbols = previous.binanceSpotSymbols || [];
    carried.push({ class: assetClass, from, fresh_universe: freshUniverse, carried_universe: priorUniverse });
  }
  if (carried.length) out.health.carried_forward = carried;
  return out;
}

// ---- Yahoo analyst targets (quoteSummary needs a crumb + cookie handshake).
let _crumbCache = null; // { cookie, crumb, at } persists across warm invocations

export async function getCrumb() {
  if (_crumbCache && Date.now() - _crumbCache.at < 6 * 3600 * 1000) return _crumbCache;
  const r1 = await fetchWithTimeout('https://fc.yahoo.com/', { redirect: 'manual' });
  let cookie = '';
  const getSetCookie = r1.headers.getSetCookie ? r1.headers.getSetCookie() : null;
  if (getSetCookie && getSetCookie.length) cookie = getSetCookie.map(c => c.split(';')[0]).join('; ');
  else {
    const raw = r1.headers.get('set-cookie');
    if (raw) cookie = raw.split(';')[0];
  }
  if (!cookie) throw new Error('no yahoo cookie');
  const crumb = (await fetchText('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { Cookie: cookie } })).trim();
  if (!crumb || crumb.includes('<')) throw new Error('no yahoo crumb');
  _crumbCache = { cookie, crumb, at: Date.now() };
  return _crumbCache;
}

// calendarEvents added to the SAME request as financialData/
// defaultKeyStatistics (comma-separated `modules`, a documented feature of
// this endpoint) rather than a second fetch loop — same "reuse the call
// already happening" discipline as TVL reusing the sentiment call's
// categories field. Response shape for calendarEvents (earnings.earningsDate
// as an array of {raw, fmt} — Yahoo sometimes gives a 2-date estimated
// window, not one exact day) is well-documented/stable but, unlike
// financialData/defaultKeyStatistics on this same endpoint (proven live all
// session via this exact function), could not get a fresh live response to
// confirm during this round's research — Yahoo's crumb endpoint stayed
// rate-limited against the testing IP for hours. Defensive parsing
// throughout (never assume a field exists), so a shape mismatch degrades to
// "no earnings date," not a crash — first real confirmation is production
// log output/D1 data after this ships, same as every other live source
// this session.
async function getValuation(symbol, auth) {
  const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}`
    + `?modules=financialData%2CdefaultKeyStatistics%2CcalendarEvents&crumb=${encodeURIComponent(auth.crumb)}`;
  const j = await fetchJson(url, { headers: { Cookie: auth.cookie } });
  const r = j && j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
  if (!r) throw new Error(`no summary for ${symbol}`);
  const raw = (x) => (x && typeof x.raw === 'number') ? x.raw : null;
  const fd = r.financialData || {};
  const ks = r.defaultKeyStatistics || {};
  const earningsDates = (r.calendarEvents && r.calendarEvents.earnings && Array.isArray(r.calendarEvents.earnings.earningsDate))
    ? r.calendarEvents.earnings.earningsDate.map((d) => raw(d)).filter((n) => n != null)
    : [];
  return {
    symbol,
    target: raw(fd.targetMeanPrice),
    targetHigh: raw(fd.targetHighPrice),
    targetLow: raw(fd.targetLowPrice),
    analysts: raw(fd.numberOfAnalystOpinions),
    recMean: raw(fd.recommendationMean),
    recKey: fd.recommendationKey || null,
    fwdPE: raw(ks.forwardPE),
    // Earliest of the (possibly 2-date estimated-window) array — unix
    // seconds, converted by the caller. null when Yahoo has no estimate on
    // file (common for smaller/less-covered names).
    nextEarningsEpoch: earningsDates.length ? Math.min(...earningsDates) : null
  };
}

async function getAllValuations(symbols) {
  const auth = await getCrumb();
  const rows = await pool(symbols, POOL_CONCURRENCY, (s) => getValuation(s, auth));
  const map = {};
  let ok = 0;
  for (const r of rows) {
    if (r && !r._error && r.symbol) { map[r.symbol] = r; ok++; }
  }
  return { map, ok };
}

export function parseTrefisOverrides(envValue) {
  if (!envValue) return {};
  try {
    const j = JSON.parse(envValue);
    const out = {};
    for (const [k, v] of Object.entries(j)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k.toUpperCase()] = n;
    }
    return out;
  } catch { return {}; }
}

// ----------------------------- METRIC BUILDERS ------------------------------

export function buildCryptoMetrics(item, extras = {}) {
  const spark = item.sparkline_in_7d && item.sparkline_in_7d.price
    ? item.sparkline_in_7d.price.filter(v => v != null)
    : [];
  if (spark.length < 60) return null;

  // Prefer real daily bars (getCryptoDailyHistory) over the 7-day hourly
  // sparkline: daily closes are what "RSI(14)", "MACD(12/26/9)" etc.
  // conventionally mean, and only daily bars are long enough for SMA200 and
  // 20-daily-bar Donchian. Fall back to the sparkline (old behavior) if the
  // per-coin history fetch failed for this asset this run.
  const daily = extras.daily && extras.daily.closes && extras.daily.closes.length >= 60 ? extras.daily : null;
  const closes = daily ? daily.closes : spark;
  const volumes = daily ? daily.volumes : null;
  const haveDaily = !!daily;

  const price = item.current_price;
  const mcap = item.market_cap || 0;
  const vol = item.total_volume || 0;
  const symbol = (item.symbol || '').toUpperCase();
  const mean7d = spark.reduce((a, b) => a + b, 0) / spark.length;
  const md = macd(closes);
  const rNow = rsi(closes);
  const rRange = rsiRecentRange(closes, haveDaily ? 10 : 24);
  // Only from real daily bars — an hourly-sparkline-derived "daily" vol
  // (or "52-week" range, or correlation) on the fallback path would be a
  // materially different, wrong number. The lookback itself is chosen per
  // asset (see bestVolLookback's docs) once there's enough of this coin's
  // own history to back-test candidates against; falls back to the fixed
  // 30-day default for a coin too young to test (the common case at
  // crypto's 365-day history cap).
  const volLookback = haveDaily ? bestVolLookback(closes) : null;
  const volPct = haveDaily ? realizedVolPct(closes, volLookback ? volLookback.lookback : undefined) : null;
  // The volatility band's own inputs (see applyBandCalibration).
  const bandVol90 = haveDaily ? realizedVolPct(closes, BAND_VOL_LOOKBACK_DAYS) : null;
  const bandCal = haveDaily ? bandCalibrationSample(closes) : null;
  // 365, not stocks' 252: crypto trades every calendar day, not just
  // weekdays, so a "1-year cycle" in daily bars is 365 bars here.
  const dwell = haveDaily ? dwellAtExtreme(closes, 365) : null;
  const corr = haveDaily && extras.benchBars
    ? datedBenchmarkCorrelation(daily.bars, extras.benchBars, 30)
    : haveDaily && extras.benchCloses ? correlationWithBenchmark(closes, extras.benchCloses, 30) : null;
  const seasonal = haveDaily ? seasonalAnalog(closes, 365) : null;
  const fib = haveDaily ? fibonacciLevels(closes) : null;
  const dailyMoves = haveDaily ? dailyMovementStats(extras.daily.bars || []) : null;

  // Vendor snapshots may switch the largest-OI venue. Compare only with that
  // venue/contract's snapshots; unknown legacy instruments cannot calibrate it.
  const matchingFundingHistory = extras.funding?.fundingRateUnit === 'provider-native'
    ? extras.fundingHistory?.byInstrument?.[JSON.stringify([extras.funding.market,extras.funding.contractId])] : extras.fundingHistory;
  return {
    symbol,
    id: item.id,
    name: item.name,
    inputInterval: haveDaily ? '1d' : 'about-1h',
    historySource: haveDaily ? (extras.dailySource ? extras.dailySource + '-daily' : 'coingecko-daily') : 'coingecko-7d-sparkline',
    historyObservations: closes.length,
    dataQuality: haveDaily ? 'model-ready' : 'cadence-mismatch',
    dwell,
    corr,
    seasonal,
    fib,
    dailyMoves,
    volPct,
    bandVol90,
    bandCal,
    volLookbackDays: volLookback ? volLookback.lookback : null,
    price,
    mcap,
    volume: vol,
    rank: item.market_cap_rank,
    chgShort: item.price_change_percentage_1h_in_currency,
    chg24h: item.price_change_percentage_24h_in_currency ?? item.price_change_percentage_24h,
    chg7d: item.price_change_percentage_7d_in_currency,
    chg30d: item.price_change_percentage_30d_in_currency,
    rsi: rNow,
    rsiPrev: rsi(closes.slice(0, -3)),
    rsiRecentMin: rRange.min,
    rsiRecentMax: rRange.max,
    rangePos: rangePos(closes.slice(-252), price),
    rangeBounds: rangeBounds(closes.slice(-252)),
    mean7d,
    stretch: mean7d ? ((price / mean7d) - 1) * 100 : null,
    slope: slopePct(closes, haveDaily ? 15 : 72),
    sma20: haveDaily ? sma(closes, 20) : null,
    sma50: haveDaily ? sma(closes, 50) : null,
    sma200: haveDaily && closes.length >= 200 ? sma(closes, 200) : null,
    volRatio: mcap > 0 ? (vol / mcap) / 0.08 : null,   // 1.0 ~= typical 8% daily turnover
    macdHist: md && md.hist,
    macdPrevHist: md && md.prevHist,
    bb: bollinger(closes),
    stoch: stochastic(closes),                           // close-only variant, no crypto highs/lows either way
    donchianHi: closes.length > 21 ? Math.max(...closes.slice(-21, -1)) : null,
    donchianLo: closes.length > 21 ? Math.min(...closes.slice(-21, -1)) : null,
    obv: haveDaily && volumes ? obvSlope(closes, volumes, 15) : null,
    structure: swingStructure(closes, haveDaily ? 40 : 48),
    divergence: divergenceProxy(closes, rNow, haveDaily ? 25 : 36),
    volReg: volRegime(closes, haveDaily ? 20 : 24, haveDaily ? 100 : 120),
    funding: extras.funding != null ? extras.funding.fundingRate : null,
    fundingRateUnit: extras.funding?.fundingRateUnit ?? 'fraction',
    openInterest: extras.funding != null ? extras.funding.openInterest : null,
    fundingPercentile: (matchingFundingHistory && matchingFundingHistory.fundingRates && extras.funding != null)
      ? percentileRank(matchingFundingHistory.fundingRates, extras.funding.fundingRate) : null,
    oiPercentile: (matchingFundingHistory && matchingFundingHistory.openInterests && extras.funding != null)
      ? percentileRank(matchingFundingHistory.openInterests, extras.funding.openInterest) : null,
    // dvol/ivPercentile: Deribit-only (BTC/ETH), see loadIvHistory's docs
    // for why "today's value" is just the archive's own most recent point
    // rather than a separate live fetch the way funding/OI's `extras.funding`
    // is.
    dvol: extras.ivHistory ? extras.ivHistory.current : null,
    ivPercentile: (extras.ivHistory && extras.ivHistory.dvols)
      ? percentileRank(extras.ivHistory.dvols, extras.ivHistory.current) : null,
    sentimentScore: extras.sentimentScore != null ? extras.sentimentScore : null,
    trending: !!extras.trending
  };
}

export function buildStockMetrics(row, valuation, override, benchCloses, ivHist, benchDates) {
  const { symbol, price, closes, volumes, highs, lows } = row;
  if (!closes || closes.length < 60) return null;

  const n = closes.length;
  const pct = (back) => n > back ? ((price / closes[n - 1 - back]) - 1) * 100 : null;
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const s200 = closes.length >= 200 ? sma(closes, 200) : null;
  const avgVol20 = sma(volumes, 20);
  const md = macd(closes);
  const rNow = rsi(closes);
  const rRange = rsiRecentRange(closes, 10);
  // Lookback chosen per asset once there's enough of this stock's own
  // history to back-test candidates against (see bestVolLookback) —
  // equities' 10y of history means this resolves to a real pick for
  // nearly every name, unlike crypto's 365-day cap.
  const volLookback = bestVolLookback(closes);
  const volPct = realizedVolPct(closes, volLookback ? volLookback.lookback : undefined);
  const bandVol90 = realizedVolPct(closes, BAND_VOL_LOOKBACK_DAYS);
  const bandCal = bandCalibrationSample(closes);
  const dwell = dwellAtExtreme(closes, 252);
  const corr = row.dates && benchDates && benchCloses
    ? datedBenchmarkCorrelation(closes.map((close, i) => ({ date: row.dates[i], close })),
      benchCloses.map((close, i) => ({ date: benchDates[i], close })), 30)
    : benchCloses ? correlationWithBenchmark(closes, benchCloses, 30) : null;
  const seasonal = seasonalAnalog(closes, 252);
  const fib = fibonacciLevels(closes);
  const dailyMoves = dailyMovementStats(closes.map((close, i) => ({ date: row.dates?.[i] || null, close })));
  const hi52 = Math.max(...closes);

  let val = null;
  const target = override != null ? override : (valuation && valuation.target);
  if (target != null && price) {
    val = {
      target,
      upside: ((target / price) - 1) * 100,
      recMean: valuation ? valuation.recMean : null,
      recKey: valuation ? valuation.recKey : null,
      analysts: valuation ? valuation.analysts : null,
      fwdPE: valuation ? valuation.fwdPE : null,
      source: override != null ? 'override' : 'street'
    };
  }

  // Independent of `val`/target above — earnings dates flow even for
  // symbols the valuation layer has no analyst target for (e.g. a TREFIS
  // override with no Yahoo target). Unix seconds -> days-from-now; negative
  // means Yahoo's estimate hasn't rolled forward past a since-reported date
  // yet, handled by the earningsrisk technique itself, not filtered here.
  const daysToEarnings = (valuation && valuation.nextEarningsEpoch != null)
    ? (valuation.nextEarningsEpoch * 1000 - Date.now()) / 86400000
    : null;

  return {
    symbol,
    name: symbol,
    inputInterval: '1d',
    historySource: row.source || 'yahoo-daily',
    historyObservations: closes.length,
    dataQuality: 'model-ready',
    price,
    volPct,
    bandVol90,
    bandCal,
    volLookbackDays: volLookback ? volLookback.lookback : null,
    dwell,
    corr,
    seasonal,
    fib,
    dailyMoves,
    chgShort: pct(1),
    chg24h: pct(1),
    chg7d: pct(5),
    chg30d: pct(21),
    rsi: rNow,
    rsiPrev: rsi(closes.slice(0, -3)),
    rsiRecentMin: rRange.min,
    rsiRecentMax: rRange.max,
    rangePos: rangePos(closes.slice(-252), price),
    rangeBounds: rangeBounds(closes.slice(-252)),
    stretch: s20 ? ((price / s20) - 1) * 100 : null,
    slope: slopePct(closes, 15),
    volRatio: avgVol20 ? (volumes[n - 1] / avgVol20) : null,
    macdHist: md && md.hist,
    macdPrevHist: md && md.prevHist,
    sma20: s20,
    sma50: s50,
    sma200: s200,
    bb: bollinger(closes),
    stoch: stochastic(closes, highs, lows),
    donchianHi: n > 21 ? Math.max(...closes.slice(-21, -1)) : null,
    donchianLo: n > 21 ? Math.min(...closes.slice(-21, -1)) : null,
    obv: obvSlope(closes, volumes, 15),
    structure: swingStructure(closes, 40),
    divergence: divergenceProxy(closes, rNow, 25),
    volReg: volRegime(closes, 20, 100),
    distHigh52w: hi52 ? ((price / hi52) - 1) * 100 : null,
    val,
    daysToEarnings,
    // ATM-ish IV percentile vs. this stock's OWN history (iv_daily, source
    // 'yahoo' — see fetchStockAtmIv/archive.mjs), same shape and same
    // percentileRank helper buildCryptoMetrics already uses for Deribit
    // DVOL, so the impliedvol technique block needs zero kind-specific
    // branching to read it.
    ivPercentile: (ivHist && ivHist.dvols) ? percentileRank(ivHist.dvols, ivHist.current) : null,
    source: row.source
  };
}

// Matches HORIZONS_HOURS = [24, 168] in scripts/reliability.mjs (1 day, 7
// days) so every logged range prediction matures on exactly the same
// schedule as technique_votes — an apples-to-apples "was the 1-day band
// right 1 day later" and "was the 7-day band right 7 days later," never a
// mismatched horizon between what's logged and what's checked.
const RANGE_LOG_HORIZONS_DAYS = [1, 7];

function rankBoards(metrics, kind, reliability, ctx = {}) {
  const { moveStats, qualityScores, rotationStatus, callFlipData, longTermBottomStatus } = ctx;
  const scored = metrics.map(m => ({ m, c: confluence(m, kind, reliability, ctx) }));
  // Full-universe vote log (not just the top-10 shown on each board) so the
  // reliability learning loop sees every asset, not only that hour's winners.
  const votesLog = [];
  // Full-universe range-prediction log, same reasoning: a boring, rarely-
  // ranked asset can still build a real track record.
  const rangeLog = [];
  // Full universe with names, price, and a composite-call range/horizon,
  // for the track-record leaderboard — deliberately not limited to the
  // top 10 per side like breakout/breakdown are, since an asset can build
  // a strong record without ever topping either board, and the person
  // reading a 95%+ list needs a price and an actual predicted band next
  // to it, not just a bare score.
  const allSymbols = [];
  for (const { m, c } of scored) {
    // regime frozen at cast time (see regimeOf's docs) — the SAME value
    // every technique's push() used to weight itself this run, since
    // reliabilityMultiplier reads it fresh off m.structure inside
    // evaluateTechniques; recomputed here rather than threaded out of
    // confluence()'s return only because votesLog is assembled here, not
    // there. Composite gets it too (below) — a composite call is itself
    // regime-conditional in the sense that the votes feeding it were.
    const regime = regimeOf(m.structure);
    for (const v of c.votes) votesLog.push({ asset_class: kind, symbol: m.symbol, technique_id: v.id, dir: v.dir, regime });
    // One composite directional vote per asset per run — reuses the exact
    // same technique_votes/technique_reliability machinery as every other
    // technique (see compositeCall's docs), just keyed 'composite'.
    const cc = compositeCall(c);
    let horizon = null, range = null;
    if (cc) {
      // score alongside dir, composite rows only — see logRun/evaluateMatured
      // (reliability.mjs) for where this feeds the calibration curve.
      votesLog.push({ asset_class: kind, symbol: m.symbol, technique_id: 'composite', dir: cc.dir, score: cc.score, regime });
      for (const horizonDays of RANGE_LOG_HORIZONS_DAYS) {
        const r = predictedRange(m.price, horizonDays, cc.score, cc.dir, moveStats, m.symbol, m.bandVolPct ?? m.volPct, m.bandHistK);
        if (r) rangeLog.push({ asset_class: kind, symbol: m.symbol, horizon_hours: horizonDays * 24, low: r.low, high: r.high });
      }
      // Distinct from the fixed 1d/7d pair just logged above (those exist
      // purely so maturity-scoring always compares like with like) — this
      // is the asset's own natural resolution window, same horizonEstimate
      // every top-10 board row already shows, so a leaderboard entry's
      // band covers whatever period this specific call actually expects to
      // resolve in rather than an arbitrary fixed one.
      horizon = cc.dir === 1 ? c.longHorizon : c.shortHorizon;
      range = horizon ? predictedRange(m.price, horizon.days, cc.score, cc.dir, moveStats, m.symbol, m.bandVolPct ?? m.volPct, m.bandHistK) : null;
    }
    allSymbols.push({
      symbol: m.symbol,
      name: m.name,
      price: m.price,
      dir: cc ? cc.dir : null,
      score: cc ? cc.score : null,
      agree: cc ? (cc.dir === 1 ? c.bull : c.bear) : 0,
      total: c.total,
      horizon,
      range,
      analysis: {
        input_interval: m.inputInterval || null,
        history_source: m.historySource || null,
        observations: m.historyObservations || null,
        data_quality: m.dataQuality || 'unknown',
        reference_price: m.price,
        analyzed_at: ctx.nowIso || null
      },
      ...(m.id ? { id: m.id } : {})
    });
  }
  const priceLog = scored.map(({ m }) => ({ asset_class: kind, symbol: m.symbol, price: m.price }));

  // Cross-sectional lane. Computed over the SAME full universe the boards were
  // scored on (not the top 10), logged, and scored later by
  // scripts/cross-sectional.mjs.
  //
  // It now has a PUBLISHED surface as well as a logged one, and the two are
  // separate things. Every asset's decile is logged unconditionally, exactly as
  // before; a decile only reaches a board row when its own matured evidence
  // clears xsDecileIsPublishable — 200 sections and a t-stat of the right sign
  // for its position. That gate is independent of the direction model's, so an
  // asset can carry a published excess-return read while its direction is
  // withheld, or the reverse. They answer different questions: direction says
  // which way, this says whether the asset is expected to beat or lag the rest
  // of its class, and the second is measurable in this market where the first
  // so far is not.
  //
  // Abstains as a whole — no partial panel — when the class is too small to
  // rank or no coefficients have been fitted for it yet. A cross-sectional
  // percentile computed over a handful of names is not a weaker signal, it is
  // a different and unvalidated one.
  const xsLog = [];
  // symbol -> the publishable read for XS_PUBLISHED_HORIZON_DAYS, or a withheld
  // marker. Populated below and attached to board rows by entry().
  const xsBySymbol = new Map();
  const xsCoefficients = ctx.xsCoefficients && ctx.xsCoefficients[kind];
  if (xsCoefficients) {
    const panel = buildXsPanel(scored.map(({ m }) => m));
    if (panel) {
      for (const horizonDays of XS_LOG_HORIZONS_DAYS) {
        const coefficients = xsCoefficients[String(horizonDays)];
        if (!coefficients) continue;
        const forecasts = panel.map((row) => xsForecast(row.ranks, coefficients));
        const percentiles = xsPercentiles(forecasts);
        for (let i = 0; i < panel.length; i++) {
          const f = forecasts[i];
          if (!f || percentiles[i] == null) continue;
          const m = scored[i].m;
          if (!(m.price > 0)) continue;
          xsLog.push({
            asset_class: kind,
            symbol: panel[i].symbol,
            horizon_days: horizonDays,
            expected_return_pct: f.expectedReturnPct,
            percentile: percentiles[i],
            decile: Math.min(9, Math.floor(percentiles[i] / 10)),
            entry_price: m.price,
            features_used: f.featuresUsed,
            universe_size: panel.length
          });

          if (horizonDays === XS_PUBLISHED_HORIZON_DAYS) {
            const decile = Math.min(9, Math.floor(percentiles[i] / 10));
            xsBySymbol.set(panel[i].symbol, xsPublishedRead(
              ctx.decileEvidence, kind, horizonDays, decile, percentiles[i], f.expectedReturnPct));
          }
        }
      }
    }
  }
  const entry = (x, side) => {
    const dir = side === 'long' ? 1 : -1;
    const score = side === 'long' ? x.c.long : x.c.short;
    const horizon = side === 'long' ? x.c.longHorizon : x.c.shortHorizon;
    // Independent of which side this row is shown on — the accum
    // technique's own vote, whichever way it's currently leaning (or null
    // if it didn't fire this run). A coiled range is a distinct, worth-
    // flagging setup regardless of whether the asset's overall score
    // happens to currently lean the same way, so this is read straight
    // off x.c.votes rather than gated on dir === score's own direction.
    const accumVote = x.c.votes.find((v) => v.id === 'accum');
    return {
      symbol: x.m.symbol,
      name: x.m.name,
      // What the asset is used for (utility-tags.js). Display and search only.
      utility: utilityTagsFor(x.m.symbol, x.m.id),
      price: x.m.price,
      chg24h: x.m.chg24h,
      chg7d: x.m.chg7d,
      rsi: x.m.rsi,
      volRatio: x.m.volRatio,
      rangePos: x.m.rangePos,
      rangeBounds: x.m.rangeBounds,
      score,
      // Which side this specific row was built for — always matches
      // cfg.side for the regular boards (uniform by construction), but the
      // favorites section (below) mixes both, so boardHtml uses this per
      // row rather than the board-level cfg.side for anything row-specific.
      dir,
      consolidating: accumVote ? accumVote.dir : null,
      quality: (qualityScores && qualityScores[x.m.symbol]) || null,
      rotation: (rotationStatus && rotationStatus[x.m.symbol]) || null,
      // The WLFI case (user-requested 2026-08-22): this asset's call
      // reversed direction recently enough to be worth a caution note —
      // "called bottomed, switched to breakdown risk 3h ago" — surfaced
      // regardless of which side x.c currently leans, same reasoning as
      // accumVote above. flipStability only appears once enough of this
      // symbol's OWN past flips have matured to say whether they tend to
      // hold or revert (see loadCallFlipData's MIN_RELIABILITY_SAMPLES
      // gate) — informational either way, never a vote on dir/score.
      recentFlip: (callFlipData && callFlipData.recentFlips[x.m.symbol]) || null,
      flipStability: (callFlipData && callFlipData.stability[x.m.symbol]) || null,
      // "Long-term potential" (user-requested 2026-08-24) — see
      // detectPossibleLongTermBottom's own docs for the real research
      // behind this and why it carries no ranking/confidence number.
      // Informational only, same discipline as quality/rotation — never a
      // vote on dir/score. Not financial advice.
      longTermPotential: (longTermBottomStatus && longTermBottomStatus[x.m.symbol]) || null,
      // Cross-sectional standing: is this asset expected to beat or lag the
      // rest of its class over the next day? A SEPARATE question from `dir`,
      // gated by its own matured decile evidence, and deliberately carried on
      // the same row so a reader can see both at once — including the common
      // case where one is published and the other withheld. Null only when the
      // lane abstained entirely (no coefficients, or a universe too small to
      // rank), which is different from a decile that was measured and withheld.
      excessReturn: xsBySymbol.get(x.m.symbol) || null,
      conf: { agree: side === 'long' ? x.c.bull : x.c.bear, total: x.c.total },
      drivers: side === 'long' ? x.c.longNotes : x.c.shortNotes,
      horizon,
      range: horizon ? predictedRange(x.m.price, horizon.days, score, dir, moveStats, x.m.symbol, x.m.bandVolPct ?? x.m.volPct, x.m.bandHistK) : null,
      analysis: {
        input_interval: x.m.inputInterval || null,
        history_source: x.m.historySource || null,
        observations: x.m.historyObservations || null,
        data_quality: x.m.dataQuality || 'unknown',
        reference_price: x.m.price,
        analyzed_at: ctx.nowIso || null
      },
      topIndicator: topIndicator(reliability, x.m.symbol, kind, ctx.directionBaselines),
      ...(x.m.val ? { val: { target: x.m.val.target, upside: x.m.val.upside, recKey: x.m.val.recKey, source: x.m.val.source } } : {}),
      ...(x.m.daysToEarnings != null ? { daysToEarnings: Math.round(x.m.daysToEarnings * 10) / 10 } : {}),
      ...(x.m.funding != null ? { funding: x.m.funding } : {}),
      ...(x.m.openInterest != null ? { openInterest: x.m.openInterest } : {}),
      ...(x.m.distHigh52w != null ? { distHigh52w: x.m.distHigh52w } : {}),
      ...(x.m.rank != null ? { mcapRank: x.m.rank } : {}),
      ...(x.m.volLookbackDays != null ? { volLookbackDays: x.m.volLookbackDays } : {}),
      ...(x.m.dailyMoves ? { dailyMoves: x.m.dailyMoves } : {}),
      ...(x.m.id ? { id: x.m.id } : {}) // CoinGecko coin id (crypto only) — lets the dashboard link out to a real coin page
    };
  };
  const sortSide = (side) => scored
    .slice()
    .sort((a, b) => (side === 'long' ? b.c.long - a.c.long : b.c.short - a.c.short)
      || (side === 'long' ? b.c.bull - a.c.bull : b.c.bear - a.c.bear))
    .slice(0, 10)
    .map(x => entry(x, side));
  // Pinned section, independent of top-10 rank on either board — see
  // FAVORITE_SYMBOLS' own docs. Each favorite shows on whichever side its
  // OWN current confluence actually leans (mirroring compositeCall's own
  // long-vs-short pick), reusing entry() directly rather than a second
  // row-building implementation. Crypto only (FAVORITE_SYMBOLS is an
  // all-crypto list); stocks always get an empty array so the dashboard
  // never has to branch on whether the key exists.
  const favorites = kind === 'crypto'
    ? scored
        .filter(x => FAVORITE_SYMBOLS.has(x.m.symbol))
        .map(x => entry(x, x.c.long >= x.c.short ? 'long' : 'short'))
    : [];
  // "Long-term potential" (user-requested 2026-08-24) — a pinned section
  // same as favorites above, independent of top-10 rank: a quiet asset
  // sitting near a fresh multi-month/year low may not have a strong
  // enough immediate confluence score to make breakout/breakdown at all,
  // but that's exactly the point of this list. Crypto only, same
  // reasoning as favorites (longTermBottomStatus is crypto-only).
  // Ranked and capped per class; see rankLongTermCandidates.
  const longTermPotential = longTermBottomStatus
    ? rankLongTermCandidates(scored
        .filter(x => longTermBottomStatus[x.m.symbol])
        .map(x => ({ symbol: x.m.symbol, x, status: longTermBottomStatus[x.m.symbol] })))
        .map(({ x, rank, rankScore }) => {
          const e = entry(x, x.c.long >= x.c.short ? 'long' : 'short');
          if (e.longTermPotential) e.longTermPotential = { ...e.longTermPotential, rank, rankScore };
          return e;
        })
    : [];
  return { breakout: sortSide('long'), breakdown: sortSide('short'), universe: metrics.length, votesLog, priceLog, rangeLog, xsLog, allSymbols, favorites, longTermPotential };
}

// ----------------------------- HANDLER --------------------------------------

// ----------------------------- BUILD PAYLOAD --------------------------------
// The full engine: ~130 outbound fetches plus indicator math across ~260
// assets. Exported so scripts/build-signals.mjs (run from GitHub Actions,
// not from the Worker) can import this exact implementation rather than a
// hand-copied duplicate that could drift from it.

// Returns { payload, log }: `payload` is the servable JSON (what goes to KV
// and the dashboard); `log` is the per-asset vote/price data reliability.mjs
// needs to score past forecasts and isn't meant to be public.
// Matched-clock collection with exact provider IDs; never classify a gold peg or
// tokenized equity as USD liquidity. Missing/stale values remain visible.
export function marketFlowSnapshot(markets, observedAt) {
  const stableIds = new Set(['tether','usd-coin','dai','first-digital-usd','true-usd','ethena-usde','paypal-usd','usdd','frax','liquity-usd','paxos-standard','gemini-dollar','ripple-usd','usd1-wlfi','global-dollar']);
  const majorIds = new Set(['bitcoin','ethereum','solana','stellar','ripple','hedera-hashgraph','hyperliquid','binancecoin','dogecoin','cardano','tron']);
  const seen = new Set(), rows = [];
  for (const c of Array.isArray(markets) ? markets : []) {
    if (!c.id || seen.has(c.id) || (!stableIds.has(c.id) && !majorIds.has(c.id))) continue;
    seen.add(c.id);
    const age = Date.parse(observedAt) - Date.parse(c.last_updated);
    const validVolume = Number.isFinite(c.total_volume) && c.total_volume >= 0;
    rows.push({observedAt, id:c.id, symbol:String(c.symbol || '').toUpperCase(),
      group:stableIds.has(c.id) ? 'usd-stable' : 'crypto', providerAt:c.last_updated || null,
      volume:validVolume ? c.total_volume : null,
      mcap:Number.isFinite(c.market_cap) && c.market_cap > 0 ? c.market_cap : null,
      price:Number.isFinite(c.current_price) && c.current_price > 0 ? c.current_price : null,
      quality:!Number.isFinite(age) ? 'missing-provider-time' : age < -60000 ? 'future-provider-time' : age > 1800000 ? 'stale' : !validVolume ? 'missing-volume' : 'ok'});
  }
  return rows;
}

export async function buildPayload(env, reliability, reliabilityByHorizon, moveStats, rangeReliability, todStats, fundingHistory, sentimentMap, leadLagSignals, leaderReturns, swingTimeStats, recentEvents, tvlSeries, ivHistory, reliabilityByRegime, srLevels, srBreakStats, marketReturn, yieldSpreadChange, qualityData, rotationStatus, callFlipData, longTermBottomStatus, techniquePriors, comboReliability, directionBaselines, detailedCalibration, dailyRangeStats, todEdge, scoreCalibration, xsCoefficients, decileEvidence, liveFundamentals) {
  const started = Date.now();
  const nowIso = new Date().toISOString();
  const overrides = parseTrefisOverrides(env && env.TREFIS_OVERRIDES);

  const [cryptoR, globalR, fngR, trendR, fundR, stocksR, overviewR, valR, benchR, binGlobalR, binPerpR] = await Promise.allSettled([
    getCryptoMarkets(),
    getGlobal(),
    getFearGreed(),
    getTrending(),
    getFundingMap(),
    pool(STOCK_WATCHLIST, POOL_CONCURRENCY, getStock),
    // '6mo', not '1mo': SPY's closes double as the equities correlation
    // benchmark now, and 1 month (~21 daily bars) is too thin for a real
    // 30-day-returns correlation. Same single fetch either way, just more
    // history per call.
    pool(OVERVIEW_SYMBOLS, 3, (s) => yahooDaily(s, '6mo')),
    getAllValuations(STOCK_WATCHLIST),
    // Macro benchmarks (see BENCHMARK_SYMBOLS docs) — fetched by Yahoo
    // ticker, relabeled to the stable `symbol` name before use since the
    // two differ (e.g. yahoo 'DX-Y.NYB' -> symbol 'DXY').
    pool(BENCHMARK_SYMBOLS, 3, benchmarkDaily),
    // One extra request per build, and the thing that lets tier 1 of
    // fetchCryptoDailyHistories know which coins it can even ask for.
    binanceGlobalTradablePairs(),
    binanceGlobalPerpBases()
  ]);

  const trending = trendR.status === 'fulfilled' ? trendR.value : new Set();
  const funding = fundR.status === 'fulfilled' ? fundR.value : {};
  // Never throws in the caller's face: a failed discovery call just means tier
  // 1 is empty this build and every coin falls through to Yahoo/CoinGecko,
  // i.e. degraded but not broken.
  const binanceGlobalPairs = binGlobalR.status === 'fulfilled' ? binGlobalR.value : new Set();
  const binancePerps = binPerpR.status === 'fulfilled' ? binPerpR.value : new Set();

  // Market-wide context, computed once and handed to every asset's
  // scoring (see the "reversal" technique): Fear & Greed for crypto, and
  // where VIX sits in its own recent range for equities (a fixed VIX level
  // means different things in calm vs turbulent years, so "elevated
  // relative to its own last month" is the meaningful read, not an
  // absolute threshold). Computed from data already being fetched for the
  // overview tiles — no extra calls.
  const idx = {};
  for (const settled of [overviewR, benchR]) {
    if (settled.status !== 'fulfilled') continue;
    for (const r of settled.value) {
      if (r && !r._error && r.closes && r.closes.length >= 2) {
        const prev = r.closes[r.closes.length - 2];
        idx[r.symbol] = {
          price: r.price,
          chg24h: prev ? ((r.price / prev) - 1) * 100 : null,
          rangePos: rangePos(r.closes, r.price)
        };
      }
    }
  }
  const marketContext = {
    fearGreed: fngR.status === 'fulfilled' && fngR.value ? fngR.value.value : null,
    vixRangePos: idx['^VIX'] ? idx['^VIX'].rangePos : null
  };
  // Shared by both rankBoards calls below (crypto and stock) — see
  // evaluateTechniques' docs for why this is one object, not positional args.
  const qualityScores = computeQualityScores(qualityData || {});
  const ctx = { marketContext, reliabilityByHorizon, moveStats, todStats, nowIso, leadLagSignals, leaderReturns, swingTimeStats, recentEvents, tvlSeries, reliabilityByRegime, srLevels, srBreakStats, marketReturn, yieldSpreadChange, qualityScores, rotationStatus, callFlipData, longTermBottomStatus, techniquePriors, comboReliability, directionBaselines, xsCoefficients, decileEvidence };

  // One volatility factor per class for the volatility band (applyBandCalibration).
  const bandCalibration = {};
  let cryptoBoards = { breakout: [], breakdown: [], universe: 0 };
  let cryptoStableValue = [];
  const trackedRangeInputs = {};
  let btc = null, eth = null;
  let cryptoDailyOk = 0, cryptoDailyTotal = 0, ambiguousCrypto = [];
  // Per-supplier provenance for the health block. A tier silently going dark
  // (Binance geo-blocking the runner, Yahoo changing its crypto ticker shape)
  // otherwise shows up only as an unexplained coverage drop; this names which
  // one stopped answering.
  const cryptoDailyBySource = {};
  let binanceSpotSymbols = [];
  if (cryptoR.status === 'fulfilled' && Array.isArray(cryptoR.value)) {
    const raw = cryptoR.value;
    for (const c of raw) {
      if (c.id === 'bitcoin') btc = { price: c.current_price, chg24h: c.price_change_percentage_24h };
      if (c.id === 'ethereum') eth = { price: c.current_price, chg24h: c.price_change_percentage_24h };
    }
    // Split, not filter. A peg is excluded from every directional board
    // (see isNonDirectionalAsset — a $1 asset has no breakout to call and
    // no range to consolidate into), but it is NOT thrown away: the user's
    // point on 2026-08-31 was that a stablecoin going quiet is itself
    // possible information about where the money that is NOT in it is
    // about to go, and that belongs in the research lane rather than on a
    // board. stableValueRows is what build-signals.mjs logs to
    // stable_value_observations for exactly that.
    const stableValueRows = [];
    const directional = [];
    for (const c of raw) {
      const spark = (c.sparkline_in_7d && c.sparkline_in_7d.price || []).filter(v => v != null);
      // One pegBehaviour pass per asset: its result is needed both for the
      // decision and for the logged row, and isNonDirectionalAsset would
      // otherwise recompute the same median internally.
      const peg = pegBehaviour(spark);
      const known = isStableValueAsset(c);
      if (known || peg.pegged || (looksLikePegByName(c) && peg.medianPct != null && peg.medianPct <= PEG_MEDIAN_BAR_RETURN_PCT * 4)) {
        stableValueRows.push({
          symbol: (c.symbol || '').toUpperCase(),
          id: c.id,
          name: c.name,
          price: c.current_price,
          mcap: c.market_cap || 0,
          volume: c.total_volume || 0,
          // How far off the peg it currently sits, and how tightly it is
          // holding — the two numbers a depeg/stress study needs.
          medianBarPct: peg.medianPct,
          // Distance from the level this asset is actually pinned to,
          // taken as its own 7-day median rather than a hardcoded $1 —
          // the same test has to work for BCAP (~$106) and USTB (~$11) as
          // for a dollar stablecoin, and none of them announce their
          // anchor. This is the depeg-stress variable; the daily row keeps
          // its running maximum.
          deviationPct: pegAnchorDeviationPct(spark, c.current_price),
          chg24h: c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h,
          // Why it was excluded, so a wrong exclusion is auditable later
          // rather than invisible.
          basis: known ? 'known' : 'behaviour'
        });
        continue;
      }
      if (!hasCrossClassTickerCollision(c.symbol)) directional.push(c);
    }
    cryptoStableValue = stableValueRows;
    const isFavorite = (c) => FAVORITE_SYMBOLS.has((c.symbol || '').toUpperCase());
    // Beyond CRYPTO_CHEAP_TAIL_RANK, clearing the floors is necessary but not
    // sufficient: the coin also has to be servable by a ticker-keyed venue.
    // The whole point of widening to 500 was to pick up the ~68 liquid mid-caps
    // Binance already serves for free, NOT to lengthen the paced per-coin
    // CoinGecko queue by 45 of the thinnest names in the set — that queue is
    // the build's wall-clock bottleneck and the thing that gets this project
    // rate-limited. See CRYPTO_CHEAP_TAIL_RANK for the measurements.
    //
    // Rank is read from CoinGecko's own market_cap_rank rather than array
    // position, so a coin missing from a page (or a page that failed) cannot
    // silently shift everything after it across the boundary.
    //
    // Favorites bypass this exactly as they bypass the floors: "always tracked"
    // has to mean always, and the rescue pass below exists for precisely the
    // favorite whose venue lookup fails.
    const admitted = directional.filter(c => admitsCryptoCandidate(c, { favorite: isFavorite(c), binancePairs: binanceGlobalPairs, binancePerps }));
    const {coins: qualifying, ambiguous} = uniqueForecastCoins(admitted);
    ambiguousCrypto = ambiguous;
    // Favorites first, before anything else spends the per-IP rate-limit
    // budget. "Always tracked" has to mean always, and until now the pinned
    // assets queued in whatever order CoinGecko's market-cap page returned and
    // took their chances with everything else — see binanceGlobalDailyHistory's
    // docs for the build where that silently cost the board SOL/XLM/XRP/HYPE.
    // Costs nothing: same call count, same pacing, different order. Array#sort
    // is stable, so market-cap order still holds among the rest.
    qualifying.sort((a, b) => (isFavorite(b) ? 1 : 0) - (isFavorite(a) ? 1 : 0));

    // Three suppliers tried in cost order, not one rate-limited host asked
    // repeatedly — see fetchCryptoDailyHistories for the measurements behind
    // the ordering and for why this both widens coverage and shortens the
    // build. `sources` is per-coin provenance, surfaced in health below so a
    // supplier quietly going dark is visible in the diagnostics rather than
    // only as a coverage drop.
    const { histories, sources: historySources } = await fetchCryptoDailyHistories(qualifying, binanceGlobalPairs);

    // Rescue pass, favorites only and bounded at FAVORITE_SYMBOLS.size extra
    // calls. The tiered fetch above improves the odds; it cannot guarantee
    // them, and a pinned asset vanishing from its own board is the one failure
    // this section exists to prevent.
    //
    // Narrower than it used to be, on purpose: this pass predates
    // fetchCryptoDailyHistories and its whole job was to ask a DIFFERENT venue
    // than the single CoinGecko queue. Every venue it knows about is now tried
    // for every coin, so the only rescues left worth attempting are the two the
    // tiers genuinely cannot repeat — Binance for a favorite that the pair
    // discovery call did not list (a failed or stale exchangeInfo, not the coin
    // actually being absent), and one more paced CoinGecko attempt for a
    // failure that can still change (isRetryableHistoryFailure). HYPE remains
    // the standing example of a favorite no ticker-keyed venue serves.
    //
    // This raises the odds of having daily bars; it does NOT relax what counts
    // as daily bars. Whatever comes back still faces the same inputInterval
    // gate below as every other coin, and both ticker-keyed paths prove the
    // series belongs to this asset before returning it. A favorite with no
    // trustworthy series still sits the build out.
    for (let i = 0; i < qualifying.length; i++) {
      const coin = qualifying[i];
      if (!isFavorite(coin) || !histories[i] || !histories[i]._error) continue;
      const sym = (coin.symbol || '').toUpperCase();
      if (!binanceGlobalPairs.has(sym)) {
        try {
          histories[i] = await binanceGlobalDailyHistory(sym, coin.current_price);
          historySources[i] = 'binance';
          continue;
        } catch (e) {
          console.warn(`favorite ${sym}: binance daily history unavailable (${(e && e.message) || e})`);
        }
      }
      if (!isRetryableHistoryFailure(histories[i])) continue;
      await new Promise((r) => setTimeout(r, CRYPTO_HISTORY_DELAY_MS));
      histories[i] = await getCryptoDailyHistory(coin.id, CRYPTO_HISTORY_DAYS, Date.now(), coin.current_price ?? null)
        .catch((err) => ({ _error: String((err && err.message) || err), _item: coin }));
      if (histories[i] && !histories[i]._error) historySources[i] = 'coingecko';
    }
    cryptoDailyTotal = histories.length;
    cryptoDailyOk = histories.filter(h => h && !h._error).length;
    for (const s of historySources) if (s) cryptoDailyBySource[s] = (cryptoDailyBySource[s] || 0) + 1;
    binanceSpotSymbols = qualifying.filter((c, i) => historySources[i] === 'binance').map((c) => (c.symbol || '').toUpperCase());

    const btcIdx = qualifying.findIndex(c => c.id === 'bitcoin');
    const btcCloses = btcIdx >= 0 && histories[btcIdx] && !histories[btcIdx]._error ? histories[btcIdx].closes : null;
    const btcBars = btcIdx >= 0 && histories[btcIdx] && !histories[btcIdx]._error ? histories[btcIdx].bars : null;

    const metrics = qualifying
      .map((c, i) => {
        const sym = (c.symbol || '').toUpperCase();
        const h = histories[i];
        const daily = h && !h._error ? h : null;
        const built = buildCryptoMetrics(c, { funding: funding[sym], fundingHistory: fundingHistory && fundingHistory[sym], ivHistory: ivHistory && ivHistory[sym], sentimentScore: sentimentMap && sentimentMap[sym], trending: trending.has(sym), daily, dailySource: historySources[i], benchCloses: btcCloses, benchBars: btcBars });
        if (isFavorite(c) && daily && built && built.inputInterval === '1d') {
          trackedRangeInputs[c.id] = {
            symbol: sym, asOf: nowIso, historySource: built.historySource,
            change7d: built.chg7d ?? null, obvSlope: built.obv ?? null,
            closes: daily.closes, volumes: daily.volumes, bars: daily.bars,
            priceTimes: daily.priceTimes, volumeTimes: daily.volumeTimes,
            price: built.price, volume24h: c.total_volume ?? null
          };
        }
        // Non-price features (open interest change, book depth) that the
        // cross-sectional fit computes from the archive but the live builders
        // never had. Without them a feature the fit SELECTED can be
        // uncomputable here, and xsForecast then returns null for every asset
        // and the lane goes quiet with no error — which is exactly what
        // happened when oi_px_divergence became the only selected feature.
        // Spread last so a live value never silently overwrites a price metric.
        const extra = liveFundamentals && liveFundamentals.get(sym);
        return (built && extra) ? Object.assign(built, extra) : built;
      })
      // Never run day-based RSI/MACD/reversal logic on CoinGecko's hourly
      // fallback and then label/calibrate it as a daily forecast. Assets whose
      // daily fetch failed simply wait for a later build; the separate scalp
      // view handles genuinely intraday observations.
      .filter((m) => m && m.inputInterval === '1d');
    bandCalibration.crypto = applyBandCalibration(metrics);
    cryptoBoards = rankBoards(metrics, 'crypto', reliability, ctx);
  }

  let stockBoards = { breakout: [], breakdown: [], universe: 0 };
  const stockFailures = [];
  const valMap = valR.status === 'fulfilled' ? valR.value.map : {};
  if (stocksR.status === 'fulfilled') {
    const spyRow = overviewR.status === 'fulfilled' ? overviewR.value.find(r => r && !r._error && r.symbol === 'SPY') : null;
    const spyCloses = spyRow ? spyRow.closes : null;
    const metrics = [];
    for (const r of stocksR.value) {
      if (r && !r._error) {
        const m = buildStockMetrics(r, valMap[r.symbol], overrides[r.symbol], spyCloses, ivHistory && ivHistory[r.symbol], spyRow?.dates);
        if (m) metrics.push(m);
      } else stockFailures.push(r && r._item);
    }
    bandCalibration.stock = applyBandCalibration(metrics);
    stockBoards = rankBoards(metrics, 'stock', reliability, ctx);
  }

  // If both primary sources yielded nothing, this is a real outage: throw so
  // the caller serves the last good cache instead of overwriting it with an
  // empty payload.
  if (cryptoBoards.universe === 0 && stockBoards.universe === 0) {
    throw new Error('all primary data sources failed');
  }

  // Pull the reliability-learning log out before the boards go into the
  // public payload — votesLog/priceLog/rangeLog/allSymbols are internal
  // bookkeeping, not something the dashboard or API consumer needs to see.
  const { votesLog: cryptoVotes, priceLog: cryptoPrices, rangeLog: cryptoRanges, xsLog: cryptoXs, allSymbols: cryptoAll, ...cryptoPublicRaw } = cryptoBoards;
  const { votesLog: stockVotes, priceLog: stockPrices, rangeLog: stockRanges, xsLog: stockXs, allSymbols: stockAll, ...stockPublicRaw } = stockBoards;

  // Publish a class's directional calls only while its own measured record
  // clears its own no-skill baseline. The votes above are logged either way,
  // so a suppressed class keeps accumulating the evidence that would let it
  // back in. See assetClassSkill/abstainBoards.
  const cryptoSkill = assetClassSkill(detailedCalibration, directionBaselines, 'crypto');
  const stockSkill = assetClassSkill(detailedCalibration, directionBaselines, 'stock');
  const calibration = { pooled: scoreCalibration || {}, detailed: detailedCalibration || {} };
  const cryptoPublic = cryptoSkill && cryptoSkill.proven
    ? gateBoardsBySignalConfidence(cryptoPublicRaw, 'crypto', reliabilityByHorizon, calibration, directionBaselines, rangeReliability)
    : abstainBoards(cryptoPublicRaw, cryptoSkill);
  const stockPublic = stockSkill && stockSkill.proven
    ? gateBoardsBySignalConfidence(stockPublicRaw, 'stock', reliabilityByHorizon, calibration, directionBaselines, rangeReliability)
    : abstainBoards(stockPublicRaw, stockSkill);
  const log = {
    generated_at: new Date().toISOString(),
    votes: [...(cryptoVotes || []), ...(stockVotes || [])],
    prices: [...(cryptoPrices || []), ...(stockPrices || [])],
    ranges: [...(cryptoRanges || []), ...(stockRanges || [])],
    // Cross-sectional lane casts, written to xs_forecast_log by
    // build-signals.mjs and scored later. Shadow only — see rankBoards.
    xsForecasts: [...(cryptoXs || []), ...(stockXs || [])],
    // Research lane, never a board (see the split in the crypto pipeline
    // above). build-signals.mjs writes these to stable_value_observations
    // so peg supply/volume/tightness accumulates as a real time series to
    // test hypotheses against, rather than being discarded at the filter.
    stableValue: cryptoStableValue,
    trackedRangeInputs,
    marketFlow: cryptoR.status === 'fulfilled' ? marketFlowSnapshot(cryptoR.value, new Date().toISOString()) : []
  };

  // Track record: which assets (either class) have DEMONSTRATED directional
  // skill — the Wilson lower bound on their matured directional accuracy
  // clears the measured no-skill baseline for their class. Full universe, not
  // just this hour's top 10 per side, since a strong record doesn't require
  // currently ranking.
  //
  // The bar used to be a pooled score above 95/100, which range containment
  // could carry on its own (see assetPredictionScore). Ranking is now by
  // lowerEdge — proven points above baseline — so an asset with a modest but
  // real edge outranks one with a flattering raw hit rate and no evidence.
  const enrichAll = (list, assetClass) => list.map((row) => ({ ...row, asset_class: assetClass, trackRecord: assetPredictionScore(row.symbol, reliability, rangeReliability, assetClass, directionBaselines) }));
  const cryptoUniverse = enrichAll(cryptoAll || [], 'crypto');
  const stockUniverse = enrichAll(stockAll || [], 'stock');
  const highAccuracyFor = (list) => list
    .map(({ symbol, name, price, id, trackRecord, asset_class }) => {
      const s = trackRecord;
      if (!s) return null;
      if (!s.proven) return null;
      return {
        symbol, name, asset_class,
        score: s.score, samples: s.samples,
        baseline: s.baseline, edge: s.edge, lowerEdge: s.lowerEdge,
        rangeContainment: s.range,
        price,
        ...(id ? { id } : {})
      };
    })
    .filter(Boolean);
  const highAccuracy = [
    ...highAccuracyFor(cryptoUniverse),
    ...highAccuracyFor(stockUniverse)
  ].sort((a, b) => b.lowerEdge - a.lowerEdge);
  log.signals = [...cryptoUniverse, ...stockUniverse].filter((r) => r.dir === 1 || r.dir === -1);

  const payload = {
    generated_at: log.generated_at,
    cache_seconds: CACHE_SECONDS,
    build_ms: Date.now() - started,
    // Must track OUTCOME_MODEL_VERSION in scripts/reliability.mjs. The two are
    // not imported from one constant because the Worker never loads that module
    // (it only reads KV), so this string is asserted against it in
    // test-worker.mjs instead — a payload claiming a version its own ledger is
    // not keyed to would make every accuracy figure on the page unverifiable.
    model: 'confluence-v9 (source-isolated funding, independent outcomes, calibrated abstention)',
    health: {
      coingecko: cryptoR.status === 'fulfilled',
      global: globalR.status === 'fulfilled' && !!globalR.value,
      fear_greed: fngR.status === 'fulfilled' && !!fngR.value,
      trending: trendR.status === 'fulfilled',
      funding: fundR.status === 'fulfilled',
      binance_global: binGlobalR.status === 'fulfilled' && binanceGlobalPairs.size > 0,
      binance_perps: binPerpR.status === 'fulfilled' && binancePerps.size > 0,
      valuation_ok: valR.status === 'fulfilled' ? valR.value.ok : 0,
      stocks_ok: STOCK_WATCHLIST.length - stockFailures.length,
      stocks_total: STOCK_WATCHLIST.length,
      crypto_daily_ok: cryptoDailyOk,
      ambiguous_crypto_symbols: ambiguousCrypto,
      crypto_daily_total: cryptoDailyTotal,
      // Which supplier answered for how many coins — see cryptoDailyBySource.
      crypto_daily_by_source: cryptoDailyBySource,
      trefis_overrides: Object.keys(overrides).length
    },
    // The factor each class's band was scaled by this build, and how many past
    // 7-day moves it was learned from. 1.0 means the raw 90-day window.
    bandCalibration,
    overview: {
      btc, eth,
      global: globalR.status === 'fulfilled' ? globalR.value : null,
      fear_greed: fngR.status === 'fulfilled' ? fngR.value : null,
      spy: idx['SPY'] || null,
      qqq: idx['QQQ'] || null,
      vix: idx['^VIX'] || null,
      dxy: idx['DXY'] || null,
      gold: idx['GOLD'] || null,
      oil: idx['OIL'] || null,
      ust2y: idx['UST2Y'] || null,
      ust10y: idx['UST10Y'] || null
    },
    crypto: cryptoPublic,
    stocks: stockPublic,
    // Per-class measured skill, so the dashboard can say WHY a class is or
    // isn't showing directional calls instead of silently rendering none.
    classSkill: { crypto: cryptoSkill, stock: stockSkill },
    highAccuracy,
    // Median/p80 daily range for the day-trading universe only (favorites plus
    // whatever has proven skill). Scoped rather than shipping all ~260 assets:
    // the read is only offered where it was asked for, and the payload is
    // already large. The Worker's cron divides today's move by these.
    // Best/worst hour per asset, already filtered to cells clearing both the
    // significance and split-half bars (loadTimeOfDayEdge).
    todEdge: todEdge && Object.keys(todEdge).length ? todEdge : null,
    dailyRange: (() => {
      if (!dailyRangeStats) return null;
      const syms = new Set([...FAVORITE_SYMBOLS, ...highAccuracy.map((r) => r.symbol)]);
      const out = {};
      for (const sym of syms) if (dailyRangeStats[sym]) out[sym] = dailyRangeStats[sym];
      return Object.keys(out).length ? out : null;
    })(),
    // Which crypto symbols /api/prices may tick from Binance by ticker: only
    // those whose Binance series this build matched to the coin's own price.
    binanceSpotSymbols,
    sources: {
      crypto: 'CoinGecko (top 100 by market cap, daily history per coin) + trending list',
      derivatives: 'CoinGecko aggregated derivatives (funding rate + open interest, highest-OI perpetual market per asset)',
      sentiment: 'alternative.me Fear & Greed (full history archived) + VIX positioning + CoinGecko community votes; CoinMarketCap Fear & Greed and CryptoPanic news sentiment where configured',
      equities: 'Yahoo Finance daily OHLCV (query1, then query2 on a transient failure)',
      valuation: 'Wall Street consensus targets via Yahoo; TREFIS_OVERRIDES env accepted',
      archive: 'Permanent daily-bar/funding/sentiment history (Yahoo full-depth + CoinGecko fallback) backs Fibonacci, time-of-day, and cross-asset lead/lag detection',
      note: 'Mechanical confluence composites. Not investment advice.'
    }
  };

  return { payload, log };
}

// ----------------------------- KV CACHE -------------------------------------

async function getCached(env) {
  if (!env || !env.FCS_CACHE) return null;
  try {
    const raw = await env.FCS_CACHE.get(CACHE_KEY);
    return raw ? sanitizePayloadForPublication(JSON.parse(raw)) : null;
  } catch { return null; }
}

async function recordRefreshDispatchStatus(env, status) {
  try {
    await env.FCS_CACHE.put(REFRESH_DISPATCH_STATUS_KEY, JSON.stringify({
      at: new Date().toISOString(),
      ...status
    }), { expirationTtl: REFRESH_DISPATCH_STATUS_SECONDS });
  } catch (error) {
    console.error('Unable to record signals refresh dispatch status:', error.message);
  }
}

async function getRefreshDispatchStatus(env) {
  if (!env || !env.FCS_CACHE) return null;
  try {
    const raw = await env.FCS_CACHE.get(REFRESH_DISPATCH_STATUS_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error('Unable to read signals refresh dispatch status:', error.message);
    return null;
  }
}

// Overlays the cron-refreshed price layer onto a built payload without
// touching anything the heavy engine computed. Only price and chg24h are
// replaced (plus a recomputed rangePos where the build gave us the bounds to
// do it honestly) — scores, directions, techniques and ranges are products of
// the model run and must keep the timestamp they were actually computed at.
// Returns the payload unchanged when there is no live layer, so this can never
// make the response worse than it was.
const otherCoin = (tick, row) => !!(tick?.id && row?.id && tick.id !== row.id);
export function mergeLivePrices(payload, live) {
  if (!payload || !live || (!live.crypto && !live.stocks)) return payload;
  const apply = (rows, table, builtAt) => (Array.isArray(rows) ? rows.map((r) => {
    const tick = r && table && table[r.symbol];
    if (!tick || tick.price == null) return r;
    // A ticker can pass to another coin between two builds; its price must not.
    if (otherCoin(tick, r)) return { ...r, price_at: builtAt };
    // A copy can come from the build before this one, and a price layer that
    // stopped can be older than the board. Neither may replace the board's price.
    // Stocks carry the time of the last trade: Friday's close never replaces a newer board price.
    const seenAt = Number.isFinite(tick.at ?? tick.traded_at) ? (tick.at ?? tick.traded_at) : Date.parse(live.generated_at);
    if (tick.copied_from !== undefined || seenAt < Date.parse(builtAt)) return { ...r, price_at: builtAt };
    const analysis = {
      ...(r.analysis || {}),
      reference_price: r.analysis && Number.isFinite(r.analysis.reference_price)
        ? r.analysis.reference_price
        : r.price,
      analyzed_at: r.analysis && r.analysis.analyzed_at ? r.analysis.analyzed_at : payload.generated_at
    };
    const out = { ...r, analysis, price: tick.price, price_at: Number.isFinite(tick.at ?? tick.traded_at) ? new Date(tick.at ?? tick.traded_at).toISOString() : live.generated_at };
    if (tick.chg24h != null) out.chg24h = tick.chg24h;
    // rangePos is a pure function of price against the build's own low/high,
    // so it can be kept honest at the new price. Anything needing recomputed
    // indicators is deliberately left alone.
    const b = r.rangeBounds;
    if (b && Number.isFinite(b.low) && Number.isFinite(b.high) && b.high > b.low) {
      out.rangePos = clamp((tick.price - b.low) / (b.high - b.low), 0, 1);
    }
    return out;
  }) : rows);
  const section = (sec, table, builtAt) => {
    if (!sec || typeof sec !== 'object') return sec;
    const out = {};
    for (const [k, v] of Object.entries(sec)) out[k] = Array.isArray(v) ? apply(v, table, builtAt) : v;
    return out;
  };
  return {
    ...payload,
    crypto: section(payload.crypto, live.crypto, sectionBuiltAt(payload, 'crypto')),
    stocks: section(payload.stocks, live.stocks, sectionBuiltAt(payload, 'stocks')),
    // The model layer's own age is unchanged and still reported by
    // generated_at; this says how fresh the numbers on screen actually are.
    prices_generated_at: live.generated_at,
    ...(live.feed ? { prices_feed: live.feed } : {})
  };
}

// Attaches the day-trading range read to the served payload. Computed at serve
// time from the live price plus the cron-tracked session extremes, so it is as
// current as the price layer rather than as stale as the last heavy build.
export function attachDayRange(payload, live, session) {
  if (!payload || !payload.dailyRange || !session || !session.bySymbol) return payload;
  const rows = indexBoardRows(payload);
  const universe = dayTradingUniverse(payload);
  const out = {};
  for (const key of universe) {
    const [assetClass, symbol] = key.split('|');
    const liveTable = assetClass === 'crypto' ? (live && live.crypto) : (live && live.stocks);
    // A copy from the build, or no tick at all, says nothing about where in
    // today's range the price is now.
    const tick = liveTable && liveTable[symbol];
    const price = tick && tick.copied_from === undefined && !otherCoin(tick, rows[key]) && !otherCoin(session.bySymbol[key], rows[key]) && !otherCoin(tick, session.bySymbol[key]) ? tick.price : NaN;
    if (!Number.isFinite(price)) continue;
    const observed = tick.at ?? tick.traded_at;
    if (observed != null && (!Number.isSafeInteger(observed) || observed < 0 || observed > 8640000000000000 ||
        observed < Date.parse(rows[key]?.price_at || sectionBuiltAt(payload, assetClass === 'crypto' ? 'crypto' : 'stocks')) ||
        new Date(observed).toISOString().slice(0, 10) !== session.date)) continue;
    const sig = dayRangeSignal(symbol, price, session.bySymbol[key], payload.dailyRange, rows[key]);
    if (sig) out[key] = { ...sig, symbol, asset_class: assetClass };
  }
  if (!Object.keys(out).length) return payload;
  return { ...payload, dayRange: out, dayRange_session_date: session.date };
}

function isFresh(payload, nowMs = Date.now()) {
  if (!payload || !payload.generated_at) return false;
  const age = nowMs - Date.parse(payload.generated_at);
  return age >= -LIVE_QUOTE_MAX_AHEAD_MS && age < CACHE_SECONDS * 1000;
}

// GitHub's body distinguishes failure causes the status code alone does not:
// 403 covers a token missing Actions:write, a fine-grained token that never had
// this repo selected, an expired token, AND a secret set on the wrong Worker
// (this account has both `frontier-capital-signals` and
// `frontiercapitalsignals`, which differ only by hyphens). Shared by every
// dispatcher here so a second one cannot regress to reporting a bare status.
async function readGitHubErrorDetail(response) {
  try {
    const body = await response.text();
    if (!body) return '';
    const parsed = JSON.parse(body);
    return parsed && parsed.message ? ` — ${parsed.message}` : ` — ${body.slice(0, 200)}`;
  } catch {
    return ''; // body unavailable or not JSON; the status alone still gets reported
  }
}

// Asks GitHub to run one workflow at most once per `spec.intervalSeconds`. The
// KV key IS the schedule: it is written with that interval as its TTL, so the
// key's own expiry opens the next slot and no timestamp arithmetic is needed.
//
// The slot is claimed BEFORE the outbound call, not after, so two overlapping
// cron invocations cannot both decide to dispatch. On failure the key is
// rewritten with the short failure cooldown instead, so a broken token retries
// in minutes rather than holding the lane shut for a whole interval -- the same
// asymmetry dispatchRefreshIfStale learned the hard way.
export async function dispatchWorkflowOnCadence(env, spec, nowMs = Date.now()) {
  if (!env || !env.FCS_CACHE) throw new Error('FCS_CACHE binding is required for cadence dispatch');
  // A clock-aligned lane keys its lock on the UTC hour, so it fires exactly once
  // per hour, on the first tick at or after `afterMinute`, whenever the last
  // run happened to be.
  let key = spec.key;
  let ttl = spec.intervalSeconds;
  if (spec.alignToHour) {
    const now = new Date(nowMs);
    if (now.getUTCMinutes() < (spec.afterMinute || 0)) return false;
    key = `${spec.key}:${now.toISOString().slice(0, 13)}`;
    ttl = 2 * 3600;
  }
  // The same, by UTC day: once per day, on the first tick at or after
  // afterHour:afterMinute. A failed dispatch retries later the same day.
  if (spec.alignToDay) {
    const now = new Date(nowMs);
    if (now.getUTCHours() * 60 + now.getUTCMinutes() < (spec.afterHour || 0) * 60 + (spec.afterMinute || 0)) return false;
    key = `${spec.key}:${now.toISOString().slice(0, 10)}`;
    ttl = 2 * 86400;
  }
  if (await env.FCS_CACHE.get(key)) return false;
  // Not knowing is not "it has not run": an unreadable report waits for the next tick.
  if (spec.unlessReported) {
    // The day a run started counts: one that crossed midnight was yesterday's.
    // A run that reported a failed part gets this one more try.
    const row = await env.FCS_DB.prepare("SELECT status, COALESCE(json_extract(detail_json, '$.started_at'), checked_at) AS started_at FROM data_health WHERE source = ?").bind(spec.unlessReported).first();
    if (row?.status !== 'failed' && row?.started_at?.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10)) return false;
  }
  try {
    if (!env.GITHUB_ACTIONS_TOKEN) throw new Error(`GITHUB_ACTIONS_TOKEN Worker secret is required to dispatch ${spec.workflow}`);
    await env.FCS_CACHE.put(key, new Date().toISOString(), { expirationTtl: ttl });
    const response = await fetch(`${GITHUB_WORKFLOW_DISPATCH_BASE}${spec.workflow}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_ACTIONS_TOKEN}`,
        'User-Agent': 'frontier-capital-signals',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref: 'main' })
    });
    if (!response.ok) {
      throw new Error(`GitHub ${spec.workflow} dispatch failed: HTTP ${response.status}${await readGitHubErrorDetail(response)}`);
    }
  } catch (error) {
    try {
      // The same key the success path used, so an aligned lane retries later
      // in the SAME hour after the cooldown rather than waiting for the next.
      await env.FCS_CACHE.put(key, new Date().toISOString(), { expirationTtl: REFRESH_DISPATCH_FAILURE_COOLDOWN_SECONDS });
    } catch (cooldownError) {
      console.error(`Unable to set ${spec.workflow} dispatch cooldown:`, cooldownError.message);
    }
    throw error;
  }
  return true;
}

// Dispatches the existing GitHub Actions refresh workflow only after the
// serving payload is stale. The token is a Cloudflare Worker secret, never a
// client-facing variable; it needs only the repository's Actions write scope.
// A workflow input tells the build script to retain its normal freshness gate,
// so queued duplicate dispatches stay cheap no-ops rather than forced rebuilds.
export async function dispatchRefreshIfStale(env) {
  const cached = await getCached(env);
  if (isFresh(cached)) return false;
  if (!env || !env.FCS_CACHE) throw new Error('FCS_CACHE binding is required for stale-cache refresh dispatch');
  try {
    if (!env.GITHUB_ACTIONS_TOKEN) throw new Error('GITHUB_ACTIONS_TOKEN Worker secret is required to dispatch a stale signals refresh');
    const existingLock = await env.FCS_CACHE.get(REFRESH_DISPATCH_LOCK_KEY);
    if (existingLock) return false;
    await env.FCS_CACHE.put(REFRESH_DISPATCH_LOCK_KEY, new Date().toISOString(), { expirationTtl: REFRESH_DISPATCH_LOCK_SECONDS });
    const response = await fetch(GITHUB_REFRESH_DISPATCH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_ACTIONS_TOKEN}`,
        // GitHub requires an explicit caller identity. Unlike curl/Node, a
        // Worker subrequest must not rely on a client-supplied default.
        'User-Agent': 'frontier-capital-signals',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref: 'main', inputs: { force: 'false' } })
    });
    if (!response.ok) {
      // Capture GitHub's own explanation, not just the status code. A bare
      // "HTTP 403" cost a whole round trip to diagnose: 403 covers a token
      // missing Actions:write, a fine-grained token that never had this repo
      // selected, an expired token, AND a secret that was set on the wrong
      // Worker (this account has both `frontier-capital-signals` and
      // `frontiercapitalsignals`, which differ only by hyphens). GitHub's body
      // distinguishes them; the status code alone does not.
      throw new Error(`GitHub signals refresh dispatch failed: HTTP ${response.status}${await readGitHubErrorDetail(response)}`);
    }
    await recordRefreshDispatchStatus(env, { result: 'dispatched' });
  } catch (error) {
    // Previously this DELETED the lock, so a persistently failing dispatch
    // retried on literally every request — which is exactly what happened
    // while the token sat unscoped: a 403 per request, forever, with the
    // failure visible only to anyone who thought to read /api/refresh-status.
    // Hold a short cooldown instead: long enough to stop hammering GitHub,
    // far shorter than the success lock so real recovery is not blocked.
    try {
      await env.FCS_CACHE.put(REFRESH_DISPATCH_LOCK_KEY, new Date().toISOString(), { expirationTtl: REFRESH_DISPATCH_FAILURE_COOLDOWN_SECONDS });
    } catch (lockError) {
      console.error('Unable to set signals refresh dispatch cooldown:', lockError.message);
    }
    await recordRefreshDispatchStatus(env, { result: 'failed', error: error.message });
    throw error;
  }
  return true;
}

// Keeps the live price layer warm on the Cloudflare cron. Writes through the
// same KV key /api/prices serves from, so a visitor gets an already-fresh
// answer with no upstream call on the request path at all.
async function getSessionExtremes(env) {
  if (!env || !env.FCS_CACHE) return null;
  try {
    const raw = await env.FCS_CACHE.get(SESSION_EXTREMES_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function putSessionExtremes(env, value) {
  if (!env || !env.FCS_CACHE) return;
  try {
    await env.FCS_CACHE.put(SESSION_EXTREMES_KEY, JSON.stringify(value), { expirationTtl: SESSION_EXTREMES_TTL_SECONDS });
  } catch (error) {
    console.error('Unable to persist session extremes:', error.message);
  }
}

// Which assets the day-trading read covers. Deliberately narrow, as the user
// scoped it: the always-tracked favorites plus whatever the engine has actually
// proven it can call. Running it across all ~260 assets would multiply the
// alert volume without improving any single entry.
export function dayTradingUniverse(payload) {
  // Emits "assetClass|symbol" keys. FAVORITE_SYMBOLS is a crypto-only list (see
  // its own docs), and highAccuracy rows carry their own asset_class.
  const keys = new Set();
  for (const sym of FAVORITE_SYMBOLS) keys.add(`crypto|${sym}`);
  for (const r of (payload && payload.highAccuracy) || []) {
    if (r && r.symbol && r.asset_class) keys.add(`${r.asset_class}|${r.symbol}`);
  }
  return keys;
}

export async function refreshLivePriceLayer(env) {
  try {
    const cached = await getCached(env), retryUntil = Date.now() + RELAY_WAIT_MS;
    if (!cached) return false;
    const body = await buildLivePrices(env, cached, { previous: await getCachedLivePrices(env), retryUntil });
    if (!body) return false;
    await putCachedLivePrices(env, body);

    // Accumulate today's high/low/open from this tick. This is the only
    // continuously-sampled input the day-trading read has, and it has to come
    // from here: asset_hourly_bars is current for 2 of the 7 favorites, and
    // intraday_price_ticks sits at ~8 samples/day because its GitHub cron is
    // being dropped.
    const nowIso = new Date().toISOString();
    const prevSession = await getSessionExtremes(env);
    const session = updateSessionExtremes(prevSession, body, nowIso);
    await putSessionExtremes(env, session);

    // Range exhaustion remains visible as a measurement. It deliberately does
    // not notify a long/short entry until a separately scored setup earns that
    // direction; freshness cannot compensate for missing predictive evidence.
    await Promise.all([
      dispatchDayZoneAlerts(env, cached, body, new Date().toISOString(), (zones, iso) => relayedDayZoneQuotes(env, zones, iso, retryUntil), { tops: phoneOn('forecast-top') }).catch(error => {
        console.error('Day-zone alerts failed:', error.message);
      }),
      (phoneOn('best-hour') ? dispatchBestHourAlerts(env, cached, nowIso) : Promise.resolve(0)).catch(error => {
        console.error('Best-hour alerts failed:', error.message);
      })
    ]);
    return true;
  } catch (error) {
    console.error('Live price layer refresh failed:', error.message);
    return false;
  }
}

function nowSeconds() { return Math.floor(Date.now() / 1000); }

// Fires shortly BEFORE a proven hour opens, since an alert sent once the window
// has already started is not actionable. The cron runs every 5 minutes, so the
// lead window has to be at least that wide to avoid being skipped over.
const BEST_HOUR_LEAD_MIN = 10;
const BEST_HOUR_ALERT_STATE_KEY = 'signals:best-hour-alert-state';
const BEST_HOUR_ALERT_TTL_SECONDS = 26 * 3600;

export function dueBestHourAlerts(bestHours, nowIso, alreadyFired) {
  const due = [];
  for (const [key, x] of Object.entries(bestHours || {})) {
    for (const kind of ['buy', 'sell']) {
      const w = x[kind];
      if (!w) continue;
      const mins = minutesUntilSlot(w.slot, nowIso);
      if (mins == null) continue;
      if (mins <= 0 || mins > BEST_HOUR_LEAD_MIN) continue;
      const stateKey = `${key}|${kind}|${nowIso.slice(0, 10)}`;
      if (alreadyFired && alreadyFired[stateKey]) continue;
      due.push({ key, kind, stateKey, symbol: x.symbol, assetClass: x.asset_class, window: w, minutesUntil: mins });
    }
  }
  return due;
}

// ntfy.sh answers 429 to Cloudflare's shared addresses: 49 refusals and 16
// timeouts in the week to 2026-12-20, every try from 18:00 to 19:35 on 12-14.
// A push it does not take is left in D1, and the trading host sends it within a
// minute (scripts/quote-relay.mjs). Returns { how: 'sent' }, { how: 'queued',
// id }, or null when neither worked and the caller must not count it as delivered.
//
// key: one queued copy per alert, however often the Worker fails to note that
// it was sent (Codex review, 2026-12-21: eight copies of one XLM alert). A copy
// that expired unsent is renewed, since the phone never had it.
// expiresAt: a push that means nothing later, such as "the hour starts at
// 21:00", is never sent after that time.
const PUSH_QUEUE_TTL_MS = 10 * 60_000;
export async function sendPush(env, { title, message, priority = 'default', tags = [], click }, nowIso = new Date().toISOString(), { key = null, expiresAt = null } = {}) {
  let why;
  try {
    const res = await fetchWithTimeout(`https://ntfy.sh/${env.NTFY_TOPIC}`, { method: 'POST',
      headers: { Title: title, Priority: priority, Tags: tags.join(','), ...(click ? { Click: click } : {}) }, body: message });
    if (res.ok) return { how: 'sent' };
    why = `HTTP ${res.status}`;
  } catch (error) { why = error.message; }
  try {
    if (!env.FCS_DB) throw new Error('no database');
    const expires = Math.min(Date.parse(nowIso) + PUSH_QUEUE_TTL_MS, Number.isFinite(Date.parse(expiresAt)) ? Date.parse(expiresAt) : Infinity);
    if (!(expires > Date.parse(nowIso))) throw new Error('already out of date');
    const body = JSON.stringify({ title, message, priority, tags, click });
    let row = await env.FCS_DB.prepare(`INSERT INTO push_outbox (queued_at, expires_at, body, dedupe_key) VALUES (?, ?, ?, ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET queued_at = excluded.queued_at, expires_at = excluded.expires_at, body = excluded.body, attempts = 0
      WHERE push_outbox.sent_at IS NULL AND push_outbox.expires_at <= excluded.queued_at RETURNING id`)
      .bind(nowIso, new Date(expires).toISOString(), body, key).first();
    if (!row && key) row = await env.FCS_DB.prepare('SELECT id FROM push_outbox WHERE dedupe_key = ?').bind(key).first();
    console.warn(`Push not taken (${why}), left for the host: ${title}`);
    return { how: 'queued', id: row?.id ?? null };
  } catch (error) {
    console.error(`Push not taken (${why}) and not queued (${error.message}): ${title}`);
    return null;
  }
}

// Marks each delivered entry, so that only those count as fired.
export async function notifyBestHours(env, due, nowIso) {
  if (!env || !env.NTFY_TOPIC || !due || !due.length) return 0;
  let sent = 0;
  for (const d of due) {
    const w = d.window;
    const dir = d.kind === 'buy' ? 'risen' : 'fallen';
    // A clock time, not "in 10 min": a push the host sends a minute later stays true, and it expires when the hour starts.
    const opens = new Date(Date.parse(nowIso || new Date().toISOString()) + d.minutesUntil * 60_000);
    opens.setUTCSeconds(0, 0);
    const at = `${opens.toISOString().slice(11, 16)} UTC`;
    const body = [
      `${d.symbol} (${d.assetClass === 'crypto' ? 'crypto' : 'equity'}) enters its strongest ${d.kind === 'buy' ? 'up' : 'down'} hour at ${at} (${w.label}).`,
      `Historically ${dir} ${w.meanPct >= 0 ? '+' : ''}${w.meanPct.toFixed(3)}%/hr across ${w.n} occurrences (t=${w.t.toFixed(2)}, win rate ${w.winRate.toFixed(1)}%),`,
      `holding the same sign in both halves of its history.`,
      w.beatsCosts
        ? 'This edge is larger than a typical round trip.'
        : 'NOTE: this edge is SMALLER than a typical retail round trip (~0.12%), so it does not pay for its own fees — use it to time an entry you already wanted, not as a trade on its own.'
    ].join(' ');
    d.delivered = Boolean(await sendPush(env, {
      title: `${d.symbol} ${d.kind === 'buy' ? 'up' : 'down'} hour starts ${at}`,
      message: body,
      priority: 'low',
      tags: d.kind === 'buy' ? ['clock3', 'chart_with_upwards_trend'] : ['clock3', 'chart_with_downwards_trend']
    }, nowIso, { key: `best-hour|${d.stateKey}`, expiresAt: opens.toISOString() }));
    if (d.delivered) sent++;
  }
  return sent;
}

export async function dispatchBestHourAlerts(env, cached, nowIso) {
  if (!env || !env.NTFY_TOPIC || !env.FCS_CACHE) return 0;
  const withHours = attachBestHours(cached, nowIso);
  if (!withHours || !withHours.bestHours) return 0;
  let state = {};
  try {
    const raw = await env.FCS_CACHE.get(BEST_HOUR_ALERT_STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && parsed.fired) state = parsed.fired;
  } catch { /* a lost state key costs at most one duplicate alert */ }
  const due = dueBestHourAlerts(withHours.bestHours, nowIso, state);
  if (!due.length) return 0;
  const sent = await notifyBestHours(env, due, nowIso);
  if (!sent) return 0;
  for (const d of due) if (d.delivered) state[d.stateKey] = nowSeconds();
  try {
    await env.FCS_CACHE.put(BEST_HOUR_ALERT_STATE_KEY, JSON.stringify({ fired: state }), { expirationTtl: BEST_HOUR_ALERT_TTL_SECONDS });
  } catch (error) {
    console.error('Unable to persist best-hour alert state:', error.message);
  }
  return sent;
}

// ----------------------------- DAY ZONE ALERTS ------------------------------
// Today's forecast top and bottom for each always-tracked coin, computed by the
// hourly build (scripts/day-zones.mjs, day-zones-v3: the 60-day median move
// from the 00:00 UTC open, adjusted by a median regression on last week's
// moves, the 60-day mean/median gap, the last 24 hours' volatility and volume,
// yesterday's move and the weekday) and checked here on every 5-minute tick
// against the live price. Asked for 2026-10-02 as "notify me when
// a forecasted top/near top or bottom/near bottom is detected".
//
// Measured before it shipped (docs/DAY_ZONES_AND_BOXES.md): reaching the
// forecast level is NOT a top or bottom. The TOP pushes from 18:00 UTC, where
// the odds of being near the day's high are best (6 hours or less left).
//
// The buy watch uses current quotes on the venue that supplied the forecast.
// A quarter of the forecast move defines proximity both to the forecast and
// to the lowest price actually traded since midnight UTC.
export const DAY_ZONE_ALERT_FROM_UTC_HOUR = 18;
export const DAY_ZONE_NEAR_LOW_FRACTION = 0.75;
const BUSY_DAY_VOLUME = 1.5;
const BUSY_HOUR_VOLUME = 2;
const ZONE_BAR_MS = 5 * 60_000;
const ZONE_DAY_MS = 24 * 3600_000;

function zoneDownLog(z) {
  return z.downLog > 0 ? z.downLog : Math.log(z.open / z.bottom);
}

function inForecastLowBand(z, price) {
  return Number.isFinite(price) && price > 0 && z.bottom > 0 && z.open > z.bottom
    && z.medianDownPct > 0 && z.medianDownPct < 100
    && price <= z.open * (1 - z.medianDownPct / 100)
    && price <= z.open * Math.exp(-DAY_ZONE_NEAR_LOW_FRACTION * zoneDownLog(z));
}

// The last completed hour and the current hour are both observable. An
// unfinished hour qualifies only if it already exceeds the full-hour norm.
export function dayZoneActivity(z, hourVolumes, h) {
  const ratio = (value, norm) => norm > 0 && Number.isFinite(norm) ? value / norm : 0;
  if (!z.volumeNorms) { // payload issued before the build published hourly norms
    const fresh = r => r && h > r.throughHourUtc && h - r.throughHourUtc <= 2 && Number.isFinite(r.ratio) ? r.ratio : 0;
    return { dayRatio: fresh(z.volumeSoFar), hourRatio: fresh(z.lastHour) };
  }
  let dayRatio = 0, hourRatio = 0, total = 0;
  for (let i = 0; i <= h; i++) {
    total += hourVolumes[i];
    if (i < h - 1) continue;
    const norm = z.volumeNorms[i];
    if (!norm) continue;
    dayRatio = Math.max(dayRatio, ratio(total, norm.day));
    hourRatio = Math.max(hourRatio, ratio(hourVolumes[i], norm.hour));
  }
  return { dayRatio, hourRatio };
}

// Each row is [open time, low, latest trade, quote volume, trade count]. A
// missing interval makes the session low and accumulated volume ambiguous.
export function dayZoneQuoteFromBars(z, bars, nowMs) {
  const start = Math.floor(nowMs / ZONE_DAY_MS) * ZONE_DAY_MS;
  const volumes = Array(24).fill(0);
  let next = start, dayLow = Infinity, price = null, lastTradeBar = null;
  for (const [t, low, close, volume, trades] of bars) {
    if (t !== next || t > nowMs || !Number.isFinite(volume) || volume < 0 || !Number.isInteger(trades) || trades < 0) return null;
    next += ZONE_BAR_MS;
    volumes[Math.floor((t - start) / 3600_000)] += volume;
    if (!trades) continue;
    if (!(low > 0 && Number.isFinite(close) && close >= low)) return null;
    dayLow = Math.min(dayLow, low);
    price = close;
    lastTradeBar = t;
  }
  // Accept the just-closed bar at the cron boundary, allowing a minute of jitter.
  if (price == null || nowMs - lastTradeBar > ZONE_BAR_MS + 60_000) return null;
  return { price, dayLow, source: z.source, ...dayZoneActivity(z, volumes, Math.floor((nowMs - start) / 3600_000)) };
}

// relay: { quotes, bars } from the trading host. Without it the venue is asked directly.
export async function fetchDayZoneLowQuotes(zones, nowIso, getJson = fetchJson, relay = null) {
  if (!zones?.bySymbol || zones.date !== nowIso.slice(0, 10)) return {};
  const symbols = Object.keys(zones.bySymbol).filter(s => DAY_ZONE_SYMBOLS.has(s));
  const candidates = symbols.filter(s => zones.bySymbol[s].source === 'hyperliquid-perp');
  const spot = symbols.filter(s => zones.bySymbol[s].source === 'binance-spot');
  // One cheap spot request on quiet ticks. Only symbols in the price band
  // need candles to verify the current quote, session low and activity.
  if (spot.length) {
    const pairs = encodeURIComponent(JSON.stringify(spot.map(s => s + 'USDT')));
    try {
      // Relayed: the quote and the last 5-minute close. Either in the band is reason
      // to look, because either can be the newer one; the candles then decide.
      const tickers = relay ? spot.flatMap(s => [relay.quotes?.[s]?.[0], relay.bars?.[s]?.at(-1)?.[2]].filter(price => price > 0).map(price => ({ symbol: s + 'USDT', price })))
        : await getJson(`${BINANCE_GLOBAL_BASE}/ticker/price?symbols=${pairs}`);
      for (const ticker of tickers) {
        const symbol = ticker.symbol?.slice(0, -4);
        if (spot.includes(symbol) && !candidates.includes(symbol) && inForecastLowBand(zones.bySymbol[symbol], Number(ticker.price))) candidates.push(symbol);
      }
    } catch (error) { console.error('Day-zone spot quote failed:', error.message); }
  }
  const nowMs = Date.parse(nowIso), start = Math.floor(nowMs / ZONE_DAY_MS) * ZONE_DAY_MS;
  const quotes = {};
  await pool(candidates, 3, async symbol => {
    const z = zones.bySymbol[symbol];
    try {
      let bars;
      if (z.source === 'binance-spot' && relay) {
        bars = relay.bars?.[symbol];
        if (!Array.isArray(bars)) throw new Error('not in the relayed bars');
      } else if (z.source === 'binance-spot') {
        const rows = await getJson(`${BINANCE_GLOBAL_BASE}/klines?symbol=${symbol}USDT&interval=5m&startTime=${start}&endTime=${nowMs}&limit=288`);
        bars = rows.map(r => [r[0], Number(r[3]), Number(r[4]), Number(r[7]), r[8]]);
      } else {
        const rows = await getJson('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'candleSnapshot', req: { coin: symbol, interval: '5m', startTime: start, endTime: nowMs } }) });
        bars = rows.filter(r => r.s === symbol && r.i === '5m').map(r => [r.t, Number(r.l), Number(r.c), Number(r.v) * Number(r.c), r.n]);
      }
      const quote = dayZoneQuoteFromBars(z, bars, nowMs);
      // A candle remains necessary. An in-time ticker outside the band
      // vetoes an old low unless the candle is provably newer.
      const t = z.source === 'binance-spot' && relay?.quotes?.[symbol];
      if (quote && t?.[0] > 0 && Number.isSafeInteger(t[2])
          && t[2] >= nowMs - RELAY_MAX_AGE_MS && t[2] <= nowMs + LIVE_QUOTE_MAX_AHEAD_MS
          && t[2] >= bars.at(-1)[0] && !inForecastLowBand(z, t[0])) return;
      if (quote) quotes[symbol] = quote;
    } catch (error) { console.error('Day-zone candles failed:', symbol, error.message); }
  });
  return quotes;
}
export async function relayedDayZoneQuotes(env, zones, nowIso, retryUntil = 0) {
  if (!zones?.bySymbol || zones.date !== nowIso.slice(0, 10)) return {};
  const nowMs = Date.parse(nowIso), started = Date.now();
  const rows = await Promise.all(['spot-quotes', 'spot-bars'].map((name) => relayedRow(env, name, nowMs, RELAY_MAX_AGE_MS, retryUntil)));
  // Both judged when both are here: one can expire while the other is awaited.
  const usedMs = nowMs + (Date.now() - started);
  const [q, b] = rows.map((r) => (r && usedMs - r.at <= RELAY_MAX_AGE_MS ? r.body : null));
  return fetchDayZoneLowQuotes(zones, new Date(usedMs).toISOString(), fetchJson, b ? { quotes: q?.quotes || {}, bars: b.bars } : null);
}
const DAY_ZONE_ALERT_STATE_KEY = 'signals:day-zone-alert-state';
const DAY_ZONE_ALERT_TTL_SECONDS = 30 * 3600;
// The rule exactly as it runs here (hourly closes standing in for 5-minute
// ticks, the eight coins, 2023-01..2026-10; 2018-22 gave the same picture),
// with the v3 band (2026-10-06; docs/research-2026-10-06-mean-median-sim
// evidence.py, which reproduces v2's odds within a point), split by today's
// volume so far against the same hours' norm (asked 2026-10-02 to account for
// unusual activity). The better range forecast did not make the level a top:
// near the high 30% vs 29% before, the same continuation after.
// near = the day's extreme ended within a quarter of a typical move of the
// alert price; further = how far the extreme went beyond the alert price, in
// the band's own units (median, and 1 in 4 beyond p75); backInside = the coin
// closed the UTC day back inside the level; driftBp = mean move from the alert
// to the close, beyond the level for a top (it kept rising) and back off it for
// a bottom (a bounce). These archived figures are used for top alerts only.
export const DAY_ZONE_EVIDENCE = Object.freeze({
  top: Object.freeze({
    all: Object.freeze({ near: 0.30, backInside: 0.23, furtherMedian: 0.48, furtherP75: 0.95, driftBp: 23 }),
    light: Object.freeze({ near: 0.35, backInside: 0.29, furtherMedian: 0.39, furtherP75: 0.81, driftBp: 4 }),
    normal: Object.freeze({ near: 0.29, backInside: 0.19, furtherMedian: 0.50, furtherP75: 0.98, driftBp: 22 }),
    heavy: Object.freeze({ near: 0.23, backInside: 0.16, furtherMedian: 0.67, furtherP75: 1.34, driftBp: 74 })
  })
});

// Today's volume so far against the same hours' norm (from the hourly build);
// older than two hours it is not used and the alert quotes the overall odds.
export function dayZoneVolumeGroup(zone, nowIso) {
  const v = zone && zone.volumeSoFar;
  if (!v || !Number.isFinite(v.ratio) || !(v.ratio >= 0)) return { group: 'all', ratio: null };
  if (new Date(nowIso).getUTCHours() - v.throughHourUtc > 2) return { group: 'all', ratio: null };
  return { group: v.ratio < 1 ? 'light' : v.ratio < 2 ? 'normal' : 'heavy', ratio: v.ratio };
}

export function dueDayZoneAlerts(dayZones, prices, nowIso, fired = {}, lowQuotes = {}) {
  if (!dayZones?.bySymbol || typeof nowIso !== 'string' || dayZones.date !== nowIso.slice(0, 10)) return [];
  const now = new Date(nowIso), hour = now.getUTCHours();
  const minutesLeft = 1440 - hour * 60 - now.getUTCMinutes();
  const due = [];
  for (const [symbol, z] of Object.entries(dayZones.bySymbol)) {
    if (!(z?.open > 0)) continue;
    const key = side => `${dayZones.date}|${symbol}|${side}`;
    const topPrice = prices?.[symbol]?.copied_from === undefined ? Number(prices?.[symbol]?.price) : NaN;
    if (hour >= DAY_ZONE_ALERT_FROM_UTC_HOUR && z.top > 0 && Number.isFinite(topPrice) && topPrice >= z.top && !fired[key('top')]) {
      const volume = dayZoneVolumeGroup(z, nowIso);
      due.push({ symbol, minutesLeft, side: 'top', stage: 'at', stateKey: key('top'), claims: [key('top')],
        price: topPrice, level: z.top, movePct: (topPrice / z.open - 1) * 100, unitLog: z.upLog ?? Math.log(z.top / z.open),
        volumeGroup: volume.group, volumeRatio: volume.ratio, vsMedianPct: ((z.vsMedian?.up ?? 1) - 1) * 100 });
    }
    const q = lowQuotes[symbol];
    if (!q || !inForecastLowBand(z, q.price) || !(q.dayLow > 0 && q.dayLow <= q.price)
        || !(q.dayRatio >= BUSY_DAY_VOLUME || q.hourRatio >= BUSY_HOUR_VOLUME)) continue;
    const unitLog = zoneDownLog(z);
    if (Math.log(q.price / q.dayLow) > (1 - DAY_ZONE_NEAR_LOW_FRACTION) * unitLog) continue;
    const near = key('near-low'), at = key('bottom'), lower = key('lower-low');
    let stage, stateKey, claims;
    if (fired[at]) {
      // Old deployments stored only a timestamp. A follow-up requires the
      // actual price in the earlier accepted push.
      if (fired[lower] || !(fired[at].price > 0) || q.price > fired[at].price * Math.exp(-unitLog)) continue;
      stage = 'lower'; stateKey = lower; claims = [lower];
    } else if (q.price <= z.bottom) {
      stage = 'at'; stateKey = at; claims = [at, near];
    } else {
      if (fired[near]) continue;
      stage = 'near'; stateKey = near; claims = [near];
    }
    due.push({ ...q, symbol, minutesLeft, checkedAt: nowIso, side: 'bottom', stage, stateKey, claims, level: z.bottom,
      previousPrice: stage === 'lower' ? fired[at].price : null, movePct: (q.price / z.open - 1) * 100 });
  }
  return due;
}

function zonePrice(v) {
  if (!Number.isFinite(v)) return 'n/a';
  if (v >= 1000) return `$${v.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  if (v >= 1) return `$${v.toFixed(v >= 100 ? 2 : 3)}`;
  return `$${v.toPrecision(4)}`;
}

// 2025 five-minute spot replay, seven coins. Prices within 1% of the final
// UTC low / alerts of this kind (before 18:00, then from 18:00 UTC).
// docs/research-2026-12-07-near-low/scripts/replay-five-minute.mjs
const DAY_ZONE_CLOSE_TO_LOW = {
  near: [[45, 248], [14, 41]],
  at: [[105, 513], [81, 155]],
  lower: [[30, 135], [34, 73]]
};
const DAY_ZONE_REPLAY_COINS = new Set(['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HBAR', 'ARB']);
// Coins added later, replayed alone on the same 2025 Binance spot candles and
// quoted on their own line (results/five-minute-2025-near.json).
const DAY_ZONE_CLOSE_TO_LOW_BY_COIN = {
  NEAR: { near: [[4, 29], [4, 6]], at: [[14, 81], [14, 23]], lower: [[3, 18], [4, 10]] }
};
const DAY_ZONE_PUSH_ORDER = { lower: 0, at: 1, near: 2, top: 3 };
// Same replay, same windows: the median of (alert price / final UTC low - 1), %.
// It sets the "second buy" line: half the time the day's low ended above it.
const DAY_ZONE_MEDIAN_GAP = { near: [3.1, 1.15], at: [2.61, 0.95], lower: [2.07, 1.37] };
const DAY_ZONE_MEDIAN_GAP_BY_COIN = { NEAR: { near: [3.58, 0.58], at: [2.95, 0.77], lower: [3.4, 3.06] } };

// How much lower from a busy fall (lab E066). The usual 1-in-20 price was reached 8.7% of the time after falls like these, so they have
// their own two numbers, measured on 2020-23 with a scale two hours old, as here: on 2024-26 (4,210 falls, 14 coins) the prices were
// reached 21.1% and 5.4% of the time within 24 hours. That test is the first fall of a day: after a second, lower alert they were reached
// 29% and 8% of the time (Codex's replay, 189 cases), so a "lower" push does not carry them. In units of payload.expectedMove's one-day scale; unused once that is over 3 hours old.
export const FALL_MOVE = Object.freeze({ p20: 1.49, p05: 3.11, maxAgeMs: 3 * 3600_000 });
export function dayLowOutlook(payload, symbols, nowIso) {
  const out = {}, now = Date.parse(nowIso), su = payload?.setups, closed = new Date(now - ZONE_DAY_MS).toISOString().slice(0, 10);
  for (const symbol of symbols) {
    const c = payload?.expectedMove?.bySymbol?.[symbol], age = now - Date.parse(c?.asOf), o = {};
    if (c?.scale24 > 0 && age >= 0 && age < FALL_MOVE.maxAgeMs) { o.p20 = FALL_MOVE.p20 * c.scale24; o.p05 = FALL_MOVE.p05 * c.scale24; }
    const r = su?.asOf === closed && Array.isArray(su.rows) ? su.rows.find(x => x?.coin === symbol && ['shape', 'early', 'low confirmed'].includes(x.stage) && x.ends > 0) : null;
    if (r) o.setup = { stage: r.stage, ends: r.ends };
    if (Object.keys(o).length) out[symbol] = o;
  }
  return out;
}

// The low-side wording (Kwame 2026-12-19: "basically alert to buy near lows.
// say low for the day or something like that"). Every low push is near the
// lowest price traded so far today, so the title says that; whether it stays
// the day's low is what the replay odds and the live record answer.
// `outlook` (dayLowOutlook) adds how much lower it could trade from here, on the site's expected move.
export function dayZoneNotification(due, record = null, outlook = {}) {
  if (!due?.length) return null;
  const kind = d => d.side === 'top' ? 'top' : d.stage;
  due = due.slice().sort((a, b) => DAY_ZONE_PUSH_ORDER[kind(a)] - DAY_ZONE_PUSH_ORDER[kind(b)] || a.symbol.localeCompare(b.symbol));
  const labels = { near: 'Near forecast low', at: 'At/below forecast low', lower: 'Lower entry watch', top: 'Forecast top' };
  const late = due[0].minutesLeft <= 360, w = late ? 1 : 0;
  const lowRows = due.filter(d => d.side === 'bottom'), tops = due.filter(d => d.side === 'top');
  const firstLows = lowRows.filter(d => d.stage !== 'lower'), lowerLows = lowRows.filter(d => d.stage === 'lower');
  const syms = rows => rows.map(d => d.symbol).join(', ');
  let title;
  if (!lowRows.length) {
    title = tops.length === 1 ? `${tops[0].symbol} at today's forecast top` : `Forecast top: ${syms(tops)}`;
  } else {
    const parts = [];
    if (lowRows.length === 1) {
      const d = lowRows[0];
      parts.push(`${d.symbol} ${zonePrice(d.price)} ${d.stage === 'lower' ? 'lower than the last alert, near the low for the day' : 'near the low for the day'}`);
    } else {
      if (firstLows.length) parts.push(`${syms(firstLows)} near the low for the day`);
      if (lowerLows.length) parts.push(`${syms(lowerLows)} lower than the last alert, near the low for the day`);
    }
    title = `Buy watch: ${parts.join(' | ')}${tops.length ? ` | Forecast top: ${syms(tops)}` : ''}`;
  }
  const pct = x => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;
  const br = due.length <= 2 ? '\n' : ' ';                    // one fact per line while there is room on the phone
  // Both the pooled replay and NEAR's separate replay used Binance spot.
  const gapTable = d => d.source !== 'binance-spot' ? null
    : DAY_ZONE_MEDIAN_GAP_BY_COIN[d.symbol] || (DAY_ZONE_REPLAY_COINS.has(d.symbol) ? DAY_ZONE_MEDIAN_GAP : null);
  const lines = due.map(d => {
    if (d.side === 'top') {
      const ev = DAY_ZONE_EVIDENCE.top[d.volumeGroup] || DAY_ZONE_EVIDENCE.top.all;
      const further = k => pct(Math.expm1(d.unitLog * k) * 100);
      const widened = Math.abs(d.vsMedianPct) >= 5 ? `; level ${Math.round(Math.abs(d.vsMedianPct))}% ${d.vsMedianPct > 0 ? 'wider' : 'narrower'} than its 60-day median move` : '';
      const volume = d.volumeRatio != null ? ` Volume so far ${d.volumeRatio.toFixed(1)}x normal for the time of day (${d.volumeGroup}).` : '';
      return `${d.symbol} ${zonePrice(d.price)} at or above today's forecast top ${zonePrice(d.level)} (${pct(d.movePct)} from the 00:00 UTC open${widened}).${volume} Past cases like this went a median ${further(ev.furtherMedian)} further, 1 in 4 beyond ${further(ev.furtherP75)}, and closed the day back below the level ${Math.round(ev.backInside * 100)}% of the time.`;
    }
    const earlier = d.previousPrice ? `${br}Previous alert ${zonePrice(d.previousPrice)}.` : '';
    const busy = d.dayRatio >= BUSY_DAY_VOLUME ? `${d.dayRatio.toFixed(1)}x normal volume` : `${d.hourRatio.toFixed(1)}x normal volume this hour`;
    const venue = d.source === 'hyperliquid-perp' ? ' (Hyperliquid)' : '';
    const table = gapTable(d);
    const g = table && table[d.stage] ? table[d.stage][w] : null;
    const typical = g ? `${br}Typical final low today ${zonePrice(d.price / (1 + g / 100))} (2025 tests).` : '';
    const o = outlook[d.symbol];
    const next = d.stage !== 'lower' && o && o.p20 > 0 && o.p05 > 0 ? `${br}Next 24 hours: below ${zonePrice(d.price * Math.exp(-o.p20))} about 1 time in 5, below ${zonePrice(d.price * Math.exp(-o.p05))} about 1 in 20.` : '';
    const setup = o?.setup ? `${br}Setup: ${o.setup.stage}, ends on a daily close below ${zonePrice(o.setup.ends)}.` : '';
    return `${d.symbol} ${zonePrice(d.price)}${venue}, ${pct(d.movePct)} today on ${busy}.${br}Low so far ${zonePrice(d.dayLow)}, forecast low ${zonePrice(d.level)}.${earlier}${typical}${next}${setup}`;
  });
  const lows = lowRows.length > 0;
  if (lows) {
    const spotLows = lowRows.filter(d => d.source === 'binance-spot');
    const history = (table, rows) => ['near', 'at', 'lower'].filter(k => rows.some(d => kind(d) === k)).map(k => {
      const [hits, n] = table[k][w];
      return `${labels[k]} ${Math.round(100 * hits / n)}% (${hits}/${n})`;
    });
    const pooled = history(DAY_ZONE_CLOSE_TO_LOW, spotLows.filter(d => DAY_ZONE_REPLAY_COINS.has(d.symbol)));
    const tested = [pooled.length && pooled.join(', ')];
    for (const [coin, table] of Object.entries(DAY_ZONE_CLOSE_TO_LOW_BY_COIN)) {
      const own = history(table, spotLows.filter(d => d.symbol === coin));
      if (own.length) tested.push(`${coin} alone ${own.join(', ')}`);
    }
    if (tested.some(Boolean)) lines.push(`Within 1% of the day's final low in 2025 tests (${late ? 'from' : 'before'} 18:00 UTC): ${tested.filter(Boolean).join('; ')}.`);
    if (record) lines.push(dayLowRecordLine(record));
    lines.push(`Checked ${lowRows[0].checkedAt.slice(11, 16)} UTC. It can still go lower. Not a bottom call, not financial advice.`);
  }
  if (tops.length) {
    const t = DAY_ZONE_EVIDENCE.top;
    const odds = ['light', 'normal', 'heavy'].map(g => `${Math.round(t[g].near * 100)}% on ${g}`).join(', ');
    lines.push(`Not a top signal. Late in the UTC day, reaching the forecast top was near the day's high ${odds} volume (8 coins, 2023-26); `
      + `on normal and heavy volume price kept rising into the close on average (+${(t.normal.driftBp / 100).toFixed(2)}%, +${(t.heavy.driftBp / 100).toFixed(2)}%). `
      + 'Open interest and taker buying made no reliable difference.');
  }
  const left = due[0].minutesLeft;
  lines.push(`${Math.floor(left / 60)}h ${String(left % 60).padStart(2, '0')}m left in the UTC day.`);
  if (!lows) lines.push("Levels: each coin's 60-day median move from the 00:00 UTC open, adjusted for last week's moves, how far its average move sits above the median, the last 24 hours' volatility and volume, yesterday's move and the weekday. Not financial advice.");
  return { title: title.slice(0, 200), message: lines.join('\n'), priority: 'default', tags: lows ? ['dart', 'shopping_cart'] : ['dart'] };
}

// ---- The buy pushes' own forward record (lab L46 (a), 2026-12-19) ----------
// Each accepted low push is stored in D1 (day_low_alerts). After its UTC day
// ends, the next low push first fills in that day's final low and close from
// the same venue's daily candle, then quotes the running record. Nothing here
// can block or delay a push: every step fails open to "no record line".
export const DAY_LOW_RECORD_SINCE = '2026-12-19';
const DAY_LOW_SCORE_BATCH = 20;

export function dayLowRecordLine(record) {
  if (!record?.n) return `Live record since ${DAY_LOW_RECORD_SINCE}: no day scored yet.`;
  const part = (r, label) => r.n ? `${label} ${r.hits} of ${r.n}` : null;
  const split = [part(record.early, 'before 18:00 UTC'), part(record.late, 'from 18:00')].filter(Boolean).join(', ');
  return `Live since ${DAY_LOW_RECORD_SINCE}: ${record.hits} of ${record.n} within 1% of the day's final low (${split}). The low typically ended ${record.medianLowerPct.toFixed(1)}% below the alert.`;
}

export function summarizeDayLowRecord(rows) {
  const scored = (rows || []).filter(r => r.price > 0 && r.final_low > 0);
  const tally = list => ({ n: list.length, hits: list.filter(r => r.price / r.final_low - 1 <= 0.01).length });
  const lower = scored.map(r => 100 * (1 - r.final_low / r.price)).sort((a, b) => a - b);
  const m = lower.length ? (lower[Math.floor((lower.length - 1) / 2)] + lower[Math.floor(lower.length / 2)]) / 2 : null;
  const lateRow = r => Number(String(r.sent_at).slice(11, 13)) >= DAY_ZONE_ALERT_FROM_UTC_HOUR;
  return { ...tally(scored), medianLowerPct: m, early: tally(scored.filter(r => !lateRow(r))), late: tally(scored.filter(lateRow)) };
}

// The completed UTC day's [low, close] on the venue that supplied the alert.
export async function dayLowFinalBar(row, getJson = fetchJson, days = null) {
  const start = Date.parse(`${row.alert_date}T00:00:00Z`);
  if (!Number.isFinite(start)) return null;
  if (row.source === 'hyperliquid-perp') {
    const rows = await getJson('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: row.symbol, interval: '1d', startTime: start, endTime: start + ZONE_DAY_MS - 1 } }) });
    const bar = (rows || []).find(r => r.t === start && r.s === row.symbol);
    return bar && Number(bar.l) > 0 ? { low: Number(bar.l), close: Number(bar.c) } : null;
  }
  const stored = days?.[row.symbol]?.find(d => d[0] === start);
  if (stored) return stored[1] > 0 ? { low: stored[1], close: stored[2] } : null;
  const rows = await getJson(`${BINANCE_GLOBAL_BASE}/klines?symbol=${row.symbol}USDT&interval=1d&startTime=${start}&endTime=${start + ZONE_DAY_MS - 1}&limit=1`);
  const bar = (rows || []).find(r => r[0] === start);
  return bar && Number(bar[3]) > 0 ? { low: Number(bar[3]), close: Number(bar[4]) } : null;
}

export async function scoreDayLowAlerts(db, nowIso, getJson = fetchJson, days = null) {
  const today = nowIso.slice(0, 10);
  const { results = [] } = await db.prepare('SELECT alert_date, symbol, stage, source FROM day_low_alerts WHERE final_low IS NULL AND alert_date < ? ORDER BY alert_date LIMIT ?')
    .bind(today, DAY_LOW_SCORE_BATCH).all();
  const bars = new Map(), updates = [];
  for (const row of results) {
    const key = `${row.alert_date}|${row.symbol}|${row.source}`;
    if (!bars.has(key)) {
      try { bars.set(key, await dayLowFinalBar(row, getJson, days)); } catch (error) { console.error('Day-low scoring failed:', row.symbol, error.message); bars.set(key, null); }
    }
    const bar = bars.get(key);
    if (bar) updates.push(db.prepare('UPDATE day_low_alerts SET final_low = ?, day_close = ?, scored_at = ? WHERE alert_date = ? AND symbol = ? AND stage = ?')
      .bind(bar.low, Number.isFinite(bar.close) ? bar.close : null, nowIso, row.alert_date, row.symbol, row.stage));
  }
  if (updates.length) await db.batch(updates);
  return updates.length;
}

export async function loadDayLowRecord(db) {
  // Only alerts that reached the phone service count, timed from delivery rather than from the queue (Codex review, 2026-12-21).
  // The host notes delivered_at as it sends; the outbox's own sent_at covers a row logged a moment after the host sent it.
  const { results = [] } = await db.prepare(`SELECT COALESCE(a.delivered_at, p.sent_at) AS sent_at, a.price, a.final_low FROM day_low_alerts a
    LEFT JOIN push_outbox p ON p.id = a.outbox_id WHERE a.final_low IS NOT NULL AND a.alert_date >= ? AND COALESCE(a.delivered_at, p.sent_at) IS NOT NULL
    ORDER BY a.alert_date DESC LIMIT 1000`).bind(DAY_LOW_RECORD_SINCE).all();
  return summarizeDayLowRecord(results);
}

// push: what sendPush returned. Sent now, or queued for the host (outbox_id), in
// which case delivered_at waits for the host; the record leaves it out until then.
export async function logDayLowAlerts(db, due, nowIso, push = null) {
  const rows = due.filter(d => d.side === 'bottom');
  if (!rows.length) return 0;
  const outboxId = push?.how === 'queued' ? push.id ?? null : null, direct = push?.how === 'sent' ? nowIso : null;
  // An alert that expired unsent was never heard, so when its signal fires again
  // the row takes the new price and time. One that was delivered is never touched.
  await db.batch(rows.map(d => db.prepare(`INSERT INTO day_low_alerts (alert_date, symbol, stage, sent_at, price, day_low_so_far, forecast_low, day_open, source, day_ratio, hour_ratio, minutes_left, outbox_id, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT sent_at FROM push_outbox WHERE id = ?)))
    ON CONFLICT(alert_date, symbol, stage) DO UPDATE SET sent_at = excluded.sent_at, price = excluded.price, day_low_so_far = excluded.day_low_so_far,
      forecast_low = excluded.forecast_low, day_open = excluded.day_open, source = excluded.source, day_ratio = excluded.day_ratio, hour_ratio = excluded.hour_ratio,
      minutes_left = excluded.minutes_left, outbox_id = excluded.outbox_id, delivered_at = excluded.delivered_at
    WHERE day_low_alerts.delivered_at IS NULL
      AND EXISTS (SELECT 1 FROM push_outbox p WHERE p.id = day_low_alerts.outbox_id AND p.sent_at IS NULL)`)
    .bind(nowIso.slice(0, 10), d.symbol, d.stage, nowIso, d.price, d.dayLow ?? null, d.level ?? null, d.price / (1 + d.movePct / 100), d.source ?? null,
      Number.isFinite(d.dayRatio) ? d.dayRatio : null, Number.isFinite(d.hourRatio) ? d.hourRatio : null, d.minutesLeft, outboxId, direct, outboxId)));
  return rows.length;
}

// Today's Buy watch claims as D1 remembers them: the alert log (with prices) and the
// groups waiting in the outbox. The KV note can be lost after a push went out, and the
// same signal must not then go out again in a group with other coins (Codex review, 2026-12-21).
// A copy that expired unsent claims nothing: the phone never had it, so the signal may fire again.
const DAY_ZONE_LOGGED_CLAIMS = { at: ['bottom', 'near-low'], near: ['near-low'], lower: ['lower-low'] };
export async function storedDayZoneClaims(db, date, nowIso = new Date().toISOString()) {
  const out = {}, prefix = `day-zone|${date}|`;
  try {
    const { results: logged = [] } = await db.prepare(`SELECT a.symbol, a.stage, a.price, a.sent_at FROM day_low_alerts a LEFT JOIN push_outbox p ON p.id = a.outbox_id
      WHERE a.alert_date = ? AND (p.id IS NULL OR a.delivered_at IS NOT NULL OR p.sent_at IS NOT NULL OR p.expires_at > ?)`).bind(date, nowIso).all();
    for (const r of logged) for (const side of DAY_ZONE_LOGGED_CLAIMS[r.stage] || []) out[`${date}|${r.symbol}|${side}`] ||= { price: r.price, at: r.sent_at };
    const { results: queued = [] } = await db.prepare(`SELECT dedupe_key, queued_at FROM push_outbox
      WHERE dedupe_key >= ? AND dedupe_key < ? AND (sent_at IS NOT NULL OR expires_at > ?)`).bind(prefix, `day-zone|${date}}`, nowIso).all();
    for (const r of queued) for (const k of r.dedupe_key.slice(prefix.length).split(',')) if (k) out[k] ||= { at: r.queued_at };
  } catch (error) { console.error('Stored Buy watch claims unavailable:', error.message); }
  return out;
}

export async function dispatchDayZoneAlerts(env, cached, live, nowIso, loadQuotes = (zones, iso) => relayedDayZoneQuotes(env, zones, iso), { tops = true } = {}) {
  if (!env?.NTFY_TOPIC || !env.FCS_CACHE) return 0;
  const zones = cached?.dayZones;
  const lowQuotes = await loadQuotes(zones, nowIso);
  const evaluate = fired => dueDayZoneAlerts(zones, live?.crypto, nowIso, fired, lowQuotes).filter(d => tops || d.side === 'bottom');
  if (!evaluate({}).length) return 0;
  let fired;
  try {
    const raw = await env.FCS_CACHE.get(DAY_ZONE_ALERT_STATE_KEY);
    const state = raw ? JSON.parse(raw).fired : {};
    // A queued copy claims its signal only until it expires; if the host did send it, D1 says so below.
    fired = Object.fromEntries(Object.entries(state).filter(([k, v]) => k.startsWith(zones.date + '|') && !(v?.until <= nowIso)));
  } catch (error) {
    console.error('Unable to read day-zone alert state:', error.message);
    return 0;
  }
  let due = evaluate(fired);
  if (!due.length) return 0;
  if (env.FCS_DB) {
    fired = { ...(await storedDayZoneClaims(env.FCS_DB, zones.date, nowIso)), ...fired };
    due = evaluate(fired);
    if (!due.length) return 0;
  }
  let record = null;
  if (env.FCS_DB && due.some(d => d.side === 'bottom')) {
    try {
      const days = (await relayed(env, 'spot-days', Date.parse(nowIso), 2 * ZONE_DAY_MS))?.days;
      await scoreDayLowAlerts(env.FCS_DB, nowIso, fetchJson, days);
      record = await loadDayLowRecord(env.FCS_DB);
    } catch (error) { console.error('Day-low record unavailable:', error.message); }
  }
  let outlook = {};                                             // extra context only: a bad block must never cost the alert
  try { outlook = dayLowOutlook(cached, due.filter(d => d.side === 'bottom').map(d => d.symbol), nowIso); }
  catch (error) { console.error('Buy watch outlook unavailable:', error.message); }
  const n = dayZoneNotification(due, record, outlook);
  const pushed = await sendPush(env, { ...n, click: 'https://frontiercapitalsignals.com/signals/' }, nowIso,
    { key: `day-zone|${zones.date}|${due.flatMap(d => d.claims).sort().join(',')}`,
      expiresAt: new Date(Date.parse(`${zones.date}T00:00:00Z`) + ZONE_DAY_MS).toISOString() });   // "the low for the day" means nothing after midnight
  if (!pushed) return 0;
  // Retry only while the *current* quote still qualifies. If the receiver
  // accepted but the acknowledgement or KV write was lost, a duplicate is possible.
  const until = pushed.how === 'queued' ? new Date(Date.parse(nowIso) + PUSH_QUEUE_TTL_MS).toISOString() : undefined;
  for (const d of due) for (const k of d.claims) fired[k] = { price: d.price, at: nowIso, until };
  try {
    await env.FCS_CACHE.put(DAY_ZONE_ALERT_STATE_KEY, JSON.stringify({ fired }), { expirationTtl: DAY_ZONE_ALERT_TTL_SECONDS });
  } catch (error) { console.error('Unable to persist accepted day-zone push:', error.message); }
  if (env.FCS_DB) {
    try { await logDayLowAlerts(env.FCS_DB, due, nowIso, pushed); } catch (error) { console.error('Unable to log day-low push:', error.message); }
  }
  return due.length;
}

// Flattens every board row in a payload into one symbol -> row map, so the
// day-range read can pick up RSI/volume/funding/range-position confirmations
// without knowing which board an asset happened to land on.
export function indexBoardRows(payload) {
  const out = {};
  for (const [assetClass, section] of [['crypto', payload && payload.crypto], ['stock', payload && payload.stocks]]) {
    if (!section || typeof section !== 'object') continue;
    for (const v of Object.values(section)) {
      if (!Array.isArray(v)) continue;
      // Keyed "assetClass|symbol": a bare ticker collides across classes (DASH
      // is both Dash and DoorDash) and the first-writer-wins map silently
      // handed one asset's indicators to the other.
      for (const r of v) {
        if (!r || !r.symbol) continue;
        const key = `${assetClass}|${r.symbol}`;
        if (!out[key]) out[key] = r;
      }
    }
  }
  return out;
}

function queueStaleCacheRefresh(env, ctx) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  ctx.waitUntil(dispatchRefreshIfStale(env).catch((error) => {
    console.error('Stale signals payload refresh dispatch failed:', error.message);
  }));
}

async function getCachedLivePrices(env) {
  if (!env || !env.FCS_CACHE) return null;
  try {
    const raw = await env.FCS_CACHE.get(LIVE_PRICE_CACHE_KEY);
    return raw ? checkedPriceCache(JSON.parse(raw)) : null;
  } catch { return null; }
}

export function isLivePriceFresh(payload, nowMs = Date.now()) {
  // fetched_at, not generated_at: a failed fetch carries the build's older time,
  // and reading that as "expired" would hit a struggling source on every request.
  const age = nowMs - Date.parse(payload?.fetched_at ?? payload?.generated_at);
  return age >= 0 && age < LIVE_PRICE_CACHE_SECONDS * 1000 &&
    (payload?.generated_at == null || Date.parse(payload.generated_at) <= nowMs);
}

// The KV entry can outlive a quote that was already 14 minutes old on arrival.
// Recheck the provider time at read time for all three API routes. Never let a
// single expired coin discard the other symbols or change a model reference.
export function checkedPriceCache(layer, nowMs = Date.now()) {
  const age = nowMs - Date.parse(layer?.fetched_at ?? layer?.generated_at);
  if (!(age >= 0 && age <= LIVE_PRICE_KV_TTL_SECONDS * 1000 &&
        Date.parse(layer?.generated_at) <= nowMs)) return null;
  const crypto = {}, expired = [];
  for (const [symbol, tick] of Object.entries(layer.crypto || {})) {
    const copied = tick?.copied_from !== undefined;
    const valid = Number.isFinite(tick?.price) && tick.price > 0 &&
      (copied ? Date.parse(tick.copied_from) <= nowMs :
        Number.isSafeInteger(tick.at) && nowMs-tick.at <= LIVE_QUOTE_MAX_AGE_MS &&
        tick.at-nowMs <= LIVE_QUOTE_MAX_AHEAD_MS);
    if (valid) crypto[symbol] = tick;
    else expired.push(symbol);
  }
  if (!expired.length) return layer;
  const copied = Object.keys(crypto).filter(s=>crypto[s].copied_from !== undefined);
  const live = Object.keys(crypto).length - copied.length;
  // With no usable crypto observation left, let the price endpoint refetch.
  if (!live) return null;
  // The host reads feed.gecko to decide which IDs to refresh next. Dropping
  // the list on partial expiry would prevent the missing quotes recovering.
  return { ...layer, crypto, feed: { total: Object.keys(layer.crypto).length, live, copied, expired,
    gecko: Array.isArray(layer.feed?.gecko) ? layer.feed.gecko : [] } };
}

async function putCachedLivePrices(env, body) {
  if (!env || !env.FCS_CACHE) return;
  try {
    await env.FCS_CACHE.put(LIVE_PRICE_CACHE_KEY, JSON.stringify(body), { expirationTtl: LIVE_PRICE_KV_TTL_SECONDS });
  } catch { /* best-effort — a failed cache write just means the next request fetches fresh again */ }
}

const PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Crypto &amp; US Equity Confluence Screens | Frontier Capital Signals</title>
<meta name="description" content="Hourly quant confluence screens across 150+ cryptocurrencies and 290 US equities. Direction is published only when the setup beats its measured no-skill baseline.">
<link rel="canonical" href="https://frontiercapitalsignals.com/signals/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Frontier Capital Signals">
<meta property="og:url" content="https://frontiercapitalsignals.com/signals/">
<meta property="og:title" content="Crypto &amp; US Equity Confluence Screens">
<meta property="og:description" content="Hourly quant confluence screens across 150+ cryptocurrencies and 290 US equities. Direction is published only when the setup beats its measured no-skill baseline.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Crypto &amp; US Equity Confluence Screens">
<meta name="twitter:description" content="Hourly quant confluence screens across 150+ cryptocurrencies and 290 US equities. Direction is published only when the setup beats its measured no-skill baseline.">
<!-- Social/AI preview image: the main site's generated card. This page had no
     og:image at all, so link previews and chat citations rendered untitled. -->
<meta property="og:image" content="https://frontiercapitalsignals.com/opengraph-image">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:image" content="https://frontiercapitalsignals.com/opengraph-image">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebApplication","name":"Crypto & US Equity Confluence Screens","url":"https://frontiercapitalsignals.com/signals/","description":"Hourly quant confluence screens across 150+ cryptocurrencies and 290 US equities. Direction is published only when the setup beats its measured no-skill baseline.","applicationCategory":"FinanceApplication","operatingSystem":"Any","offers":{"@type":"Offer","price":"0","priceCurrency":"USD"},"provider":{"@type":"Organization","name":"Frontier Capital Signals","url":"https://frontiercapitalsignals.com"},"isPartOf":{"@type":"WebSite","name":"Frontier Capital Signals","url":"https://frontiercapitalsignals.com"}}</script>
<!-- Consent Mode v2 defaults, same scheme as the main site (fcs_consent_v1 in
     localStorage, shared across the whole origin since localStorage is
     origin- not path-scoped): respects a prior choice made on the main site,
     or auto-grants for visitors outside the EEA/UK/CH via the same
     /api/region endpoint. Visitors who land directly on /signals inside the
     EEA without ever visiting the main site stay denied — this page has no
     consent banner of its own, so that's the safe default, not a bug. -->
<script>(function(){
window.dataLayer=window.dataLayer||[];
function gtag(){dataLayer.push(arguments);}
window.gtag=window.gtag||gtag;
var stored=null;
try{stored=JSON.parse(localStorage.getItem('fcs_consent_v1'));}catch(e){}
if(stored){
gtag('consent','default',{
ad_storage:stored.advertising?'granted':'denied',
ad_user_data:stored.advertising?'granted':'denied',
ad_personalization:stored.advertising?'granted':'denied',
analytics_storage:stored.analytics?'granted':'denied'
});
}else{
gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied',wait_for_update:500});
fetch('/api/region').then(function(r){return r.json();}).then(function(d){
if(!d.requiresConsent){gtag('consent','update',{ad_storage:'granted',ad_user_data:'granted',ad_personalization:'granted',analytics_storage:'granted'});}
}).catch(function(){});
}
})();</script>
<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','GTM-5Q7JC6JX');</script>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%230A101D'/%3E%3Crect x='6' y='18' width='4' height='8' fill='%23FFB224'/%3E%3Crect x='13' y='12' width='4' height='14' fill='%23FFB224'/%3E%3Crect x='20' y='6' width='4' height='20' fill='%23FFB224'/%3E%3C/svg%3E">
<link rel="alternate" type="application/rss+xml" title="Frontier Capital Signals — Alerts" href="/signals/api/feed">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;700;800;900&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{
    --ink-0:#0A101D; --ink-1:#101828; --ink-2:#182338; --line:#1E2A42;
    --paper:#E9EEF7; --muted:#8A96AC; --dim:#5D6A82;
    --amber:#FFB224; --up:#3DDC97; --down:#FF7A85;
    --mono:'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace;
    --disp:'Archivo',system-ui,-apple-system,sans-serif;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--ink-0);color:var(--paper);font-family:var(--disp);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
  a{color:var(--amber);text-decoration:none}
  a:hover{text-decoration:underline}
  :focus-visible{outline:2px solid var(--amber);outline-offset:2px;border-radius:2px}
  .wrap{max-width:1240px;margin:0 auto;padding:0 clamp(14px,2.4vw,20px)}

  .statusbar{border-bottom:1px solid var(--line);background:rgba(10,16,29,.92);backdrop-filter:blur(6px);position:sticky;top:0;z-index:20}
  .statusbar .wrap{display:flex;align-items:center;gap:18px;height:38px;font-family:var(--mono);font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);white-space:nowrap;overflow-x:auto;scrollbar-width:none}
  .statusbar .wrap::-webkit-scrollbar{display:none}
  .sys{display:flex;align-items:center;gap:7px;color:var(--paper)}
  .dot{width:7px;height:7px;border-radius:50%;background:var(--amber);box-shadow:0 0 8px var(--amber)}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
  .dot.live{animation:pulse 2.2s ease-in-out infinite}
  .spacer{flex:1}
  .stat b{color:var(--paper);font-weight:600}
  .stat.warn b{color:var(--amber)}

  .masthead{padding:58px 0 34px}
  .mast-links{display:flex;flex-wrap:wrap;gap:10px 14px;margin-bottom:14px}
  .home-link{display:inline-flex;align-items:center;color:var(--dim);font-family:var(--mono);font-size:11px;letter-spacing:.08em;text-transform:uppercase;text-decoration:none}
  .home-link:hover{color:var(--amber)}
  .masthead h1{font-weight:900;font-size:clamp(42px,7.2vw,94px);line-height:.94;letter-spacing:-.025em;text-transform:uppercase}
  .masthead h1 .amber{color:var(--amber)}
  .mast-grid{display:flex;flex-wrap:wrap;gap:28px;align-items:flex-end;justify-content:space-between}
  .dek{max-width:540px;color:var(--muted);font-size:13.5px;line-height:1.65;margin-top:18px}
  .dek b{color:var(--paper);font-weight:600}
  .mast-meta{font-family:var(--mono);font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim);text-align:right;line-height:2.1}
  .mast-meta b{color:var(--amber);font-weight:600}
  .mast-rule{height:2px;background:linear-gradient(90deg,var(--amber) 0,var(--amber) 180px,var(--line) 180px);margin-top:26px}

  .quicknav{display:flex;flex-wrap:wrap;gap:10px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:14px 0 0;margin:0 0 26px}
  .qnav-link{display:inline-flex;align-items:center;justify-content:center;padding:7px 10px;border:1px solid var(--line);border-radius:999px;color:var(--muted);font-family:var(--mono);font-size:10px;letter-spacing:.1em;text-transform:uppercase;text-decoration:none;background:rgba(16,24,40,.7)}
  .qnav-link:hover{color:var(--paper);border-color:rgba(255,178,36,.35);text-decoration:none}
  .qnav-spacer{flex:1;min-width:0}
  .qnav-btn{cursor:pointer;font-family:var(--mono);line-height:1}
  @media(max-width:760px){.qnav-spacer{display:none}}

  .xp-banner{background:rgba(255,178,36,.07);border:1px solid rgba(255,178,36,.35);border-left:3px solid var(--amber);padding:12px 16px;margin:22px 0;font-family:var(--mono);font-size:11.5px;line-height:1.7;color:var(--muted)}
  .xp-banner b{color:var(--amber);text-transform:uppercase;letter-spacing:.03em}

  .overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:1px;background:var(--line);border:1px solid var(--line);margin:26px 0 40px}
  .tile{background:var(--ink-1);padding:14px 14px 12px;min-width:0}
  .tile .lbl{font-family:var(--mono);font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin-bottom:7px}
  .tile .val{font-family:var(--mono);font-weight:600;font-size:clamp(15px,1.5vw,19px);color:var(--paper);white-space:nowrap}
  .tile .sub{font-family:var(--mono);font-size:11px;margin-top:4px}
  .up{color:var(--up)} .down{color:var(--down)} .flat{color:var(--muted)} .amber-t{color:var(--amber)}

  .boards{display:flex;flex-direction:column;margin-bottom:44px}
  /* ---- Zones and the collapsible panel primitive ------------------------
     The page had grown to a dozen always-open sections stacked in one
     column. Related sections are now grouped under a labelled zone rule,
     and every heavy table is a collapsible panel whose open/closed state
     is remembered per visitor. Panels are rebuilt from scratch on each hourly
     re-render, so the state lives in localStorage, not in the DOM. */
  .zone{display:flex;flex-direction:column;gap:16px;margin:0 0 34px}
  .zone-head{display:flex;align-items:center;gap:14px;margin:30px 0 4px}
  .zone-head:first-child{margin-top:0}
  .zone-head h2{font-family:var(--mono);font-size:10.5px;letter-spacing:.22em;text-transform:uppercase;color:var(--paper);font-weight:600;white-space:nowrap}
  .zone-head .zl{flex:1;height:1px;background:var(--line);min-width:20px}
  .zone-head .zn{font-family:var(--mono);font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim);white-space:nowrap}

  .panel{border:1px solid var(--line);background:var(--ink-1)}
  .panel>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:16px;padding:14px 18px}
  .panel>summary::-webkit-details-marker{display:none}
  .panel>summary:hover{background:var(--ink-2)}
  .panel>summary:hover .ps-chev{border-color:var(--amber)}
  .ps-main{flex:1;min-width:0}
  .ps-main .eyebrow{display:block}
  .ps-title{display:block;font-family:var(--disp);font-weight:800;font-size:17px;letter-spacing:-.01em;margin-top:3px;color:var(--paper)}
  .ps-right{display:flex;align-items:center;gap:14px;flex:0 0 auto}
  .ps-meta{font-family:var(--mono);font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim);text-align:right;white-space:nowrap}
  .ps-meta b{color:var(--paper);font-weight:600}
  .ps-meta .amber-t{color:var(--amber)}
  .ps-chev{width:8px;height:8px;flex:0 0 auto;border-right:1.5px solid var(--muted);border-bottom:1.5px solid var(--muted);transform:translateY(-2px) rotate(45deg);transition:transform .18s ease,border-color .18s ease}
  .panel[open]>summary .ps-chev{transform:translateY(2px) rotate(-135deg)}
  .panel-body{padding:0 0 2px}
  .panel-body>.dr-note,.panel-body>.rt-sub{padding:0 18px}
  .panel.long{border-top:2px solid var(--amber)}
  .panel.short{border-top:2px solid var(--down)}
  .panel.favorites{border-top:2px solid var(--up)}
  .panel.withheld{border-top:2px solid var(--muted)}
  .panel.learn{border-top:2px solid var(--muted)}
  .panel.timing{border-top:2px solid var(--up)}
  .board-pair{display:flex;flex-direction:column;gap:16px}
  .panel,.panel-body,.board-pair>.panel{min-width:0}
  /* The zone note is nowrap context, so on a narrow screen it cannot shrink
     and pushes the whole page into a horizontal scroll. It is decorative --
     drop it and let the heading and rule carry the zone. */
  @media(max-width:760px){
    .zone-head{flex-wrap:wrap;margin-top:24px}
    .zone-head .zn{display:none}
    .ps-title{font-size:15px}
    .panel>summary{gap:10px;padding:12px 14px}
    .ps-meta{font-size:9px;letter-spacing:.1em;white-space:normal;max-width:130px}
  }
  @media (prefers-reduced-motion:reduce){.ps-chev{transition:none}}

  .board{background:var(--ink-1);border:1px solid var(--line)}
  .board.long{border-top:2px solid var(--amber)}
  .board.short{border-top:2px solid var(--down)}
  .board.favorites{border-top:2px solid var(--up)}
  .board.withheld{border-top:2px solid var(--muted)}
  .board-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:16px 18px 12px;flex-wrap:wrap}
  .eyebrow{font-family:var(--mono);font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--dim)}
  .board.long .eyebrow b{color:var(--amber);font-weight:600}
  .board.short .eyebrow b{color:var(--down);font-weight:600}
  .board.favorites .eyebrow b{color:var(--up);font-weight:600}
  .board-title{font-weight:800;font-size:19px;letter-spacing:-.01em;margin-top:3px}
  .board-count{font-family:var(--mono);font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim);white-space:nowrap}

  .tbl-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:12.5px}
  thead th{font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);font-weight:500;text-align:right;padding:8px 10px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);white-space:nowrap}
  thead th:nth-child(1),thead th:nth-child(2){text-align:left}
  th.sortable{cursor:pointer;user-select:none}
  th.sortable:hover{color:var(--paper)}
  th.sortable.active{color:var(--amber)}
  tbody td{padding:10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap;vertical-align:top}
  tbody td:nth-child(1),tbody td:nth-child(2){text-align:left}
  tbody tr:last-child td{border-bottom:none}
  tbody tr:hover{background:#131E32}
  .rk{color:var(--dim);font-size:11px;padding-top:12px}
  .asset .sym{font-weight:600;color:var(--paper);font-size:13px}
  .asset .nm{color:var(--muted);font-size:10.5px;margin-left:7px;font-family:var(--disp)}
  .asset .why{display:block;color:var(--dim);font-size:10.5px;margin-top:3px;font-family:var(--disp);white-space:normal;max-width:280px;line-height:1.45}
  a.sym-link{text-decoration:none}
  a.sym-link:hover .sym{color:var(--amber);text-decoration:underline}
  .rsi-hi{color:var(--down)} .rsi-lo{color:var(--up)}

  .sigcell{display:flex;flex-direction:column;align-items:flex-end;gap:3px}
  .sigrow{display:flex;align-items:center;gap:9px}
  .meter{display:inline-flex;gap:2px}
  .meter i{width:6px;height:13px;background:var(--ink-2);border-radius:1px}
  .board.long .meter i.on{background:var(--amber);box-shadow:0 0 5px rgba(255,178,36,.45)}
  .board.short .meter i.on{background:var(--down);box-shadow:0 0 5px rgba(255,122,133,.4)}
  .board.favorites .meter i.on{background:var(--up);box-shadow:0 0 5px rgba(61,220,151,.45)}
  .board.withheld .meter i.on{background:var(--muted);box-shadow:none}
  .score{font-weight:600;min-width:24px;color:var(--paper)}
  .conf{font-size:9.5px;letter-spacing:.12em;color:var(--dim);text-transform:uppercase}
  .horizon{font-size:9.5px;letter-spacing:.06em;padding:1px 6px;border-radius:3px;border:1px solid var(--line);cursor:help}
  .horizon.hz-hist{color:var(--amber);border-color:rgba(255,178,36,.35)}
  .horizon.hz-meth{color:var(--dim)}
  .range{font-size:11px;cursor:help}
  .range.hz-hist{color:var(--amber)}
  .range.hz-meth{color:var(--muted)}
  .topind{display:block;color:var(--dim);font-size:10px;margin-top:3px;font-family:var(--disp);white-space:normal}
  .dir-arrow{font-size:11px;margin-left:5px;cursor:help}
  .dir-arrow.dir-up{color:var(--up)}
  .dir-arrow.dir-down{color:var(--down)}
  .dir-arrow.dir-neutral{color:var(--muted);font-weight:700;letter-spacing:.05em}
  .abstain-note{display:block;max-width:270px;color:var(--amber);font-family:var(--disp);font-size:10px;line-height:1.4;white-space:normal;text-align:right}
  .class-withheld{grid-column:1/-1;margin-top:0}
  .coil{display:block;font-size:10px;letter-spacing:.04em;margin-top:3px;font-family:var(--disp);cursor:help}
  /* Retrospective (2026-08-31). Spans the full grid width rather than
     sitting in a board column: it is about the engine as a whole, not
     about one asset class. */
  .rt-wrap{grid-column:1/-1;background:var(--ink-1);border:1px solid var(--line);border-top:2px solid var(--muted);margin-bottom:44px}
  .rt-head{padding:16px 18px 4px}
  .rt-eyebrow{font-family:var(--mono);font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--dim)}
  .rt-eyebrow b{color:var(--paper);font-weight:600}
  .rt-title{font-family:var(--disp);font-size:19px;font-weight:600;margin:6px 0 0;color:var(--paper)}
  .rt-sub{font-family:var(--mono);font-size:11px;line-height:1.8;color:var(--dim);margin:8px 0 4px;max-width:78ch}
  .rt-table{padding:6px 18px 4px}
  .rt-row{display:grid;grid-template-columns:minmax(160px,2fr) minmax(60px,3fr) 92px 104px 68px;gap:12px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line);font-family:var(--mono);font-size:11.5px}
  .rt-row:last-child{border-bottom:none}
  .rt-hdr{color:var(--dim);font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;border-bottom:1px solid var(--line)}
  .rt-cause{color:var(--muted)}
  .rt-cause.rt-good{color:var(--up)}
  .rt-bar{background:var(--ink-2);height:6px;position:relative;overflow:hidden}
  .rt-fill{position:absolute;inset:0 auto 0 0;background:var(--down);opacity:.7}
  .rt-fill.rt-fill-good{background:var(--up)}
  .rt-n,.rt-avail,.rt-lead{text-align:right;color:var(--paper)}
  .rt-avail{color:var(--amber);cursor:help}
  .rt-lead{color:var(--dim);cursor:help}
  .rt-eps{padding:10px 18px 16px;border-top:1px solid var(--line);margin-top:6px}
  .rt-eps-h{font-family:var(--mono);font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin-bottom:8px}
  .rt-ep{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px;padding:6px 0;border-bottom:1px solid rgba(30,42,66,.5);font-family:var(--mono);font-size:11px}
  .rt-ep:last-child{border-bottom:none}
  .rt-sym{font-family:var(--disp);font-weight:600;font-size:13px;color:var(--paper);min-width:76px}
  .rt-move{font-weight:600;min-width:62px}
  .rt-move.up{color:var(--up)} .rt-move.down{color:var(--down)}
  .rt-tag{font-size:9.5px;letter-spacing:.06em;text-transform:uppercase;padding:2px 7px;border:1px solid var(--line);color:var(--dim)}
  .rt-tag-caught{color:var(--up);border-color:rgba(61,220,151,.4)}
  .rt-tag-out-of-universe{color:var(--amber);border-color:rgba(255,178,36,.4)}
  .rt-tag-wrong-side{color:var(--down);border-color:rgba(255,122,133,.4)}
  .rt-tell{color:var(--muted);cursor:help}
  .px-row{display:grid;grid-template-columns:minmax(150px,1.7fr) minmax(60px,2fr) 58px 78px 78px 130px;gap:12px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line);font-family:var(--mono);font-size:11.5px}
  .px-row:last-child{border-bottom:none}
  .px-a{color:var(--muted)}
  .px-a b{color:var(--paper);font-weight:600}
  .px-side.up{color:var(--up)}
  .px-side.down{color:var(--down)}
  .px-bar{background:var(--ink-2);height:6px;position:relative;overflow:hidden;cursor:help;font-size:0}
  .px-mark{position:absolute;top:0;bottom:0;width:2px;background:var(--amber);transform:translateX(-1px)}
  .px-peak,.px-best,.px-give,.px-heat{text-align:right;color:var(--paper);cursor:help}
  .px-best{color:var(--up)}
  .px-give{color:var(--amber)}
  .px-heat{color:var(--down)}
  .rt-hdr .px-bar{background:none;height:auto;font-size:9.5px;text-align:left;overflow:visible}
  .rt-lead-inline{color:var(--dim)}
  .rt-avail-inline{color:var(--amber);cursor:help}
  @media(max-width:860px){
    .rt-row{grid-template-columns:1fr 76px 84px;gap:8px}
    .rt-row .rt-bar,.rt-row .rt-lead{display:none}
    .px-row{grid-template-columns:1fr 52px 70px 70px;gap:8px}
    .px-row .px-bar,.px-row .px-best{display:none}
  }
  .coil.coil-up{color:var(--up)}
  .coil.coil-down{color:var(--down)}
  .quality{display:block;color:var(--dim);font-size:10px;margin-top:3px;font-family:var(--disp);cursor:help}
  .utags{display:block;margin-top:4px}.utag{display:inline-block;margin:0 4px 3px 0;padding:1px 6px;border:1px solid var(--line);border-radius:9px;color:var(--muted);font-size:9.5px;font-family:var(--disp);cursor:help;white-space:nowrap}
  .rotation{display:block;color:var(--amber);font-size:10px;letter-spacing:.04em;margin-top:3px;font-family:var(--disp);cursor:help;font-weight:600}
  .flip-note{display:block;color:var(--amber);font-size:10px;letter-spacing:.04em;margin-top:3px;font-family:var(--disp);cursor:help;font-weight:600}
  .ltp-note{display:block;color:var(--muted);font-size:10px;letter-spacing:.04em;margin-top:3px;font-family:var(--disp);cursor:help}

  .track-record{padding:2px 18px 14px}
  .tr-title{font-weight:800;font-size:17px;letter-spacing:-.01em;margin-top:3px}
  .tr-empty{color:var(--muted);font-size:12.5px;line-height:1.75;max-width:760px;font-family:var(--mono);padding:2px 0 16px}
  .tr-list{display:flex;flex-direction:column;gap:1px;background:var(--line);margin-top:14px}
  .tr-row{display:flex;align-items:center;gap:14px;background:var(--ink-1);padding:10px 12px;font-family:var(--mono);font-size:12.5px;flex-wrap:wrap}
  .tr-asset{display:flex;align-items:baseline;gap:7px;min-width:150px}
  .tr-name{color:var(--muted);font-family:var(--disp);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:140px}
  .tr-class{color:var(--dim);font-size:9.5px;letter-spacing:.1em;min-width:56px}
  .tr-price{color:var(--paper);min-width:70px}
  .tr-range-wrap{display:flex;align-items:center;gap:8px;flex:1;min-width:170px}
  .tr-score{color:var(--up);font-weight:700;min-width:48px;text-align:right}
  .tr-samples{color:var(--dim);font-size:10.5px;min-width:76px;text-align:right;white-space:nowrap}

  .intraday{background:var(--ink-1);border:1px solid var(--line);border-top:2px solid var(--up);margin:0 0 44px;padding:18px 18px 16px}
  .id-head{margin-bottom:14px}
  .id-empty{color:var(--muted);font-size:12.5px;line-height:1.75;max-width:760px;font-family:var(--mono);padding:2px 0 4px}
  .id-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:1px;background:var(--line);border:1px solid var(--line)}
  .id-card{background:var(--ink-1);padding:10px 12px;min-width:0}
  .id-sym{font-family:var(--mono);font-weight:700;font-size:12.5px;letter-spacing:.03em}
  .id-price{font-family:var(--mono);font-size:12px;color:var(--muted);margin-top:2px}
  .id-state{font-family:var(--mono);font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--amber);margin:8px 0 5px}
  .id-read{font-family:var(--mono);font-size:10.5px;color:var(--muted);line-height:1.55}
  .id-window{border-top:1px solid var(--line);margin-top:8px;padding-top:7px;font-family:var(--mono);font-size:10px;line-height:1.55;color:var(--dim)}
  .id-window b{color:var(--paper);font-weight:600}
  .id-fresh{margin-top:12px;font-family:var(--mono);font-size:10px;color:var(--dim);line-height:1.6}
  .id-track{margin-top:14px;font-family:var(--mono);font-size:11px;color:var(--muted);line-height:1.7}
  .id-track.dim{color:var(--dim)}
  .id-tr-item{margin-right:18px}

  @keyframes rise{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
  tbody tr.in{animation:rise .35s ease both}
  @keyframes flashtick{0%{background:rgba(255,178,36,.4)}100%{background:transparent}}
  .quote-time{display:block;font:10px/1.45 var(--mono);color:var(--muted);white-space:nowrap;margin-top:3px}
  .quote-time.delayed{color:var(--amber)}
  .live-price-cell.flash, .live-chg-cell.flash{animation:flashtick 1s ease}
  @media (prefers-reduced-motion:reduce){tbody tr.in{animation:none}.dot.live{animation:none}.live-price-cell.flash,.live-chg-cell.flash{animation:none}}

  .notice{background:var(--ink-1);border:1px solid var(--line);padding:26px;font-family:var(--mono);font-size:12.5px;color:var(--muted);line-height:1.8;margin-bottom:40px}
  .notice b{color:var(--paper)}
  .notice code{color:var(--amber)}

  #methodology{border:1px solid var(--line);background:var(--ink-1);margin-bottom:44px}
  #methodology>summary{cursor:pointer;padding:15px 18px;font-family:var(--mono);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--muted);list-style:none;display:flex;justify-content:space-between}
  #methodology>summary::-webkit-details-marker{display:none}
  #methodology>summary::after{content:'+';color:var(--amber);font-size:14px}
  #methodology[open]>summary::after{content:'–'}
  .method{padding:4px 18px 22px;color:var(--muted);font-size:13px;line-height:1.75;max-width:880px}
  .method p{margin-bottom:12px}
  .method b{color:var(--paper);font-weight:600}
  footer{border-top:1px solid var(--line);padding:26px 0 46px;color:var(--dim);font-size:12px;line-height:1.8}
  footer .legal{max-width:880px;margin-bottom:14px}
  footer .cols{font-family:var(--mono);font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;display:flex;flex-wrap:wrap;gap:8px 26px}

  @media (max-width:1080px){.overview{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}}
  @media (max-width:980px){.boards{grid-template-columns:1fr}}
  @media (max-width:760px){
    .statusbar .wrap{height:auto;min-height:38px;padding-top:8px;padding-bottom:8px;gap:10px}
    .mast-grid{gap:18px}
    .mast-links{gap:8px 10px}
    .quicknav{gap:8px;padding-top:12px}
    .qnav-link{flex:1 1 calc(50% - 8px)}
    .board-head,.track-record,.intraday,.notice,summary,.method,.panel>summary,.panel-body>.dr-note,.panel-body>.rt-sub,.rt-head,.rt-table,.rt-eps{padding-left:14px;padding-right:14px}
    .tr-row{align-items:flex-start}
    .tr-asset,.tr-range-wrap{min-width:0}
    table{font-size:12px}
    thead{display:none}
    .tbl-wrap{overflow:visible}
    tbody{display:grid;gap:10px;padding:12px}
    tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px;padding:12px;border:1px solid var(--line);background:#121b2d}
    tbody td{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:0;border:0;white-space:normal;text-align:left}
    tbody td:nth-child(1),tbody td:nth-child(2){text-align:left}
    tbody td.rk{grid-column:1/-1;padding-top:0;color:var(--dim);font-size:10px}
    tbody td.asset{grid-column:1/-1;display:block}
    tbody td.sig-td{grid-column:1/-1}
    tbody td::before{content:attr(data-label);color:var(--dim);font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;flex:0 0 auto}
    tbody td.rk::before,tbody td.asset::before,tbody td.sig-td::before{display:none}
    /* Full-width message rows -- "no qualifying setups", "nothing matches the
       search" -- are one cell in a two-column card grid without this, which
       squeezes the sentence into half a phone screen. */
    tbody td[colspan]{grid-column:1/-1}
    tbody td[colspan]::before{display:none}
    .asset .nm{display:block;margin:2px 0 0}
    .asset .why{max-width:none}
    .sigcell{align-items:stretch}
    .sigrow{justify-content:space-between}
    .abstain-note{text-align:left;max-width:none}
    .range{display:inline-block;text-align:right}
  }
  @media (max-width:620px){
    .masthead{padding:40px 0 26px}
    .mast-meta{text-align:left}
    .masthead h1{font-size:clamp(34px,13vw,54px)}
    .dek{font-size:12.5px}
    .overview{grid-template-columns:repeat(2,minmax(0,1fr))}
    .tile{padding:12px}
    .tile .val{white-space:normal}
    .id-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
    .id-card{padding:10px}
    .tr-row{gap:8px}
    .tr-price,.tr-score,.tr-samples,.tr-class{min-width:0;text-align:left}
  }

  /* ---- Day range + best hours ------------------------------------------
     These rules were previously nested inside the 620px media query above,
     so they applied only on phones: on every wider screen both sections
     rendered as unstyled inline text inside a two-column grid. Lifted to
     the top level, with their genuinely responsive parts kept below. The
     old background:var(--panel) also referenced a variable this page never
     defined, so it resolved to nothing. */
  .dr-title{font-family:var(--disp);font-size:19px;font-weight:600;margin:6px 0 0;color:var(--paper)}
  .dr-note{font-family:var(--mono);font-size:11px;line-height:1.8;color:var(--dim);margin:8px 0 14px;max-width:78ch}
  .dr-note b{color:var(--paper);font-weight:600}
  .dr-list{display:flex;flex-direction:column;gap:1px;background:var(--line);border:1px solid var(--line)}
  .dr-head,.dr-row{display:grid;grid-template-columns:minmax(88px,.8fr) minmax(72px,.7fr) minmax(60px,.6fr) minmax(140px,1.2fr) minmax(92px,.9fr) minmax(112px,1fr) minmax(170px,1.7fr);gap:12px;align-items:baseline;padding:8px 12px;font-family:var(--mono);font-size:11.5px;background:var(--ink-1)}
  .dr-head{font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim)}
  .dr-row.dr-up{background:color-mix(in srgb,var(--down) 12%,var(--ink-1))}
  .dr-row.dr-down{background:color-mix(in srgb,var(--up) 12%,var(--ink-1))}
  .dr-row.dr-dislocated{background:color-mix(in srgb,var(--amber) 14%,var(--ink-1))}
  .dr-row.dr-quiet{opacity:.55}
  .dr-cls{font-size:9px;font-weight:600;color:var(--muted);margin-left:4px;vertical-align:super}
  .dr-sym{font-weight:700;color:var(--paper)}
  .dr-mult{font-variant-numeric:tabular-nums;font-weight:600;color:var(--paper)}
  .dr-move,.dr-med,.dr-used,.dr-pos{font-variant-numeric:tabular-nums;color:var(--muted)}
  .dr-entry{font-weight:700;margin-right:6px}
  .dr-entry.dr-short{color:var(--down)}
  .dr-entry.dr-long{color:var(--up)}
  .dr-why{color:var(--dim);font-size:10.5px;font-family:var(--disp);line-height:1.45}

  #panel-sessionResearch .bh-cell,#panel-calendarResearch .bh-cell,#panel-stableBasketResearch .bh-cell{display:block;line-height:1.7}
  #panel-timeSeriesResearch .bh-cell{display:block;line-height:1.7}
  #panel-modelTournament .bh-cell{display:block;line-height:1.7}
  @media(min-width:721px){#panel-bigMoveWatch .bh-head,#panel-bigMoveWatch .bh-row{grid-template-columns:minmax(110px,.9fr) repeat(5,minmax(90px,1fr))}}
  @media(min-width:721px){#panel-decouplingWatch .bh-head,#panel-decouplingWatch .bh-row{grid-template-columns:minmax(64px,.5fr) minmax(100px,.8fr) minmax(70px,.55fr) repeat(4,minmax(76px,.65fr)) minmax(160px,1.3fr)}}
  @media(min-width:721px){#panel-coinRotation .bh-head,#panel-coinRotation .bh-row{grid-template-columns:minmax(64px,.45fr) minmax(150px,1.1fr) repeat(2,minmax(120px,.9fr)) repeat(2,minmax(160px,1.2fr))}}
  @media(min-width:721px){#panel-exhWatch .bh-head,#panel-exhWatch .bh-row{grid-template-columns:minmax(64px,.5fr) minmax(80px,.6fr) minmax(64px,.5fr) minmax(90px,.6fr) minmax(70px,.5fr) minmax(230px,2fr)}}
  @media(min-width:721px){#panel-exhPrints .bh-head,#panel-exhPrints .bh-row{grid-template-columns:minmax(70px,.6fr) repeat(6,minmax(76px,.7fr))}}
  @media(min-width:721px){#panel-profitSmall .bh-head,#panel-profitSmall .bh-row,#panel-profitMid .bh-head,#panel-profitMid .bh-row{grid-template-columns:minmax(190px,1.7fr) minmax(90px,.8fr) repeat(6,minmax(70px,.6fr))}}
  @media(min-width:721px){#panel-lowcapWatch .bh-head,#panel-lowcapWatch .bh-row{grid-template-columns:minmax(170px,1.4fr) repeat(5,minmax(84px,.75fr))}}
  .lc-avoid{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
  .lc-avoid .subtle-chip{white-space:normal}
  .ex-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:1px;background:var(--line);border:1px solid var(--line);margin:12px 0}
  .ex-tile{background:var(--ink-1);padding:10px 12px;font-family:var(--mono)}
  .ex-tile b{display:block;font-size:18px;color:var(--paper);font-variant-numeric:tabular-nums}
  .ex-tile span{font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
  .ex-tile em{display:block;font-style:normal;font-size:10.5px;color:var(--muted);margin-top:3px}
  .ex-state{font-family:var(--disp);font-size:15px;color:var(--paper);margin:6px 0 2px}
  .ex-warn{color:var(--down);font-weight:700}
  .ex-quiet{color:var(--muted)}
  .pg-name{display:block;font-size:10.5px;color:var(--muted);font-family:var(--disp);font-weight:400}
  .pg-why{display:block;font-size:10px;color:var(--dim);margin-top:2px;font-family:var(--disp);font-weight:400}
  .profit-note{display:block;color:var(--muted);font-size:10px;letter-spacing:.02em;margin-top:3px;font-family:var(--disp);cursor:help}
  .profit-note.grower{color:var(--up)}
  /* On a phone the new lists pair their fields two to a line, with the coin or
     company and the reading across the full width, instead of one per line. */
  @media(max-width:720px){
    #panel-exhWatch .bh-row,#panel-exhPrints .bh-row,#panel-profitSmall .bh-row,#panel-profitMid .bh-row,#panel-decouplingWatch .bh-row,#panel-coinRotation .bh-row,#panel-lowcapWatch .bh-row{grid-template-columns:1fr 1fr;column-gap:14px;row-gap:8px}
    #panel-exhWatch .bh-row>.bh-sym,#panel-exhPrints .bh-row>.bh-sym,#panel-profitSmall .bh-row>.bh-sym,#panel-profitMid .bh-row>.bh-sym,#panel-lowcapWatch .bh-row>.bh-sym,#panel-exhWatch .bh-row>[data-l="Reading"]{grid-column:1/-1}
  }
  .ex-list{margin:8px 0 4px;padding-left:18px;font-family:var(--mono);font-size:11.5px;line-height:1.75;color:var(--muted)}
  .ex-list b{color:var(--paper)}
  @media(min-width:721px){#panel-modelTournament .bh-head,#panel-modelTournament .bh-row{grid-template-columns:minmax(80px,.45fr) minmax(200px,1.2fr) minmax(200px,1.2fr) minmax(170px,1fr) minmax(190px,1.1fr)}}
  @media(min-width:721px){#panel-timeSeriesResearch .bh-head,#panel-timeSeriesResearch .bh-row{grid-template-columns:minmax(96px,.6fr) minmax(170px,1fr) minmax(230px,1.5fr) minmax(230px,1.5fr)}}
  .ts-bars{display:inline-flex;align-items:flex-end;gap:2px;height:14px;vertical-align:-2px;margin-right:7px}
  .ts-bars i{display:block;width:5px;background:var(--amber);opacity:.8;border-radius:1px}
  .ts-detail{margin:0;padding:0 12px 8px;background:var(--ink-1);max-width:none}
  .bh-list{display:flex;flex-direction:column;gap:1px;background:var(--line);border:1px solid var(--line)}
  .bh-head,.bh-row{display:grid;grid-template-columns:minmax(90px,.7fr) minmax(200px,1.4fr) minmax(200px,1.4fr);gap:12px;align-items:baseline;padding:8px 12px;font-family:var(--mono);font-size:11.5px;background:var(--ink-1)}
  .bh-head{font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim)}
  .bh-sym{font-weight:700;color:var(--paper)}
  .bh-cell{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}
  .bh-buy{font-weight:700;color:var(--up)}
  .bh-sell{font-weight:700;color:var(--down)}
  .bh-when{font-size:10.5px;color:var(--muted)}
  .bh-stat{font-variant-numeric:tabular-nums;font-size:11px;color:var(--paper);cursor:help}
  .bh-cost{font-size:9px;letter-spacing:.06em;text-transform:uppercase;color:var(--amber);border:1px solid rgba(255,178,36,.4);border-radius:3px;padding:1px 5px;cursor:help}
  /* Below these breakpoints the grid header is dropped, so each cell names
     itself instead -- the same trick the board tables use for their thead. */
  .dr-row>span[data-l]::before,.bh-cell[data-l]::before{display:none}
  @media(max-width:980px){
    .dr-head{display:none}
    .dr-row{grid-template-columns:1fr 1fr;row-gap:4px}
    .dr-row .dr-act{grid-column:1/-1}
    .dr-row>span[data-l]::before{display:inline;content:attr(data-l) ' ';color:var(--dim);font-size:9px;letter-spacing:.1em;text-transform:uppercase;margin-right:4px}
  }
  @media(max-width:720px){
    .bh-head{display:none}
    .bh-row{grid-template-columns:1fr;row-gap:6px}
    .bh-cell[data-l]::before{display:block;content:attr(data-l);color:var(--dim);font-size:9px;letter-spacing:.1em;text-transform:uppercase;flex:1 0 100%;margin-bottom:1px}
  }
  /* Dashboard presentation: the engine and public payload stay unchanged. */
  :root{--dim:#8b99b0;--line:#253249;--ink-1:#111b2c;--ink-2:#1a2840}
  [hidden]{display:none!important}
  html{scroll-padding-top:110px}
  body{background:radial-gradient(ellipse at 75% 0,rgba(38,65,96,.18),transparent 50%),var(--ink-0)}
  .wrap{max-width:1400px;padding-inline:clamp(18px,3.2vw,48px)}
  .statusbar .wrap{height:34px;font-size:9px;letter-spacing:.08em;gap:16px}
  .statusbar .dot{width:6px;height:6px;box-shadow:none}
  .masthead{padding:28px 0 26px}
  .mast-grid{align-items:center;gap:20px}
  .dashboard-brand{display:flex;align-items:center;gap:14px}
  .brand-mark{width:46px;height:46px;border:1px solid #71531e;border-radius:13px;display:flex;align-items:flex-end;justify-content:center;gap:4px;padding:12px;background:rgba(255,178,36,.08)}
  .brand-mark i{width:5px;background:var(--amber);border-radius:2px}
  .brand-mark i:nth-child(1){height:9px}.brand-mark i:nth-child(2){height:15px}.brand-mark i:nth-child(3){height:22px}
  .home-link{font-family:var(--disp);font-size:11px;letter-spacing:.1em;color:var(--muted);margin-bottom:5px}
  .masthead h1{font-size:clamp(23px,2.8vw,34px);font-weight:700;line-height:1.12;letter-spacing:-.045em;text-transform:none}
  .masthead h1 .amber{color:var(--paper)}
  .mast-actions{display:flex;align-items:center;gap:20px;font-size:12px}
  .universe-label{color:var(--muted);padding-right:20px;border-right:1px solid var(--line)}
  .universe-label b{font-family:var(--mono);font-size:12px;color:var(--paper)}
  .utility-link{color:var(--muted);font-size:12px}.utility-link:hover{color:var(--amber)}
  .quicknav{position:sticky;top:34px;z-index:15;gap:8px;padding:0 0 12px;margin:0 0 18px;border-top:0;background:rgba(10,16,29,.97);backdrop-filter:blur(12px);flex-wrap:nowrap;overflow-x:auto}
  .qnav-link{font-family:var(--disp);font-size:13px;font-weight:500;text-transform:none;letter-spacing:0;border:1px solid transparent;border-radius:8px;background:transparent;padding:10px 18px;white-space:nowrap;flex:0 0 auto}
  .qnav-link[aria-current="page"]{background:rgba(255,178,36,.1);border-color:rgba(255,178,36,.2);color:var(--amber)}
  .research-note{border:1px solid rgba(255,178,36,.17);border-radius:9px;background:rgba(255,178,36,.035);margin-bottom:24px;color:var(--muted);font-size:11px}
  .research-note>summary{display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;list-style:none}
  .research-note>summary::-webkit-details-marker{display:none}
  .research-note b{color:#e5bf79;font-size:11px;font-weight:500}
  .note-dot{width:5px;height:5px;background:var(--amber);border-radius:50%;flex:none}.note-more{margin-left:auto;white-space:nowrap;color:#c6ac7f}
  .research-note-body{padding:4px 29px 14px;line-height:1.7;max-width:1050px}
  .view-toolbar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0 0 20px}
  .view-toolbar .eyebrow{font-size:9px;letter-spacing:.15em;color:var(--amber)}
  .view-toolbar h2{font-size:23px;font-weight:600;letter-spacing:-.035em;margin-top:4px}
  .view-toolbar p{font-size:12px;color:var(--muted);margin-top:5px}
  .panel-controls{display:flex;gap:8px;flex-shrink:0}
  .panel-controls button{padding:8px 11px;border:1px solid var(--line);border-radius:7px;background:var(--ink-1);color:var(--muted);font-family:var(--disp);font-size:11px}
  .panel-controls button:hover{border-color:var(--amber);color:var(--paper)}
  .overview{grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;background:none;border:0;margin:0 0 18px}
  .tile{position:relative;padding:20px;border:1px solid var(--line);border-radius:12px;background:linear-gradient(135deg,#142035,#101a2b)}
  .tile .lbl{font-family:var(--disp);font-size:11px;letter-spacing:.07em;color:var(--muted);margin-bottom:12px}
  .tile .val{font-size:clamp(20px,2.1vw,29px);font-weight:500;letter-spacing:-.045em}
  .tile .sub{margin-top:8px;font-size:10px;color:var(--muted)}
  .dashboard-insights{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:18px;margin-bottom:28px}
  .insight-card{min-width:0;background:var(--ink-1);border:1px solid var(--line);border-radius:12px;padding:22px}
  .insight-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px}
  .insight-card h3{font-size:14px;font-weight:600;letter-spacing:-.01em}
  .insight-caption{font-size:11px;color:var(--muted);line-height:1.6}
  .subtle-chip{font-family:var(--mono);font-size:9px;padding:4px 7px;border:1px solid var(--line);border-radius:5px;color:var(--muted);white-space:nowrap}
  .move-chart{margin-top:18px}
  .move-chart-row{display:grid;grid-template-columns:83px minmax(0,1fr) 65px;align-items:center;gap:16px;margin-top:15px;font-family:var(--mono);font-size:11px}
  .move-chart-row b{font-weight:500;text-align:right}
  .move-track{height:17px;position:relative;background:linear-gradient(90deg,rgba(255,122,133,.035) 50%,rgba(61,220,151,.035) 50%);border-radius:3px}
  .move-track:after{content:'';position:absolute;left:50%;top:-5px;bottom:-5px;width:1px;background:#465269}
  .move-track i{position:absolute;top:3px;height:11px;border-radius:2px;min-width:0;background:var(--up)}
  .move-track i.negative{background:var(--down)}
  .chart-axis{display:flex;justify-content:space-between;margin:17px 81px 0 99px;font-family:var(--mono);font-size:9px;color:var(--muted)}
  .sentiment-layout{display:flex;align-items:center;gap:24px;margin:22px 0 17px}
  .sentiment-ring{width:104px;height:104px;border-radius:50%;background:conic-gradient(var(--amber) var(--sentiment),var(--ink-2) 0);display:grid;place-items:center;flex:none;transform:rotate(-90deg)}
  .sentiment-center{width:89px;height:89px;border-radius:50%;background:var(--ink-1);display:flex;flex-direction:column;align-items:center;justify-content:center;transform:rotate(90deg)}
  .sentiment-center b{font-family:var(--mono);font-size:29px;font-weight:500;line-height:1.15;letter-spacing:-.05em}.sentiment-center small{color:var(--muted);font-size:9px;margin-top:4px}
  .sentiment-copy b{display:block;font-size:18px;font-weight:500;margin-bottom:6px}.sentiment-copy p{font-size:11px;color:var(--muted);line-height:1.7;max-width:180px}
  .context-stat{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--muted);border-top:1px solid var(--line);padding-top:12px;margin-top:12px}.context-stat b{color:var(--paper);font-family:var(--mono);font-weight:500}
  .dashboard-bottom{grid-column:1/-1;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
  .dashboard-number{font-family:var(--mono);font-size:25px;font-weight:500;letter-spacing:-.05em;margin:16px 0 3px;line-height:1.15}
  .dashboard-number small{font-size:12px;color:var(--muted);letter-spacing:0;font-weight:400}
  .coverage-track{height:5px;border-radius:4px;background:var(--ink-2);overflow:hidden;margin:15px 0 12px}.coverage-track i{display:block;height:100%;background:#72a9ed;border-radius:4px}
  .coverage-track.misses i{background:var(--down)}
  .card-link{display:inline-block;color:var(--amber);font-size:11px;margin-top:15px}
  .evidence-status-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:11px 0;border-bottom:1px solid var(--line);font-size:11px}
  .evidence-status-row:last-of-type{border:0}.evidence-status-row b{font-weight:500;font-size:10px;color:var(--amber)}
  .sort-button{font:inherit;letter-spacing:inherit;text-transform:inherit;color:inherit;background:none;border:0;cursor:pointer;padding:5px 0}
  .trend-card{grid-column:1/-1}
  .mt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:28px;margin-top:14px}
  .mt-col{min-width:0}
  .mt-top{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}.mt-top h4{font-size:13px;font-weight:600}
  .mt-val{font-family:var(--mono);font-size:22px;font-weight:500;letter-spacing:-.04em}
  .mt-plot{position:relative;display:grid;grid-template-columns:minmax(0,1fr) 60px;grid-template-rows:200px 18px;margin:14px 0 8px}
  .mt-chart{grid-column:1;grid-row:1;width:100%;height:200px;display:block;touch-action:pan-y;cursor:crosshair}
  .mt-gridline{stroke:var(--line);stroke-width:1;vector-effect:non-scaling-stroke}
  .mt-future{fill:rgba(233,238,247,.025)}
  .mt-fan{fill:rgba(233,238,247,.13);stroke:none}
  .mt-layer{grid-column:1;grid-row:1;position:relative;pointer-events:none}
  .mt-now{position:absolute;width:7px;height:7px;border-radius:50%;background:var(--paper);transform:translate(-50%,-50%)}
  .mt-yaxis{grid-column:2;grid-row:1;position:relative;font-family:var(--mono);font-size:10px}
  .mt-tick{position:absolute;left:7px;transform:translateY(-50%);color:var(--dim);white-space:nowrap}
  .mt-pill{position:absolute;left:4px;transform:translateY(-50%);padding:0 5px;border-radius:3px;font-weight:600;line-height:15px;white-space:nowrap;border-bottom:0;color:var(--ink-0);cursor:help}
  .p-50{background:var(--amber)}.p-200{background:#72a9ed}.p-fan{background:#2f3a52;color:var(--paper)}
  .mt-xaxis{grid-column:1;grid-row:2;position:relative;font-family:var(--mono);font-size:10px;color:var(--dim)}
  .mt-xaxis span{position:absolute;top:4px;transform:translateX(-50%);white-space:nowrap}
  .mt-xaxis .mt-x-today{color:var(--muted);transform:translateX(-100%);padding-right:4px}.mt-xaxis .mt-x-end{right:0;transform:none}
  .mt-guide{position:absolute;top:0;bottom:0;width:1px;background:rgba(233,238,247,.35)}
  .mt-hdot{position:absolute;width:7px;height:7px;border-radius:50%;transform:translate(-50%,-50%);box-shadow:0 0 0 2px var(--ink-1)}
  .mt-readout{position:absolute;top:4px;z-index:2;background:rgba(16,24,40,.96);border:1px solid #2c3b5a;border-radius:4px;padding:7px 9px;font-family:var(--mono);font-size:10.5px;line-height:1.6;white-space:nowrap;box-shadow:0 6px 18px rgba(0,0,0,.35)}
  .mt-readout b{display:block;font-family:var(--disp);font-size:11px;font-weight:600;margin-bottom:2px}
  .mt-readout span{display:block}.mt-readout em{font-style:normal;color:var(--muted)}
  .mt-readout i{display:inline-block;width:9px;height:2px;margin-right:6px;vertical-align:middle}
  .mt-hint{margin-left:auto;color:var(--dim)}
  .tip{border-bottom:1px dotted var(--dim);cursor:help}
  .tip:focus-visible{outline:1px solid var(--amber);outline-offset:2px}
  .tip-box{position:fixed;z-index:1000;max-width:300px;background:var(--ink-2);border:1px solid #2c3b5a;border-radius:4px;color:var(--paper);font-family:var(--disp);font-size:12px;font-weight:400;letter-spacing:0;text-transform:none;line-height:1.55;padding:9px 11px;box-shadow:0 8px 24px rgba(0,0,0,.45);pointer-events:none;white-space:normal}
  .tip-box[hidden]{display:none}
  .mt-chart polyline{fill:none;stroke-width:1.6;vector-effect:non-scaling-stroke}
  .mt-lp{stroke:var(--paper)}.mt-l50{stroke:var(--amber)}.mt-l200{stroke:#72a9ed}.mt-l1400{stroke:#8a93a6;stroke-dasharray:2 3}
  .mt-chart .mt-proj{stroke-dasharray:5 4}
  .mt-today{vector-effect:non-scaling-stroke}
  .mt-cone{fill:rgba(114,169,237,.18);stroke:none}
  .mt-today{stroke:#465269;stroke-width:1}
  .mt-dot{fill:var(--paper)}
  .mt-axis{fill:var(--muted);font-family:var(--mono);font-size:10px}
  .mt-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:var(--muted);margin-bottom:10px}
  .mt-legend i{display:inline-block;width:14px;height:2px;margin-right:5px;vertical-align:middle}
  .k-p{background:var(--paper)}.k-50{background:var(--amber)}.k-200{background:#72a9ed}.k-1400{background:#8a93a6}.k-cone{background:rgba(114,169,237,.5)}.k-fan{background:rgba(233,238,247,.35)}.mt-legend i.k-fan{height:8px;background:rgba(233,238,247,.16)}
  .mt-table-wrap{overflow-x:auto;margin:6px 0 4px}
  .mt-table{width:100%;border-collapse:collapse;font-size:11px;font-family:var(--mono)}
  .mt-table th,.mt-table td{padding:7px 10px 7px 0;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;white-space:nowrap}
  .mt-table thead th{font-family:var(--disp);font-size:9px;letter-spacing:.05em;color:var(--muted);font-weight:500;white-space:normal}
  .mt-table tbody th{font-weight:500;color:var(--paper)}
  .mt-table small{display:block;color:var(--muted);font-size:9.5px;margin-top:2px}
  .mt-evidence{margin-top:12px}
  .mt-table td.mt-wide{white-space:normal;min-width:150px}
  .mt-table tbody tr:last-child th{border-bottom:none}
  #panel-closeStudy .panel-body{padding:0 clamp(12px,2vw,24px) 14px}
  .cs-controls,.cs-head,.cs-grid,.cs-between{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .cs-controls,.cs-head{font:500 13px/1.6 var(--disp);color:#bacbdd;padding:16px 0;flex-wrap:wrap}
  .cs-controls select{margin-left:8px;background:var(--ink-1);color:var(--paper);border:1px solid #536988;border-radius:6px;padding:8px 14px;font:600 14px var(--disp)}
  .cs-head b{font:600 17px var(--disp);color:var(--paper)}.cs-head>div:last-child{width:min(100%,410px)}
  .cs-bar{height:5px;border-radius:3px;background:linear-gradient(to right,#886651 20%,#475977 20%);position:relative;margin:6px 5px 8px}
  .cs-bar i{position:absolute;background:#cfebff;top:50%;transform:translate(-50%,-50%);width:11px;height:11px;border:2px solid #223758;border-radius:50%}
  .cs-between,.cs-between b{font:500 11px/1.4 var(--disp)}
  .cs-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:stretch}
  .cs-grid article{border:1px solid var(--line);border-radius:8px;padding:15px;color:#b4c6de;font:400 12px/1.6 var(--disp);font-variant-numeric:tabular-nums}
  .cs-grid strong{font:600 clamp(16px,1.65vw,22px)/1.6 var(--disp);color:#c3e2fa}
  .cs-grid h3{color:var(--paper);font:600 15px/1.6 var(--disp)}
  .cs-grid h4{border-top:1px solid var(--line);padding:11px 0 4px;margin-top:12px;color:var(--paper);font:600 13px/1.5 var(--disp)}
  .cs-grid p{margin:6px 0 0}
  @media(max-width:760px){.cs-grid{grid-template-columns:1fr}#panel-closeStudy>summary{flex-wrap:wrap}#panel-closeStudy .ps-meta{white-space:normal}}
  #panel-rangeContext .panel-body{padding:0 clamp(12px,2vw,24px) 12px}
  .rc-market-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:clamp(20px,4vw,64px);padding:20px 0 15px;border-top:1px solid var(--line)}
  .rc-section-title{font:650 15px/1.35 var(--disp);color:var(--paper);margin:0 0 5px}
  .em-ask{margin:2px 0 14px;padding:12px 14px;border:1px solid var(--line);border-radius:8px}
  .em-ask label{display:block;font:500 13px/1.4 var(--disp);color:var(--paper);margin-bottom:8px}
  .em-fields{display:flex;gap:8px;flex-wrap:wrap}
  .em-fields select,.em-fields input{background:transparent;color:var(--paper);border:1px solid var(--line);border-radius:6px;padding:9px 10px;font:400 16px/1.2 var(--mono);min-height:44px}
  .em-fields label{align-self:center;margin:0 0 0 4px}.em-fields select option{color:#111;background:#fff}
  .em-fields input{flex:1 1 140px;min-width:0;max-width:220px}
  .em-fields select:focus-visible,.em-fields input:focus-visible{outline:2px solid currentColor;outline-offset:2px}
  .em-answer{margin:10px 0 0}.em-answer b{color:var(--paper)}
  #panel-expectedMove .panel-body{padding:0 clamp(12px,2vw,24px) 14px}
  .em-table tr[data-em-current] {background:rgba(117,184,235,.10)}
  #panel-expectedMove:has(#em-all:not(:checked)) .em-table tr[data-em]:not([data-em-current]){display:none}
  .em-switch{display:flex;align-items:center;gap:8px;margin:12px 0;color:#bad7ee;font:500 13px var(--disp)}
  .em-switch a{margin-left:auto;color:inherit;text-decoration:underline}
  .em-table td small{white-space:nowrap}
  .rc-caption,.rc-method p{font:400 12px/1.5 var(--disp);color:#aab8cc}
  .rc-quotes{display:grid;gap:8px;list-style:none;margin-top:12px}
  .rc-quote{display:grid;grid-template-columns:100px minmax(24px,1fr) 84px;align-items:center;gap:12px;font:500 12px/1.4 var(--disp)}
  .rc-quote strong{font:600 13px/1.4 var(--mono);text-align:right}.rc-quote small{display:block;color:var(--amber)}.rc-quote .rc-missing{font:500 11px var(--disp);color:var(--muted)}
  .rc-track{display:block;background:#26354b;height:7px;border-radius:2px}.rc-track i{display:block;height:100%;background:#82b7e3;border-radius:2px;width:var(--rc-width)}
  .rc-baseline{display:flex;flex-direction:column;align-items:flex-start;justify-content:center;border-left:2px solid #405c78;padding-left:clamp(14px,2.2vw,28px)}
  .rc-change{display:block;margin:2px 0 3px;font:600 clamp(25px,3vw,38px)/1.2 var(--disp);color:#c3e2fa;letter-spacing:-.035em}
  .rc-extra,.rc-method{border-top:1px solid var(--line)}
  .rc-extra>summary,.rc-method>summary,.rc-live>summary{padding:8px 0;cursor:pointer;color:#bad7ee;font:500 12px/1.5 var(--disp)}
  .rc-extra>summary:focus-visible,.rc-method>summary:focus-visible,.rc-live>summary:focus-visible{outline-offset:0}
  .rc-extra .mt-table-wrap{margin:10px 0 12px}
  .rc-asset-heading{margin-top:10px;padding-top:15px;border-top:1px solid var(--line)}
  .rc-table{font-size:12px;font-variant-numeric:tabular-nums}
  .rc-table thead th,.rc-markets thead th{font-size:10px}
  .rc-table td,.rc-table th{vertical-align:middle;white-space:normal;padding:7px 8px 7px 0}
  .rc-table .rc-ticker{font:650 14px var(--disp)}
  .rc-state-label{display:inline-block;color:#c8d3e1;background:#263448;border-radius:4px;padding:2px 7px;font:600 12px/1.5 var(--disp)}
  [data-rc-state="Choppy"] .rc-state-label{color:#f4c792;background:#3d3025}
  [data-rc-state="Wide"] .rc-state-label{color:#d9c4ff;background:#352b49}
  [data-rc-state="Tight"] .rc-state-label{color:#a4ded9;background:#203d41}
  .rc-live>summary{padding:4px 0}.rc-live small,.rc-table .rc-alert{font:400 11px/1.5 var(--disp)}
  .rc-method{margin-top:8px}.rc-method p{max-width:88ch;margin:4px 0 10px}
  @media(max-width:900px) and (min-width:761px){.rc-table{font-size:11px}.rc-table .mt-wide{min-width:0;max-width:145px}.rc-markets td{white-space:normal}}
  @media(max-width:760px){
    #panel-rangeContext{scroll-margin-top:24px}
    #panel-rangeContext>summary{display:grid;grid-template-columns:1fr auto;gap:5px}
    #panel-rangeContext .ps-main{grid-column:1/-1}#panel-rangeContext .ps-right{grid-column:1/-1;justify-content:space-between}
    #panel-rangeContext .ps-meta{text-align:left;max-width:none}
    .rc-market-grid{grid-template-columns:1fr;gap:16px;padding-top:14px}
    .rc-quote{grid-template-columns:85px minmax(20px,1fr) 68px;gap:9px}
    .rc-baseline{padding:0 0 0 12px}
    #panel-rangeContext .rc-table tbody tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 10px;padding:10px 12px;border-radius:7px}
    #panel-rangeContext .rc-table .rc-ticker{grid-column:1;grid-row:1;align-self:center}
    #panel-rangeContext .rc-table td{grid-column:span 1;white-space:normal}
    #panel-rangeContext .rc-table td::before,#panel-rangeContext .rc-markets td::before{white-space:normal}
    #panel-rangeContext .rc-table .rc-state-cell{grid-column:2/-1;grid-row:1;text-align:right}
    #panel-rangeContext .rc-table .rc-state-cell::before,#panel-rangeContext .rc-table .rc-live-cell::before{display:none}
    #panel-rangeContext .rc-table .rc-live-cell{grid-column:1/-1;border-top:1px solid var(--line);padding-top:4px;min-width:0}
    #panel-rangeContext .rc-markets td{white-space:normal}
    .rc-live>summary,.rc-extra>summary,.rc-method>summary{min-height:30px}
  }
  @media(max-width:1000px){.mt-grid{grid-template-columns:1fr}}
  @media(max-width:760px){
    .mt-table tbody{padding:0;gap:8px}
    .mt-table tbody tr{padding:10px 12px}
    .mt-table tbody th{grid-column:1/-1;padding:0 0 2px;border:0;font-size:12px}
    .mt-table tbody td{font-size:11px;display:block}
    .mt-table tbody td::before{display:block;letter-spacing:.06em;font-size:8.5px;margin-bottom:2px}
    .mt-table tbody td>span{text-align:left;display:block}
    .mt-table tbody tr{grid-template-columns:repeat(6,minmax(0,1fr));gap:8px 10px}
    .mt-table tbody td{grid-column:span 2;border:0;padding:0}
    .mt-table td.mt-wide{grid-column:span 3;min-width:0}
    .em-table tbody td{grid-column:span 3}
    .em-table tbody td.em-day{display:none}
    .mt-xaxis .mt-x-end{display:none}
    .mt-plot{grid-template-columns:minmax(0,1fr) 54px}
  }
  /* Today's map: one line per coin on a laptop, a small block per coin on a phone */
  #todaysMap:not(:empty){margin:0 0 18px}
  .tm-table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:12px}
  .tm-table th,.tm-table td{padding:9px 14px 9px 0;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;white-space:nowrap}
  .tm-table thead th{font:500 10.5px/1.4 var(--disp);color:var(--muted);letter-spacing:.02em}
  .tm-table tbody th{font-weight:600;color:var(--paper);font-size:13px}
  .tm-table tbody th span{font-weight:400;margin-left:8px;color:var(--muted);font-size:12px}
  .tm-table tbody tr:last-child th,.tm-table tbody tr:last-child td{border-bottom:none}
  .tm-table td.tm-next{white-space:normal;width:48%}
  .tm-step{display:inline-block;margin-right:14px}.tm-step b{font-weight:600;color:var(--paper)}
  .tm-step i{font-style:normal;color:#bad7ee}.tm-ends{display:inline-block}.tm-ends,.tm-none{color:var(--muted)}
  .tm-stage{font:500 12px/1.4 var(--disp);color:var(--paper)}.tm-new{color:var(--amber);font-size:10px;margin-left:5px}
  .tm-pips{display:inline-flex;gap:3px;margin-right:8px;vertical-align:1px}.tm-pips i{width:6px;height:6px;border-radius:50%;background:#2f3a52}.tm-pips i.on{background:var(--amber)}
  .tm-body{padding:0 20px 16px}
  .tm-cap{margin:0 0 8px;color:var(--muted);font:400 12px/1.6 var(--disp)}
  .tm-foot{display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center;margin-top:10px}
  .tm-foot button{background:none;border:1px solid var(--line);border-radius:6px;color:#bad7ee;font:500 12px var(--disp);padding:8px 12px;min-height:36px;cursor:pointer}
  .tm-foot a{color:#bad7ee;font:500 12px var(--disp);text-decoration:underline}
  .tm-stages dl{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin:8px 0;font:400 12px/1.55 var(--disp);color:var(--muted)}
  .tm-stages dt{color:var(--paper);font-weight:500}.tm-stages dd{margin:0}
  .tm-table tr[data-tm-more]{display:none}.tm-table.tm-all tr[data-tm-more]{display:table-row}
  @media(max-width:760px){
    .tm-body{padding:0 14px 12px}
    .tm-table{display:block}.tm-table thead{display:none}.tm-table tbody{display:block;padding:0}
    .tm-table tbody tr,.tm-table.tm-all tbody tr[data-tm-more]{display:grid;grid-template-columns:1fr auto;gap:2px 10px;padding:9px 0;margin:0;border:0;border-bottom:1px solid var(--line);border-radius:0;background:none}
    .tm-table tbody tr[data-tm-more]{display:none}
    .tm-table tbody tr:last-child{border-bottom:0}
    .tm-table tbody th,.tm-table tbody td{display:block;border:0;padding:0}
    .tm-table tbody td::before{display:none}
    .tm-table tbody td.tm-range{text-align:right;align-self:center}
    .tm-table tbody td.tm-setup,.tm-table tbody td.tm-next{grid-column:1/-1;width:auto}
    .tm-table tbody td.tm-idle{display:none}
    .tm-step,.tm-ends{display:block;margin:0}
  }
  .dashboard-empty,.dashboard-loading{border:1px dashed var(--line);border-radius:10px;padding:24px;color:var(--muted);font-size:13px;grid-column:1/-1}
  .boards{margin-bottom:0}.boards:empty{display:none}
  .zone{gap:14px;margin-bottom:26px}.zone-head{margin:10px 0 14px}.zone-head h2{font-size:10px;letter-spacing:.12em}.zone-head .zn{font-size:9px;letter-spacing:.06em}
  .panel{border-radius:11px;overflow:hidden}.panel>summary{padding:17px 20px}.ps-title{font-size:16px;font-weight:600}.ps-main .eyebrow{font-size:9px;letter-spacing:.1em}.ps-meta{font-size:9px;letter-spacing:.04em}
  .panel.board{border-top:1px solid var(--line)}.board-pair{gap:14px}.class-withheld{margin:0;padding:12px 16px;border-radius:8px;font-family:var(--disp);font-size:11px;line-height:1.65}
  tbody td{padding:14px 12px;vertical-align:top;font-size:11px}.asset .nm{display:block;margin:3px 0 0;font-size:10px}.asset .sym{font-size:13px}
  .asset-details,.evidence-details{margin-top:7px;max-width:270px;white-space:normal;font-family:var(--disp);font-size:10px;color:var(--muted)}
  .asset-details>summary,.evidence-details>summary{cursor:pointer;font-size:10px;color:var(--muted);padding:0;letter-spacing:0}
  .asset-details[open]>summary,.evidence-details[open]>summary{color:var(--amber);margin-bottom:7px}.asset-details .why,.asset-details .move-note{line-height:1.6}.asset-details .move-note{display:block;white-space:normal}
  .meter i{height:9px;width:4px}.sigrow{gap:6px}.dir-arrow{font-size:9px}.conf{font-size:8px;letter-spacing:.04em}.horizon{font-size:9px}.abstain-note{font-size:10px;line-height:1.6}
  .intraday{border-radius:12px;margin:0 0 26px}.id-grid{grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:14px}.id-card{border-radius:9px}
  .notice{margin:0 0 22px;padding:16px 20px;border-radius:9px;font-size:11px}
  #methodology{border-radius:11px;overflow:hidden;margin-bottom:26px}
  footer{padding:18px 0 28px;font-size:11px}footer .cols{font-size:9px;letter-spacing:.02em;gap:8px 20px;justify-content:space-between}
  .footer-note>summary{cursor:pointer;color:var(--muted);font-size:11px;margin-bottom:10px}.footer-note .legal{margin-top:12px;line-height:1.7}
  .skip-link{position:fixed;top:-80px;left:20px;z-index:99;background:var(--amber);color:var(--ink-0);padding:10px 16px;border-radius:6px}.skip-link:focus{top:10px}

  /* ---- Screen controls: search, asset-class filter, mobile-safe sort ----
     The boards drop <thead> under 760px, which took the sortable column
     headers -- the ONLY sort affordance -- off the page entirely on a phone.
     The select below is that missing control, and on desktop it doubles as a
     sort-every-board shortcut while the headers keep their per-board sort.
     Search and the class filter act on the rendered rows rather than
     re-running renderBoards(): a re-render per keystroke would rebuild four
     tables, discard the between-build live price patches, and shut every
     open row detail. */
  .screen-controls{border:1px solid var(--line);background:var(--ink-1);border-radius:10px;padding:12px 14px;margin:0 0 20px;display:flex;flex-direction:column;gap:10px}
  .sc-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
  .sc-search{position:relative;display:flex;align-items:center;flex:1 1 240px;min-width:0}
  .sc-search .sc-ico{position:absolute;left:11px;color:var(--dim);font-size:13px;line-height:1;pointer-events:none}
  .sc-search input{width:100%;min-width:0;background:var(--ink-0);border:1px solid var(--line);border-radius:8px;color:var(--paper);font-family:var(--mono);font-size:12.5px;padding:10px 32px 10px 30px;-webkit-appearance:none;appearance:none}
  .sc-search input::placeholder{color:var(--dim)}
  .sc-search input:focus{outline:none;border-color:var(--amber)}
  .sc-search input::-webkit-search-cancel-button{display:none}
  .sc-clear{position:absolute;right:6px;width:22px;height:22px;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:16px;line-height:1;cursor:pointer}
  .sc-clear:hover{color:var(--paper);background:var(--ink-2)}
  .sc-seg{display:flex;gap:4px;padding:3px;border:1px solid var(--line);border-radius:999px;background:var(--ink-0);flex:0 0 auto}
  .sc-chip{border:0;border-radius:999px;background:transparent;color:var(--muted);font-family:var(--mono);font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;padding:7px 14px;cursor:pointer;white-space:nowrap}
  .sc-chip:hover{color:var(--paper)}
  .sc-chip.is-on{background:var(--ink-2);color:var(--amber)}
  .sc-sort{display:flex;align-items:center;gap:8px;flex:0 0 auto;min-width:0}
  .sc-sort-label{font-family:var(--mono);font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);white-space:nowrap}
  .sc-sort select{background:var(--ink-0);border:1px solid var(--line);border-radius:8px;color:var(--paper);font-family:var(--mono);font-size:12px;padding:9px 10px;max-width:100%;cursor:pointer}
  .sc-sort select:focus{outline:none;border-color:var(--amber)}
  .sc-dirbtn{border:1px solid var(--line);border-radius:8px;background:var(--ink-0);color:var(--muted);font-family:var(--mono);font-size:11px;padding:9px 11px;cursor:pointer;white-space:nowrap}
  .sc-dirbtn:hover:not(:disabled){border-color:var(--amber);color:var(--paper)}
  .sc-dirbtn:disabled{opacity:.42;cursor:default}
  .sc-status{font-family:var(--mono);font-size:11px;line-height:1.6;color:var(--dim);min-height:1.1em}
  .sc-status b{color:var(--paper);font-weight:600}
  .sc-status .sc-none{color:var(--amber)}
  .board-slot{display:flex;flex-direction:column;min-width:0}
  .board-slot[hidden]{display:none!important}
  /* The mobile breakpoint gives every row display:grid, which outranks the
     UA [hidden] rule -- without !important a filtered-out row stays visible
     on exactly the screens the filter matters most on. */
  tbody tr[hidden]{display:none!important}
  .ps-filtered{color:var(--amber)}
  .board-stamp{padding:10px 18px 0;font-family:var(--mono);font-size:10.5px;line-height:1.7;color:var(--dim)}
  .board-stamp b{color:var(--muted);font-weight:600}

  /* ---- Freshness strip --------------------------------------------------
     This page runs on two independent clocks -- the hourly engine build and
     the ~20s price tick -- and a single undifferentiated "last updated" was
     the most misread thing on it. Both are now named, stamped, and aged. */
  .freshness{display:flex;flex-wrap:wrap;align-items:center;gap:8px 22px;border:1px solid var(--line);border-left:2px solid var(--amber);background:var(--ink-1);border-radius:8px;padding:10px 14px;margin:0 0 20px}
  .fr-item{display:flex;align-items:baseline;gap:8px;min-width:0}
  .fr-l{font-family:var(--mono);font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);white-space:nowrap}
  .fr-item b{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--paper);white-space:nowrap}
  .fr-sub{font-family:var(--mono);font-size:10.5px;color:var(--muted)}
  .fr-item.fr-warn b{color:var(--amber)}
  @media(max-width:760px){
    .screen-controls{padding:10px;border-radius:8px}
    .sc-row{gap:8px}
    .sc-search{flex:1 1 100%}
    .sc-seg{flex:1 1 100%;justify-content:space-between}
    .sc-chip{flex:1 1 0;padding:9px 4px;text-align:center;letter-spacing:.06em}
    .sc-sort{flex:1 1 100%;gap:6px}
    .sc-sort select{flex:1 1 auto;min-width:0;padding:10px 8px}
    .sc-dirbtn{flex:0 0 auto;padding:10px 9px}
    .board-stamp{padding:10px 14px 0}
    .freshness{gap:6px 16px;padding:10px 12px}
    .fr-item{flex:1 1 100%;flex-wrap:wrap}
    .fr-sub{white-space:normal}
  }
  #viewTitle:focus,#dashboardContent:focus{outline:none}
  @media(min-width:761px){.asset{width:27%}.sig-td{width:24%}}
  @media(max-width:1000px){.mast-actions{gap:12px}.universe-label{display:none}.dashboard-insights{grid-template-columns:1.3fr 1fr}.insight-card{padding:18px}.sentiment-layout{gap:16px}.sentiment-ring{width:86px;height:86px}.sentiment-center{width:73px;height:73px}.sentiment-copy b{font-size:15px}}
  @media(max-width:760px){
    .wrap{padding-inline:18px}.statusbar .wrap{height:34px;min-height:34px;padding-block:0}.masthead{padding:22px 0}.brand-mark{width:38px;height:38px;padding:8px}.dashboard-brand{gap:10px}.mast-grid{gap:16px}.mast-actions{width:100%;justify-content:flex-end}.mast-actions .utility-link{font-size:11px}.quicknav{gap:4px;padding-bottom:10px}.qnav-link{flex:0 0 auto;padding:9px 13px;font-size:12px}
    .quicknav{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));overflow:visible}.qnav-link{padding:9px 6px;font-size:11px}html{scroll-padding-top:145px}
    .research-note>summary{display:grid;grid-template-columns:auto 1fr auto;gap:6px 8px;padding:10px 12px}.research-note>summary>span:not([class]){grid-column:1/-1;grid-row:2;padding-left:13px;font-size:10px}.note-more{position:static;grid-column:3;grid-row:1;font-size:10px}.research-note-body{padding:3px 25px 12px}.research-note{margin-bottom:20px}
    .view-toolbar{align-items:flex-start;flex-direction:column;gap:12px}.view-toolbar h2{font-size:22px}.view-toolbar p{font-size:11px;max-width:46ch}.overview{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.tile{padding:16px}.tile .val{font-size:22px}.tile .lbl{font-size:9px;margin-bottom:10px}.tile .sub{font-size:9px}
    .dashboard-insights{grid-template-columns:1fr;gap:12px}.dashboard-bottom{grid-template-columns:1fr;gap:12px}.sentiment-layout{gap:24px;margin-block:18px}.sentiment-ring{width:96px;height:96px}.sentiment-center{width:82px;height:82px}.sentiment-copy b{font-size:18px}.sentiment-copy p{max-width:220px}.move-chart-row{grid-template-columns:68px minmax(0,1fr) 59px;gap:10px;font-size:10px}.chart-axis{margin-left:78px;margin-right:69px}
    .zone-head{margin-top:4px}.panel>summary{padding:15px}.ps-meta{max-width:100px;white-space:normal}.ps-title{font-size:15px}.asset-details{max-width:none}.sigcell{width:100%}.evidence-details{align-self:flex-start}.abstain-note{text-align:left}.asset .flip-note{white-space:normal}.tbl-wrap tbody tr{border-radius:8px}.panel-controls button{padding:8px 12px}footer .cols{display:grid;gap:6px}
  }
  @media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
  /* Reserve the space the first payload fills. Before this, the empty tiles
     and the short loading note left the footer on screen and the freshness
     subtitles grew a line when real times arrived, so the arriving data
     pushed the page down: CLS 0.30 on mobile (measured 2026-10-08). */
  /* The tile row keeps the tallest height measured at each width (124-140px
     wide, 234px phones, 248px at 320px) even once filled: a reservation that
     is removed when the tiles land moves everything below by a few pixels,
     and that small move, multiplied by the large panel it shifts, scored 0.12. */
  .overview{min-height:140px}
  .dashboard-loading{min-height:640px}
  @media(min-width:761px) and (max-width:1040px){.freshness{min-height:66px}}
  @media(max-width:760px){.overview{min-height:234px}.fr-sub{flex-basis:100%}}
  @media(max-width:359px){.overview{min-height:248px}}
</style>
</head>
<body>

<div class="statusbar">
  <div class="wrap" tabindex="0" role="region" aria-label="System status">
    <span class="sys"><span class="dot live" id="sysDot"></span>FCS&nbsp;/&nbsp;<span id="sysState">CONNECTING</span></span>
    <span class="stat">UTC <b id="clock">--:--:--</b></span>
    <span class="spacer"></span>
    <span class="stat" id="healthStat">FEEDS <b>—</b></span>
    <span class="stat" title="When the hourly engine last rebuilt scores, directions, ranges and every technique read. Everything except price and 24h change is frozen at this time.">MODEL BUILD <b id="lastSync">—</b></span>
    <span class="stat" title="Countdown to this page re-reading the hourly payload. It does not trigger a rebuild; the engine runs on its own schedule.">NEXT RE-READ <b id="countdown">—</b></span>
    <span class="stat" title="Price and 24h change tick independently of the hourly analysis rebuild">PRICES <b id="liveStamp">—</b></span>
  </div>
</div>

<div class="wrap">

  <a class="skip-link" href="#dashboardContent">Skip to dashboard</a>
  <header class="masthead">
    <div class="mast-grid">
      <div class="dashboard-brand">
        <a class="brand-mark" href="https://frontiercapitalsignals.com/" aria-label="Frontier Capital Signals home"><i></i><i></i><i></i></a>
        <div><a class="home-link" href="https://frontiercapitalsignals.com/">Frontier Capital</a>
          <h1>Signals <span class="amber">dashboard</span></h1></div>
      </div>
      <div class="mast-actions">
        <span class="universe-label"><b id="metaUniverse">—</b> assets screened</span>
        <a class="utility-link" href="/signals/research/large-moves/">Large moves study</a>
        <a class="utility-link rss-link" href="/signals/api/feed">Alerts RSS feed <span aria-hidden="true">↗</span></a>
        <a class="utility-link" href="#methodology">How it works</a>
      </div>
    </div>
  </header>

  <nav class="quicknav" aria-label="Dashboard navigation">
    <a class="qnav-link" href="#overview" data-view-link="overview" aria-current="page">Overview</a>
    <a class="qnav-link" href="#screens" data-view-link="screens">Live screens</a>
    <a class="qnav-link" href="#intraday" data-view-link="intraday">Intraday</a>
    <a class="qnav-link" href="#watchlists" data-view-link="watchlists">Watchlists</a>
    <a class="qnav-link" href="#sell" data-view-link="sell">Sell pressure</a>
    <a class="qnav-link" href="#profits" data-view-link="profits">Profit growers</a>
    <a class="qnav-link" href="#timing" data-view-link="timing">Timing &amp; range</a>
    <a class="qnav-link" href="#research" data-view-link="research">Research</a>
  </nav>

  <details class="research-note">
    <summary><span class="note-dot" aria-hidden="true"></span><b>Experimental research</b><span>Direction is withheld without validated evidence.</span><span class="note-more">Read more</span></summary>
    <div class="research-note-body">Every score, range, timeframe, and measured scalp context below is a mechanical output from an ongoing, evolving model, not a recommendation or financial advice. Nothing here has been reviewed by a financial professional. Trading — especially with leverage — risks losing more than you put in. Do your own research and never rely on this page alone.</div>
  </details>

  <div id="stateBox" role="status"></div>
  <main id="dashboardContent" tabindex="-1">
    <div class="view-toolbar"><div><span class="eyebrow" id="viewEyebrow">MARKET MONITOR</span><h2 id="viewTitle">Market at a glance</h2><p id="viewDescription">Observed prices, market context, and the evidence behind the screens.</p></div>
      <div class="panel-controls" hidden><button class="qnav-btn" type="button" id="expandAll">Expand all</button><button class="qnav-btn" type="button" id="collapseAll">Collapse all</button></div>
    </div>
    <!-- Two clocks, stated separately. The hourly build governs every
         analytical column; the price tick governs only price and 24h change.
         Each carries an absolute stamp in local time AND UTC plus a relative
         age, because "14:03 UTC" alone does not answer "is this current?". -->
    <div class="freshness" id="freshness">
      <span class="fr-item" id="frModelItem" title="The hourly engine build. Score, direction, RSI, 7-day change, expected range and every technique read are fixed at this time until the next build.">
        <span class="fr-l">Model build</span><b id="frModel">—</b><span class="fr-sub" id="frModelSub">waiting for the first payload</span>
      </span>
      <span class="fr-item" id="frPriceItem" title="Price and 24-hour change are polled separately, roughly every 20 seconds, and do not wait for the hourly build.">
        <span class="fr-l">Prices</span><b id="frPrice">—</b><span class="fr-sub" id="frPriceSub">live tick, about every 20s</span>
      </span>
      <span class="fr-item" title="Countdown to this page re-reading the hourly payload.">
        <span class="fr-l">Next re-read</span><b id="frNext">—</b>
      </span>
    </div>
    <!-- Lives outside #boards on purpose: renderBoards() replaces that whole
         subtree on every hourly load and every sort, which would blow away
         the search box mid-keystroke. Shown for the screens and watchlists
         views by applyDashboardView(). -->
    <div class="screen-controls" id="screenControls" hidden>
      <div class="sc-row">
        <label class="sc-search">
          <span class="sc-ico" aria-hidden="true">⌕</span>
          <input id="assetSearch" type="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Search asset — ticker, name or use (e.g. lending)" aria-label="Search the screens by ticker, asset name or what the asset is used for">
          <button type="button" class="sc-clear" id="assetSearchClear" hidden aria-label="Clear asset search">×</button>
        </label>
        <div class="sc-seg" role="group" aria-label="Filter screens by asset class">
          <button type="button" class="sc-chip is-on" data-class-filter="all" aria-pressed="true">All</button>
          <button type="button" class="sc-chip" data-class-filter="crypto" aria-pressed="false">Crypto</button>
          <button type="button" class="sc-chip" data-class-filter="stock" aria-pressed="false">Equities</button>
        </div>
        <div class="sc-sort">
          <label class="sc-sort-label" for="sortKey">Sort all</label>
          <select id="sortKey" aria-label="Sort every screen by"></select>
          <button type="button" class="sc-dirbtn" id="sortDir" disabled title="Switch between highest-first and lowest-first">▼ High first</button>
        </div>
      </div>
      <p class="sc-status" id="screenStatus" aria-live="polite"></p>
    </div>
    <section data-dashboard-view="overview" aria-label="Dashboard overview">
      <div class="overview" id="overview" aria-label="Market overview"></div>
      <div id="todaysMap"></div>
      <div id="dashboardInsights" class="dashboard-insights"><div class="dashboard-loading" role="status">Loading market measurements…</div></div>
    </section>
    <section class="intraday" id="intraday" data-dashboard-view="intraday" aria-label="Measured scalp context" hidden></section>
    <div class="boards" id="boards"></div>
    <section data-dashboard-view="research" hidden>
      <div class="zone-head" id="research"><h2>Research and track record</h2><span class="zl"></span><span class="zn">Evidence behind the calls</span></div>
      <div class="zone"><div id="trackRecord"></div><div id="marketContext"></div><div id="quantResearch"></div></div>
    </section>
  <details id="methodology" data-dashboard-view="research" hidden>
    <summary>Methodology and data</summary>
    <div class="method">
      <p class="model-introduction">Quant screens across <b>150+ cryptocurrencies</b> and <b>290 US equities</b>. Up to <b>32 candidate evidence sources</b> are measured, but an unknown or unproven source receives zero live weight. A direction, timeframe, and range are published only when the asset class and the <b>exact asset/side/score/horizon setup</b> beat their measured no-skill baselines on independent outcomes. Otherwise the page says <b>withheld</b>. <b>Analysis syncs hourly; price and 24h change tick live</b> in between.</p>
      <p><b>The confluence model.</b> Every asset is evaluated by up to 32 candidate techniques. They are not assumed statistically independent. Each raw vote is logged for learning, but unknown, weak, or baseline-level techniques receive zero live weight. A board direction survives only when class-level evidence and the exact current asset/side/score/horizon calibration both have enough independent periods and a conservative edge over the measured no-skill baseline.</p>
      <p><b>The 32 techniques.</b> Multi-horizon momentum alignment; Wilder RSI(14) regime and direction; MACD(12/26/9) histogram level and direction; moving-average stack (SMA20/50/200, computed from real daily bars for both equities and crypto); Bollinger %B with squeeze-and-expansion detection; stochastic (14,3) crosses; Donchian 20-bar breakout or breakdown proximity; volume confirmation versus baseline; on-balance volume trend; swing structure of higher-highs and higher-lows; a momentum divergence proxy that flags new price extremes without RSI support; a volatility regime read separating coiled compression from climactic expansion; a reversal-pattern read (below); how long an asset has been coiled at its own long-run high or low and whether it's decoupled from the broader market (below); a seasonal-analog read comparing the current pattern against the asset's own history one or more years back (below); a valuation-or-positioning layer, positioning now weighted by this asset's own funding-rate percentile once enough of its own history exists rather than a fixed global threshold; a Fibonacci retracement read off the asset's most recent swing, direction-aware and never firing without independent confirmation; open interest relative to this asset's own recent history, paired with price direction to separate real participation from a thin, untrusted move; a time-of-day and day-of-week behavioral profile (UTC, New York, London, and Tokyo session hours — which alone captures midnight ET and the NYSE's 9am/4pm hours — and day of week), learned per asset once a slot has real sample depth and a real effect size; market sentiment (Fear &amp; Greed for crypto, VIX's position in its own recent range for equities, pooled with per-asset community/news sentiment where available); a swing-timing read that separately learns what time of day this specific asset's own daily high or low tends to land, firing only when that proven timing pattern and the asset's current price position both confirm; a hack/exploit-severity read that turns a recent, matched security incident from a public hacks tracker into a bearish signal sized to the dollar loss relative to this asset's own market cap, decaying over roughly two weeks; a cross-asset and cross-sector lead/lag read that looks up whichever other assets or curated crypto-sector composites (DeFi, layer-1s, layer-2s, governance tokens, gaming/metaverse, meme, and other baskets) — in either asset class, including the dollar, gold, oil, and the 2-year/10-year Treasury yield spread — have proven, over the full historical archive, to predict this one's moves some number of days later; for crypto, sustained capital flowing into or out of a matched DeFi protocol's on-chain total value locked, paired with price direction before it fires; options-implied volatility (Deribit's DVOL for Bitcoin and Ether, the front-month options chain for equities) at an extreme relative to that asset's own history, a contrarian fear-or-euphoria read that only fires alongside a genuinely stretched price; for equities, an earnings-calendar awareness read that never votes a direction, only flags elevated gap risk and pulls down conviction accordingly, whenever a stock's next reported earnings date falls inside a call's own expected timeframe; a key support/resistance break read that only counts a level once price has reversed off it more than once, sized by how far this asset has historically moved in the 24 hours after that same kind of break; an accumulation/distribution read that looks for a genuinely coiled range — tightening Bollinger bands or realized volatility well under its own baseline, with price itself still flat — and asks which way on-balance volume is quietly leaning inside it, before that lean shows up in price at all; for crypto, a broad-market-outlier read that compares this asset's own 7-day move against the whole tracked crypto market's, voting only when the asset is genuinely decoupled — moving well beyond, or opposite to, what the market itself is doing — not when it's simply riding the same wave everything else is; and, for crypto, a yield-curve read, which is paused: on official Treasury yields it showed no edge in a December 2026 retest, so it does not count toward any call.</p>
      <p><b>Reversal detection.</b> A separate read from plain RSI level: it looks for RSI having actually bottomed or topped over the last ~10 bars and turned back, confirmed by at least one independent signal (a stochastic cross, a Bollinger band extreme, swing structure, on-balance volume, or the divergence proxy) — it never fires on RSI alone. Market-wide sentiment adds confidence on top when it lines up: extreme fear on the Fear &amp; Greed index for a crypto bottom, or VIX sitting high in its own recent range for an equity bottom (and the mirror image — extreme greed or a complacent VIX — for tops).</p>
      <p><b>Dwell time and market correlation.</b> Real 52-week (or as much history as exists) highs and lows, and specifically how many days an asset has been sitting within a few percent of one, not just whether it currently is — a fresh one-day touch and a multi-week base at the same level are different setups. Long dwell at a low is read as stored energy for a bounce, the mirror at a high for a pullback, and it carries extra weight when the asset has also decoupled from its usual correlation with the broader market (BTC for crypto, SPY for equities) over the last 30 days, since a move happening on its own is a different setup than one just riding the market. This is a starting assumption, not a fixed rule — the adaptive weighting above corrects it per asset from what actually happens next.</p>
      <p><b>Seasonal analogs.</b> Where an asset has enough of its own history, the current pattern over the last ~90 days is compared against the same-length window roughly one, two, or more years back, using the same correlation math as the market-correlation read above but against the asset's own past. A real resemblance has to clear a fairly high bar (a correlation of at least 0.5) before it counts at all, since only a handful of candidate years exist to compare against and a looser bar would just be fitting noise. When one clears that bar, what happened in the days right after that historical analog becomes a genuine, data-grounded forward hint. In practice this only applies to equities: CoinGecko's free tier caps crypto history at 365 days, which isn't enough to compare against even one year back, so this abstains for every crypto asset rather than reaching for a shorter, less meaningful comparison.</p>
      <p><b>The valuation layer.</b> For equities, Wall Street consensus mean price targets and recommendation ratings: trading well below a buy-rated consensus target votes bullish, trading above the consensus target votes bearish. Trefis does not publish a public API, so consensus targets stand in for model-based estimates; site operators can supply Trefis or other model values through a server-side override, in which case the payload labels the source. For crypto, the layer uses perpetual futures funding rates (crowded positive funding on a parabolic move votes bearish, skeptical funding during an uptrend votes bullish) and trending-list crowding.</p>
      <p><b>Adaptive weighting.</b> Every raw vote is logged, then evaluated at an exact target time. Repeated hourly versions of a 24-hour or 7-day forecast are not counted as separate trials: only non-overlapping outcomes enter the append-only ledger. Aggregate updates and the ledger flag commit in one transaction, so a retry cannot learn twice. A technique earns positive weight only when its conservative record beats the relevant baseline; coin-flip, weak, missing, and negatively skilled evidence stays at zero live weight while continuing to learn.</p>
      <p><b>Leading vs. lagging, and the expected timeframe.</b> Technique labels describe intent, not proof. The displayed timeframe comes only from this asset's independent 24-hour versus 7-day outcomes for the active, positively skilled evidence. If neither horizon clears its baseline, the timeframe is withheld. If both qualify but are not distinguishable, the model reports only a broad 1–7 day uncertainty window and does not permit that ambiguity to become a trade call.</p>
      <p><b>Expected range, top, and bottom.</b> A displayed band is an empirical move interval for the validated horizon, anchored to the model's timestamped reference price. It is not an exact top, bottom, target, or stop. Volatility-only fallback bands may still be logged for calibration, but they are not shown as trade metrics. If the exact current setup lacks a reliable historical horizon or range record, both fields are withheld rather than manufactured.</p>
      <p><b>Which indicator this asset leans on.</b> "Leans on X (n%)" under an asset's name names whichever technique has, on its own, the strongest individually-proven track record for that specific asset — some assets really are better predicted by one kind of signal than another, and this surfaces that once a technique has enough of its own scored history to say so, using the same adaptive-weighting data above.</p>
      <p><b>Prediction track record.</b> Directional accuracy, range containment, reversal outcomes, and intraday results remain separate metrics; a high-containment range can no longer inflate a directional hit rate. The list requires a conservative directional edge over the asset-class baseline and enough independent periods. Historical skill does not automatically validate today's setup, which must pass its own calibration gate.</p>
      <p><b>Data.</b> CoinGecko free API for the top 100 coins by market cap with real daily price and volume history per coin, plus global stats and trending (stablecoins and wrappers excluded), alternative.me Fear &amp; Greed, Bybit linear perp funding rates, Yahoo Finance daily OHLCV and Yahoo analyst estimates. Free feeds can lag or drop symbols; the feeds counter in the status bar shows current coverage, and any technique without data simply abstains rather than guessing.</p>
      <p><b>Refresh mechanics.</b> A scheduled job rebuilds the full payload — scores, ranges, horizons, every technique call — hourly and writes it to this page's cache; every visit reads that cache, so the page itself never runs the engine. This page also re-checks every 10 minutes so a new hour's data appears without a reload. Price and 24-hour change are the one exception: this page separately polls a lightweight endpoint roughly every 20 seconds for a live tick, straight from CoinGecko and Yahoo, without touching the hourly analysis — so the number in the Price column can move between rebuilds, but the score, range, and every technique read next to it stay fixed until the next hourly rebuild.</p>
      <p><b>What the scores are not.</b> A score of 70 is not a 70% probability. Only the separately labelled conservative win estimate is calibrated, and even that is uncertain. News, sentiment, earnings, security incidents, positioning, and macro data are incomplete third-party observations, not omniscience. Missing or stale inputs abstain. The automatic research engine tests calendar, event, cross-asset, regime, and strategy rules with family correction, disjoint walk-forward folds, explicit costs, drawdown, and post-discovery confirmation; it does not publish a pattern merely because an in-sample simulation looked profitable.</p>
    </div>
  </details>

  </main>
  <footer>
    <details class="footer-note"><summary>About this research &amp; risks</summary><p class="legal">Frontier Capital Signals is an experimental, ongoing research project — an informational tool, not a finished or audited product. Nothing on this page is investment advice, a recommendation, or a solicitation to buy or sell any asset. Inputs include market, positioning, news/sentiment, event, and selected fundamental context, but coverage can be delayed or incomplete and the system abstains when evidence is not reliable. The scalp panel is descriptive and deliberately makes no current direction, entry, target, top, or bottom call. Crypto and equity markets involve substantial risk of loss, and leveraged trading can lose more than the amount put in. Do your own research and do not rely on this page alone.</p></details>
    <div class="cols">
      <span>© <span id="yr"></span> Frontier Capital Signals</span>
      <span>Data: CoinGecko · CoinMetrics · CMC · alternative.me · Yahoo Finance</span>
      <span>Model: confluence-v9</span>
    </div>
  </footer>

</div>

<script>
(function(){
  'use strict';
  var REFETCH_MS = 10*60*1000;
  var nextCheckAt = Date.now() + REFETCH_MS;
  // sort      -- per-board overrides set by clicking a column header
  // sortAll   -- the toolbar's sort-every-board selection (the only sort
  //              control that exists below 760px, where thead is hidden)
  // live      -- the last price tick, replayed after any board re-render so a
  //              sort or filter never rolls prices back to the hourly payload
  // stamps    -- the page's two independent clocks, kept apart on purpose
  var state = { data:null, error:null, sort:{}, sortAll:null, live:null, stamps:{model:null,prices:null} };

  // Collapsible panels. renderBoards() replaces its whole subtree on every
  // hourly refresh AND on every sort click, so the DOM cannot hold this
  // state -- it lives in localStorage and is re-applied while the markup is
  // built. Blocked or unavailable storage simply falls back to the defaults.
  var PANEL_KEY='fcs_signals_panels_v1';
  var panelState={};
  try{ panelState=JSON.parse(localStorage.getItem(PANEL_KEY))||{}; }catch(e){ panelState={}; }
  function savePanelState(){ try{ localStorage.setItem(PANEL_KEY,JSON.stringify(panelState)); }catch(e){} }
  function panelIsOpen(id,dflt){
    return Object.prototype.hasOwnProperty.call(panelState,id) ? panelState[id]===true : dflt!==false;
  }
  // Whatever a collapsed panel is hiding, its summary still has to carry the
  // headline -- a count, a share, the dominant failure cause. A panel that
  // reads as empty when shut is a panel that hides the number that mattered.
  function panelStart(o){
    return '<details class="panel '+(o.tone||'')+'" id="panel-'+o.id+'" data-panel="'+o.id+'"'
      +(panelIsOpen(o.id,o.open)?' open':'')+'>'
      +'<summary class="panel-sum">'
        +'<span class="ps-main"><span class="eyebrow">'+(o.eyebrow||'')+'</span>'
        +'<span class="ps-title">'+esc(o.title)+'</span></span>'
        +'<span class="ps-right">'+(o.meta?'<span class="ps-meta">'+o.meta+'</span>':'')
        +'<span class="ps-chev"></span></span>'
      +'</summary><div class="panel-body">';
  }
  var PANEL_END='</div></details>';
  function wirePanels(root){
    if(!root||!root.querySelectorAll) return;
    var list=root.querySelectorAll('details[data-panel]');
    for(var i=0;i<list.length;i++){
      (function(el){
        el.addEventListener('toggle',function(){
          panelState[el.getAttribute('data-panel')]=el.open;
          savePanelState();
          if(el.open) pushEvent('signals_panel_open',{panel:el.getAttribute('data-panel')});
        });
      })(list[i]);
    }
  }
  function zoneHead(id,title,note){
    return '<div class="zone-head" id="'+id+'"><h2>'+esc(title)+'</h2><span class="zl"></span>'
      +(note?'<span class="zn">'+esc(note)+'</span>':'')+'</div>';
  }

  // Base-path aware so the page works at / on the origin and at /signals/
  // when mounted behind the Cloudflare proxy worker.
  var BASE = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/';
  var DATA_URL = BASE + 'api/signals';
  var PRICES_URL = BASE + 'api/prices';
  var SCALP_URL = BASE + 'api/scalp';

  var $ = function(id){ return document.getElementById(id); };
  function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }

  function fmtPrice(v){
    if(v==null||!isFinite(v)) return '—';
    var a=Math.abs(v);
    if(a>=1000) return v.toLocaleString('en-US',{maximumFractionDigits:2,minimumFractionDigits:2});
    if(a>=1) return v.toFixed(2);
    if(a>=0.01) return v.toFixed(4);
    return v.toPrecision(3);
  }
  function fmtPct(v,dp){
    if(v==null||!isFinite(v)) return '—';
    dp = dp==null?1:dp;
    return (v>0?'+':'')+v.toFixed(dp)+'%';
  }
  function pctCls(v){ if(v==null||!isFinite(v)) return 'flat'; return v>0?'up':(v<0?'down':'flat'); }
  function fmtBig(v){
    if(v==null||!isFinite(v)) return '—';
    if(v>=1e12) return '$'+(v/1e12).toFixed(2)+'T';
    if(v>=1e9) return '$'+(v/1e9).toFixed(1)+'B';
    if(v>=1e6) return '$'+(v/1e6).toFixed(0)+'M';
    return '$'+Math.round(v).toLocaleString('en-US');
  }
  function num(v){ return typeof v==='number'&&isFinite(v); }
  // Growth as a fraction (0.25 = +25%). Growth off a tiny base reads as
  // thousands of percent, which says less than the dollar figures beside it.
  // With the base: growth off a loss is not a percentage worth printing.
  function fmtGrowth(x,base,now){
    if(num(base)&&base<=0) return num(now)&&now>0?'turned positive':'n/a';
    if(!num(x)) return 'n/a';
    if(x>5) return 'over +500%';
    return (x>=0?'+':'')+Math.round(x*100)+'%';
  }
  function fmtUsd(v){
    if(!num(v)) return 'n/a';
    var a=Math.abs(v), sign=v<0?'-':'';
    if(a>=1e9) return sign+'$'+(a/1e9).toFixed(1)+'B';
    if(a>=1e6) return sign+'$'+(a/1e6).toFixed(0)+'M';
    return sign+'$'+Math.round(a).toLocaleString('en-US');
  }
  function fmtZ(z){
    if(!num(z)) return 'n/a';
    var r=Math.round(z*10)/10;
    return (r>0?'+':'')+(r===0?0:r).toFixed(1)+'σ';
  }
  function hoursAgo(iso){
    var t=Date.parse(iso); if(!isFinite(t)) return '';
    var h=(Date.now()-t)/36e5;
    return h<1?Math.max(1,Math.round(h*60))+' min ago':Math.round(h)+'h ago';
  }
  function shortName(n){ return String(n||'').replace(/ +(Class [A-Z] +)?(Common Stock|Common Shares|Ordinary Shares|Common Share)( .*)?$/i,''); }
  function pad(n){ return n<10?'0'+n:''+n; }

  // ---- Data timestamps ---------------------------------------------------
  // An absolute stamp answers "when", a relative age answers "is this
  // current?", and the page needs both for two different clocks. Local time
  // is shown alongside UTC rather than instead of it: UTC is what the engine,
  // the archive and every tooltip on this page are keyed to.
  function relAge(ms){
    if(ms==null||!isFinite(ms)) return '—';
    var sec=Math.max(0,Math.round(ms/1000));
    if(sec<60) return sec+'s ago';
    var min=Math.round(sec/60);
    if(min<60) return min+' min ago';
    var hr=ms/36e5;
    if(hr<48) return hr.toFixed(1)+' h ago';
    return Math.round(hr/24)+' d ago';
  }
  function utcStamp(t,withSeconds){
    return pad(t.getUTCHours())+':'+pad(t.getUTCMinutes())+(withSeconds?':'+pad(t.getUTCSeconds()):'')+' UTC';
  }
  function localStamp(t){
    try{ return t.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',timeZoneName:'short'}); }catch(e){ return ''; }
  }
  function quoteLabel(at,delayed){
    if(!isFinite(at)) return 'Time unavailable';
    var date=new Date(at);
    var day=date.toISOString().slice(0,10);
    return (delayed?'Last · ':'')+(day===new Date().toISOString().slice(0,10)?'':day+' ')+utcStamp(date,false);
  }
  function quoteTime(r){
    var d=state.data||{},feed=d.prices_feed||{};
    var at=Date.parse(r.price_at);
    var delayed=!isFinite(at)||Date.now()-at>900000||(feed.copied||[]).indexOf(r.symbol)>=0||(feed.expired||[]).indexOf(r.symbol)>=0;
    return '<small class="quote-time'+(delayed?' delayed':'')+'" data-at="'+(isFinite(at)?at:'')+'">'+quoteLabel(at,delayed)+'</small>';
  }
  function renderFreshness(){
    var now=Date.now();
    var m=state.stamps.model, p=state.stamps.prices;
    if(m){
      var modelAge=now-m.getTime();
      var loc=localStamp(m);
      $('frModel').textContent=relAge(modelAge);
      $('frModelSub').textContent=(loc?loc+' · ':'')+utcStamp(m,false);
      $('frModelItem').classList.toggle('fr-warn', modelAge>2*36e5);
      $('lastSync').textContent=utcStamp(m,false)+' · '+relAge(modelAge);
      // Every board repeats its own build age; they all read the same clock.
      var ages=document.querySelectorAll('.stamp-age');
      for(var i=0;i<ages.length;i++) ages[i].textContent=relAge(modelAge);
    }
    if(p){
      var priceAge=now-p.getTime();
      $('frPrice').textContent=relAge(priceAge);
      $('frPriceSub').textContent=utcStamp(p,true)+' · feed check · coin times on rows';
      $('frPriceItem').classList.toggle('fr-warn', priceAge>15*6e4);
      $('liveStamp').textContent=utcStamp(p,true);
    }
    var left=Math.max(0,nextCheckAt-Date.now());
    $('frNext').textContent='in '+pad(Math.floor(left/60000))+':'+pad(Math.floor((left%60000)/1000));
  }

  setInterval(function(){
    var d=new Date();
    if(d.getUTCSeconds()===0) document.querySelectorAll('.quote-time[data-at]').forEach(function(label){
      var at=Number(label.getAttribute('data-at'));
      if(at>0 && d.getTime()-at>900000){label.classList.add('delayed');label.textContent=quoteLabel(at,true);}
    });
    $('clock').textContent = pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds());
    var ms=Math.max(0,nextCheckAt-Date.now());
    var m=Math.floor(ms/60000), s=Math.floor((ms%60000)/1000);
    $('countdown').textContent = pad(m)+':'+pad(s);
    renderFreshness();
  },1000);
  $('yr').textContent = new Date().getUTCFullYear();

  function tile(label, valHtml, subHtml){
    return '<div class="tile"><div class="lbl">'+label+'</div><div class="val">'+valHtml+'</div>'+(subHtml?'<div class="sub">'+subHtml+'</div>':'')+'</div>';
  }
  var activeView='overview';
  var dashboardViews={
    overview:['MARKET MONITOR','Market at a glance','Observed prices, market context, and the evidence behind the screens.'],
    screens:['ASSET SCREENER','Live screens','Compare ranked assets. Open an asset’s details for its drivers and evidence.'],
    intraday:['SESSION MONITOR','Intraday context','Live range measurements and historical time windows. Observation only.'],
    watchlists:['STANDING COVERAGE','Watchlists','Always-tracked assets and descriptive long-term lows, in one place.'],
    sell:['SELL PRESSURE','Volume exhaustion','When a coin’s buying looks spent, measured against its own history, plus the whole market for context.'],
    profits:['PROFIT GROWERS','Growing profits, small and mid caps','US companies worth $300M to $10B that are making money and growing it, from their own SEC filings.'],
    timing:['HISTORICAL MEASUREMENTS','Timing & range','Explore when assets moved and how much of their normal range they used.'],
    research:['MODEL EVIDENCE','Research & track record','Review missed moves, measured performance, and research still being tested.']
  };
  function applyDashboardView(){
    var meta=dashboardViews[activeView];
    document.querySelectorAll('[data-dashboard-view]').forEach(function(el){ el.hidden=el.getAttribute('data-dashboard-view')!==activeView; });
    document.querySelectorAll('[data-view-link]').forEach(function(el){
      if(el.getAttribute('data-view-link')===activeView) el.setAttribute('aria-current','page');
      else el.removeAttribute('aria-current');
    });
    $('viewEyebrow').textContent=meta[0];
    $('viewTitle').textContent=meta[1];
    $('viewDescription').textContent=meta[2];
    document.querySelector('.panel-controls').hidden=activeView==='overview'||activeView==='intraday';
    // Search, class filter and sort only mean anything where boards are shown.
    var scEl=$('screenControls');
    if(scEl) scEl.hidden=!(activeView==='screens'||activeView==='watchlists');
    // All data stays in the DOM so price updates and panel persistence keep
    // their existing targets, even when another dashboard view is selected.
  }
  function viewForHash(hash){
    var id; try{id=decodeURIComponent((hash||'').slice(1));}catch(e){return null;}
    if(Object.prototype.hasOwnProperty.call(dashboardViews,id)) return id;
    if(id==='learning'||id==='methodology') return 'research';
    var target=document.getElementById(id);
    var section=target&&target.closest('[data-dashboard-view]');
    return section?section.getAttribute('data-dashboard-view'):null;
  }
  // Panel anchors can arrive with the asynchronous payload, after the browser's native fragment jump.
  var pendingInitialHash=location.hash;
  function syncDashboardHash(focus){
    activeView=viewForHash(location.hash)||(location.hash?activeView:'overview');
    applyDashboardView();
    var target;try{target=document.getElementById(decodeURIComponent(location.hash.slice(1)));}catch(e){}
    var panelTarget=target&&target.tagName==='DETAILS';
    var initialPanel=panelTarget&&pendingInitialHash===location.hash;
    if(focus||initialPanel||pendingInitialHash!==location.hash) pendingInitialHash=null;
    if(panelTarget&&(focus||initialPanel)) target.open=true;
    if(focus){
      $('viewTitle').setAttribute('tabindex','-1');
      $('viewTitle').focus({preventScroll:true});
      if(!panelTarget) window.scrollTo({top:0});
    }
    if(panelTarget&&(focus||initialPanel)&&typeof target.scrollIntoView==='function') target.scrollIntoView({block:'start'});
  }
  // Term popups. Any .tip shows its data-tip on hover, keyboard focus or tap,
  // so explanations sit behind the words they explain instead of under them.
  var tipBox=null,tipFor=null;
  function tip(label,text){ return '<span class="tip" tabindex="0" data-tip="'+esc(text)+'">'+label+'</span>'; }
  function tipShow(el){
    if(!tipBox){ tipBox=document.createElement('div'); tipBox.id='tipBox'; tipBox.className='tip-box'; tipBox.setAttribute('role','tooltip'); document.body.appendChild(tipBox); }
    tipBox.textContent=el.getAttribute('data-tip'); tipBox.hidden=false;
    if(tipFor&&tipFor!==el) tipFor.removeAttribute('aria-describedby');
    tipFor=el; el.setAttribute('aria-describedby','tipBox');
    var r=el.getBoundingClientRect(),bw=tipBox.offsetWidth,bh=tipBox.offsetHeight,vw=document.documentElement.clientWidth;
    var top=r.bottom+8; if(top+bh>window.innerHeight-8&&r.top-bh-8>8) top=r.top-bh-8;
    tipBox.style.left=Math.max(8,Math.min(vw-bw-8,r.left+r.width/2-bw/2))+'px'; tipBox.style.top=top+'px';
  }
  function tipHide(){ if(tipBox) tipBox.hidden=true; if(tipFor) tipFor.removeAttribute('aria-describedby'); tipFor=null; }
  function tipAt(t){ return t&&t.closest?t.closest('.tip'):null; }
  document.addEventListener('pointerover',function(e){ if(e.pointerType!=='touch'&&tipAt(e.target)) tipShow(tipAt(e.target)); });
  document.addEventListener('pointerout',function(e){ var el=tipAt(e.target); if(e.pointerType!=='touch'&&el&&el===tipFor&&!el.contains(e.relatedTarget)&&document.activeElement!==el) tipHide(); });
  document.addEventListener('focusin',function(e){ if(tipAt(e.target)) tipShow(tipAt(e.target)); });
  document.addEventListener('focusout',function(e){ if(tipFor&&e.target===tipFor) tipHide(); });
  document.addEventListener('keydown',function(e){ if(e.key==='Escape') tipHide(); });
  window.addEventListener('scroll',function(){ if(tipFor&&document.activeElement!==tipFor) tipHide(); },{passive:true});

  // Moving averages for BTC and the total crypto market cap (scripts/market-trend.mjs,
  // docs/MARKET_TREND.md). Where each average is heading if price holds is exact
  // arithmetic; what the trend states have preceded is measured, both periods shown.
  function mtShort(v,kind){ if(!num(v)) return '—'; return kind==='total'?fmtBig(v):'$'+Math.round(v).toLocaleString('en-US'); }
  function mtDate(s){ if(!s) return '—'; var d=new Date(s+'T00:00:00Z'); return isNaN(d)?'—':d.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}); }
  function mtAddDays(s,j){ return new Date(Date.parse(s+'T00:00:00Z')+j*86400000).toISOString().slice(0,10); }
  function mtRet(x){ return num(x)?fmtPct(Math.expm1(x)*100,0):'—'; }
  // $80.5k, $2.70T: axis labels with as many decimals as the tick step needs.
  function mtCompact(v,step){
    if(!num(v)) return '—';
    var a=Math.abs(v),u=a>=1e12?[1e12,'T']:a>=1e9?[1e9,'B']:a>=1e3?[1e3,'k']:[1,''];
    var s=(step||a/100)/u[0];
    return '$'+(v/u[0]).toFixed(s>=1?0:s>=0.1?1:2)+u[1];
  }
  function mtTicks(lo,hi){
    var raw=(hi-lo)/4,mag=Math.pow(10,Math.floor(Math.log(raw)/Math.LN10)),f=raw/mag,step=(f>=5?5:f>=2?2:1)*mag,out=[];
    for(var k=Math.ceil(lo/step);k*step<=hi;k++) out.push(k*step);
    return {step:step,values:out};
  }
  var MT_PLOTS={};
  function mtChart(x,kind,name,what){
    var ch=x.chart; if(!ch||!ch.close||ch.close.length<2) return '';
    var n=ch.close.length,pj=ch.projection||{},P=pj.days||0,W=1000,H=200,T=8,B=8,all=[],now=ch.close[n-1];
    // The 30-day likely range drawn as a fan from today: the same volatility
    // band as the "Likely range" figures, widening with the square root of time.
    var r30=x.range&&x.range.d30,fan=null;
    if(P&&r30&&num(r30.lo68)&&num(r30.hi68)&&num(now)&&now>0){
      fan={hi:[],lo:[],hi95:[],lo95:[]};
      var aH=Math.log(r30.hi68/now),aL=Math.log(r30.lo68/now),bH=num(r30.hi95)?Math.log(r30.hi95/now):null,bL=num(r30.lo95)?Math.log(r30.lo95/now):null;
      for(var j=0;j<=P;j++){ var s=Math.sqrt(j/P); fan.hi.push(now*Math.exp(aH*s)); fan.lo.push(now*Math.exp(aL*s)); fan.hi95.push(bH==null?null:now*Math.exp(bH*s)); fan.lo95.push(bL==null?null:now*Math.exp(bL*s)); }
    }
    function add(a){ if(a) for(var i=0;i<a.length;i++) if(num(a[i])) all.push(a[i]); }
    add(ch.close);add(ch.sma50);add(ch.sma200);add(ch.sma1400);add(pj.sma50);add(pj.sma200Low);add(pj.sma200High);if(fan){add(fan.hi);add(fan.lo);}
    var lo=Math.min.apply(null,all),hi=Math.max.apply(null,all),pad=(hi-lo)*0.05||1;lo-=pad;hi+=pad;
    var span=n-1+P;
    function X(i){ return W*i/span; }
    function Y(v){ return T+(H-T-B)*(1-(v-lo)/(hi-lo)); }
    function yPct(v){ return Y(v)/H*100; }
    function line(a,off,cls){ var pts=[]; for(var i=0;i<a.length;i++) if(num(a[i])) pts.push(X(i+off).toFixed(1)+','+Y(a[i]).toFixed(1)); return pts.length>1?'<polyline class="'+cls+'" points="'+pts.join(' ')+'"/>':''; }
    function area(top,bot,off,cls){
      var up=[],dn=[];
      for(var i=0;i<top.length;i++) if(num(top[i])) up.push(X(i+off).toFixed(1)+','+Y(top[i]).toFixed(1));
      for(var k=bot.length-1;k>=0;k--) if(num(bot[k])) dn.push(X(k+off).toFixed(1)+','+Y(bot[k]).toFixed(1));
      return up.length>1&&dn.length>1?'<polygon class="'+cls+'" points="'+up.concat(dn).join(' ')+'"/>':'';
    }
    var s200=ch.sma200[n-1],cone=pj.sma200Low&&pj.sma200High&&pj.sma200Low.length&&num(s200)?area([s200].concat(pj.sma200High),[s200].concat(pj.sma200Low),n-1,'mt-cone'):'';
    var p50=[ch.sma50[n-1]].concat(pj.sma50||[]),p200=[s200].concat(pj.sma200||[]),today=X(n-1);
    var tk=mtTicks(lo,hi);
    var grid=tk.values.map(function(v){ return '<line class="mt-gridline" x1="0" x2="'+W+'" y1="'+Y(v).toFixed(1)+'" y2="'+Y(v).toFixed(1)+'"/>'; }).join('');
    // Value tags on the axis: where each projection ends in P days.
    var pills=[];
    function pill(v,cls,text){ if(num(v)) pills.push({y:yPct(v),v:v,cls:cls,text:text}); }
    var end50=(pj.sma50||[])[P-1],end200=(pj.sma200||[])[P-1];
    pill(end50,'p-50','50-day average in '+P+' days if '+what+' holds: '+mtShort(end50,kind));
    pill(end200,'p-200','200-day average in '+P+' days if '+what+' holds: '+mtShort(end200,kind));
    if(fan){
      pill(fan.hi[P],'p-fan','Top of the likely range in '+P+' days: '+mtShort(fan.hi[P],kind)+'. About two outcomes in three land inside the shaded fan.');
      pill(fan.lo[P],'p-fan','Bottom of the likely range in '+P+' days: '+mtShort(fan.lo[P],kind)+'. About two outcomes in three land inside the shaded fan.');
    }
    pills.sort(function(a,b){ return a.y-b.y; });
    for(var q=1;q<pills.length;q++) pills[q].y=Math.max(pills[q].y,pills[q-1].y+8);
    for(var q2=pills.length-1;q2>=0;q2--){ var cap=q2===pills.length-1?96:pills[q2+1].y-8; if(pills[q2].y>cap) pills[q2].y=cap; }
    var yaxis=tk.values.filter(function(v){ var y=yPct(v); return y>3&&y<97&&pills.every(function(p){ return Math.abs(p.y-y)>6; }); })
      .map(function(v){ return '<span class="mt-tick" style="top:'+yPct(v).toFixed(2)+'%">'+esc(mtCompact(v,tk.step))+'</span>'; }).join('')
      +pills.map(function(p){ return '<span class="mt-pill tip '+p.cls+'" tabindex="0" data-tip="'+esc(p.text)+'" style="top:'+p.y.toFixed(2)+'%">'+esc(mtCompact(p.v))+'</span>'; }).join('');
    // Quarter starts along the bottom, then Today and the end of the projection.
    var xaxis='',lastQ=-1;
    for(var d=1;d<n;d++){ var ds=ch.dates[d]||''; if(ds.slice(8)==='01'&&['01','04','07','10'].indexOf(ds.slice(5,7))>=0&&X(d)<today-90&&X(d)-lastQ>110){ lastQ=X(d); xaxis+='<span style="left:'+(X(d)/W*100).toFixed(2)+'%">'+esc(new Date(ds+'T00:00:00Z').toLocaleDateString('en-GB',{month:'short',year:'2-digit',timeZone:'UTC'}))+'</span>'; } }
    xaxis+='<span class="mt-x-today" style="left:'+(today/W*100).toFixed(2)+'%">Today</span><span class="mt-x-end">+'+P+'d</span>';
    MT_PLOTS[kind]={n:n,P:P,span:span,dates:ch.dates,close:ch.close,sma50:ch.sma50,sma200:ch.sma200,sma1400:ch.sma1400,pj:pj,fan:fan,yPct:yPct,kind:kind,what:what};
    return '<div class="mt-plot" data-mt="'+esc(kind)+'">'
      +'<svg class="mt-chart" viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none" role="img" aria-label="'+esc(name+': the last year with its 50-day, 200-day and 200-week averages, the likely range over the next '+P+' days, and where the 50- and 200-day averages go if the value holds')+'">'
      +grid+'<rect class="mt-future" x="'+today.toFixed(1)+'" y="0" width="'+(W-today).toFixed(1)+'" height="'+H+'"/>'
      +'<line class="mt-today" x1="'+today.toFixed(1)+'" x2="'+today.toFixed(1)+'" y1="0" y2="'+H+'"/>'
      +(fan?area(fan.hi,fan.lo,n-1,'mt-fan'):'')+cone+line(ch.sma1400,0,'mt-l1400')+line(ch.sma200,0,'mt-l200')+line(ch.sma50,0,'mt-l50')+line(ch.close,0,'mt-lp')
      +line(p50,n-1,'mt-l50 mt-proj')+line(p200,n-1,'mt-l200 mt-proj')
      +'</svg>'
      +'<div class="mt-layer" aria-hidden="true"><i class="mt-now" style="left:'+(today/W*100).toFixed(2)+'%;top:'+yPct(now).toFixed(2)+'%"></i><div class="mt-hover" hidden></div></div>'
      +'<div class="mt-yaxis">'+yaxis+'</div><div class="mt-xaxis" aria-hidden="true">'+xaxis+'</div></div>';
  }
  // Hover or drag across a chart: every value on that day, or the projection for that day ahead.
  var mtActive=null;
  function mtHide(){ if(mtActive){ var h=mtActive.querySelector('.mt-hover'); if(h) h.hidden=true; mtActive=null; } }
  function mtHover(plot,clientX){
    var d=MT_PLOTS[plot.getAttribute('data-mt')],svg=plot.querySelector('svg'),hv=plot.querySelector('.mt-hover');
    if(!d||!svg||!hv) return;
    var r=svg.getBoundingClientRect(); if(!r.width) return;
    var i=Math.round(Math.max(0,Math.min(1,(clientX-r.left)/r.width))*d.span),fx=i/d.span*100,rows=[],title;
    var v=function(a){ return mtShort(a,d.kind); };
    if(i<=d.n-1){
      title=mtDate(d.dates[i])+(i===d.n-1?' · today':'');
      rows=[[d.kind==='total'?'Market cap':'Price',d.close[i],'k-p'],['50-day',d.sma50[i],'k-50'],['200-day',d.sma200[i],'k-200'],['200-week',d.sma1400[i],'k-1400']];
    } else {
      var j=i-(d.n-1),f=d.fan;
      title='In '+j+' day'+(j>1?'s':'')+' · '+mtDate(mtAddDays(d.dates[d.n-1],j));
      if(f) rows.push(['Likely range',null,'k-fan',v(f.lo[j])+' – '+v(f.hi[j])]);
      if(f&&num(f.lo95[j])) rows.push(['19 in 20',null,'',v(f.lo95[j])+' – '+v(f.hi95[j])]);
      rows.push(['50-day if '+d.what+' holds',(d.pj.sma50||[])[j-1],'k-50'],['200-day if '+d.what+' holds',(d.pj.sma200||[])[j-1],'k-200']);
      if(d.pj.sma200Low&&num(d.pj.sma200Low[j-1])) rows.push(['200-day band',null,'k-cone',v(d.pj.sma200Low[j-1])+' – '+v(d.pj.sma200High[j-1])]);
    }
    var dots='',lines=rows.map(function(rw){
      if(num(rw[1])&&rw[2]) dots+='<i class="mt-hdot '+rw[2]+'" style="left:'+fx.toFixed(2)+'%;top:'+d.yPct(rw[1]).toFixed(2)+'%"></i>';
      return '<span><i class="'+rw[2]+'"></i><em>'+esc(rw[0])+'</em> '+esc(rw[3]||v(rw[1]))+'</span>';
    }).join('');
    hv.innerHTML='<i class="mt-guide" style="left:'+fx.toFixed(2)+'%"></i>'+dots
      +'<div class="mt-readout" style="'+(fx>55?'right:'+(100-fx+2).toFixed(2)+'%':'left:'+(fx+2).toFixed(2)+'%')+'"><b>'+esc(title)+'</b>'+lines+'</div>';
    hv.hidden=false;
    if(mtActive&&mtActive!==plot) mtHide();
    mtActive=plot;
  }
  function mtPointer(e){
    var svg=e.target&&e.target.closest?e.target.closest('.mt-chart'):null;
    if(svg) mtHover(svg.parentNode,e.clientX); else mtHide();
  }
  document.addEventListener('pointermove',mtPointer);
  document.addEventListener('pointerdown',mtPointer);
  function mtSeries(x,kind,name){
    if(!x||x.status!=='ok') return '<div class="mt-col"><div class="mt-top"><h4>'+esc(name)+'</h4></div><p class="insight-caption">Unavailable this hour. No value is inferred.</p></div>';
    var v=function(a){ return mtShort(a,kind); },what=kind==='total'?'the cap':'price',What=kind==='total'?'Cap':'Price',early=kind==='btc'?'2011-18':'2013-18';
    var head='<div class="mt-top"><h4>'+esc(name)+'</h4><b class="mt-val">'+v(x.value)+'</b>'
      +(x.stale?'<span class="subtle-chip">LAST HOUR · SOURCE DOWN</span>':(x.live?'':'<span class="subtle-chip">AS OF '+esc(mtDate(x.asOf))+'</span>'))+'</div>'
      +'<p class="insight-caption">'+(num(x.drawdownPct)?Math.abs(x.drawdownPct).toFixed(1)+'% below its high of '+v(x.ath)+' ('+esc(mtDate(x.athDate))+') · ':'')
      +'30 days <span class="'+pctCls(x.change30Pct)+'">'+fmtPct(x.change30Pct)+'</span> · 90 days <span class="'+pctCls(x.change90Pct)+'">'+fmtPct(x.change90Pct)+'</span></p>';
    var legend='<div class="mt-legend">'
      +'<span><i class="k-p"></i>'+tip(kind==='total'?'Market cap':'Price','Daily close over the last year. The dot is the live value.')+'</span>'
      +'<span><i class="k-50"></i>'+tip('50-day','Average of the last 50 daily closes. Dashed: where it goes over the next 30 days if '+what+' stays where it is. That path is exact, because the old closes about to drop out of the average are already known.')+'</span>'
      +'<span><i class="k-200"></i>'+tip('200-day','Average of the last 200 daily closes, the usual long-trend line. Dashed: its path if '+what+' holds. Blue shading: where it lands if '+what+' drifts to the top or bottom of its usual range instead.')+'</span>'
      +'<span><i class="k-1400"></i>'+tip('200-week','Average of the last 1,400 daily closes (200 weeks): the slow, cycle-length trend.')+'</span>'
      +'<span><i class="k-fan"></i>'+tip('Likely range','Where '+what+' may be over the next 30 days. About two outcomes in three have landed inside the shaded fan. Built from recent volatility, widened so that share held through 2019-26. It forecasts how far, not which way.')+'</span>'
      +'<span class="mt-hint">Move across the chart for values</span></div>';
    var rows=(x.ma||[]).map(function(m){
      var arrow=m.dir==='rising'?'↗':m.dir==='falling'?'↘':'→',days=String(m.label||'').replace('-day','').replace('200-week','1,400');
      return '<tr><th scope="row">'+tip(esc(m.label),'Average of the last '+days+' daily closes.')+'</th><td data-label="Level"><span>'+v(m.level)+'</span></td><td data-label="'+What+' vs it" class="'+pctCls(m.pricePct)+'"><span>'+fmtPct(m.pricePct)+'</span></td>'
        +'<td data-label="Last 20 days" class="'+pctCls(m.slope20Pct)+'"><span>'+arrow+' '+fmtPct(m.slope20Pct)+'</span></td>'
        +'<td data-label="In 30 days if '+what+' holds" class="mt-wide"><span>'+v(m.in30Flat)+'<small>'+v(m.in30Low)+' – '+v(m.in30High)+'</small></span></td>'
        +'<td data-label="Rises tomorrow if above" class="mt-wide"><span>'+v(m.keepRisingAbove)+'<small>up on '+m.risingDaysIfFlat+' of 30 days</small></span></td></tr>';
    }).join('');
    var table='<div class="mt-table-wrap"><table class="mt-table"><thead><tr><th scope="col">Average</th><th scope="col">Level</th>'
      +'<th scope="col">'+tip(What+' vs it','How far today’s '+what+' is above (+) or below (−) this average.')+'</th>'
      +'<th scope="col">'+tip('Last 20 days','How much the average itself moved over the last 20 days. ↗ rising, ↘ falling.')+'</th>'
      +'<th scope="col">'+tip('In 30 days if '+what+' holds','Where this average will be in 30 days if '+what+' stays at today’s level. Exact arithmetic: the closes about to leave the window are known. Below it, the range it lands in if '+what+' drifts to the edge of its usual 30-day range instead.')+'</th>'
      +'<th scope="col">'+tip('Rises tomorrow if above','The average rises tomorrow if the day closes above this level, which is the old close that drops out of the window. Below it, how many of the next 30 days it would rise if '+what+' holds.')+'</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
    var c=x.cross,cross='';
    if(c) cross='<div class="context-stat"><span>'+tip('50-day vs 200-day','A 50-day average above the 200-day is called a golden cross, below it a death cross. Widely watched as a trend signal; since 2019 it has not predicted the next 90 days (evidence below).')+'</span><b>'+(c.state==='golden'?'Above (golden cross)':'Below (death cross)')+(c.sinceDate?' since '+esc(mtDate(c.sinceDate)):'')+', '+Math.abs(c.gapPct).toFixed(1)+'% apart</b></div>'
      +'<p class="insight-caption">'+(c.meetInDaysIfFlat?'They meet in about '+c.meetInDaysIfFlat+' days if '+what+' holds.':'They do not meet within 120 days if '+what+' holds.')+'</p>';
    var r=x.range,range='';
    if(r&&r.d7){
      var rangeTip='About two outcomes in three have landed inside these ranges; nineteen in twenty inside '+v(r.d7.lo95)+' – '+v(r.d7.hi95)+' (7 days) and '+v(r.d30.lo95)+' – '+v(r.d30.hi95)+' (30 days). Built from recent volatility, widened so those shares held through 2019-26.'
        +(num(r.vol30Annual)?' 30-day volatility is '+(r.vol30Annual*100).toFixed(0)+'% a year'+(num(r.vol30Percentile1y)?', above '+(r.vol30Percentile1y*100).toFixed(0)+'% of the last year':'')+'.':'');
      range='<div class="context-stat"><span>'+tip('Likely range, next 7 days',rangeTip)+'</span><b>'+v(r.d7.lo68)+' – '+v(r.d7.hi68)+'</b></div>'
        +'<div class="context-stat"><span>'+tip('Likely range, next 30 days',rangeTip)+'</span><b>'+v(r.d30.lo68)+' – '+v(r.d30.hi68)+'</b></div>'
        +'<p class="insight-caption">Two outcomes in three land inside. A size forecast, not a direction.</p>';
    }
    var my=x.mayer,mayer='';
    if(my&&num(my.value)) mayer='<div class="context-stat"><span>'+tip('Against its 200-day average',(kind==='total'?'The cap':'Price')+' divided by its 200-day average.'
      +(my.early&&my.late?' Days at '+my.band+'x were followed over 90 days by a median '+mtRet(my.early.median90)+' ('+Math.round(my.early.up90*100)+'% up) in '+early+' and '+mtRet(my.late.median90)+' ('+Math.round(my.late.up90*100)+'% up) in 2019-26. The two periods disagree, so this is context, not a forecast.':''))+'</span><b>'+my.value.toFixed(2)+'x</b></div>';
    var extra='';
    if(kind==='total'){
      if(num(x.btcDominance)) extra+='<div class="context-stat"><span>'+tip('BTC dominance','Bitcoin’s share of the total crypto market cap. Rising means money is favouring Bitcoin over other coins.')+'</span><b>'+x.btcDominance.toFixed(1)+'% <span class="'+pctCls(x.btcDominanceChange30)+'">'+(num(x.btcDominanceChange30)?(x.btcDominanceChange30>0?'+':'')+x.btcDominanceChange30.toFixed(1)+' pts in 30 days':'')+'</span></b></div>';
      var vq=x.volume;
      if(vq) extra+='<div class="context-stat"><span>'+tip('Total volume, 24h',(vq.quiet?'Quiet: in the bottom fifth of the past month. After days like this a big next-day BTC move has come about half as often as usual ('+(vq.bigMoveQuiet*100).toFixed(1)+'% vs '+(vq.bigMoveOther*100).toFixed(1)+'%); which way is a coin flip.':'Not in the quiet fifth of the past month. When it is, a big next-day BTC move has come about half as often ('+(vq.bigMoveQuiet*100).toFixed(1)+'% vs '+(vq.bigMoveOther*100).toFixed(1)+'%), and which way is a coin flip.'))+(vq.quiet?' <span class="subtle-chip">QUIET</span>':'')+'</span><b>'+fmtBig(vq.volume24h)+' <span class="flat">30-day median '+fmtBig(vq.median30)+'</span></b></div>';
    }
    var sig=(x.signals||[]).map(function(s){
      return '<tr><th scope="row">'+esc(s.label)+'</th><td data-label="Now"><span>'+(s.now?'Yes':'No')+'</span></td><td data-label="Next 90 days, '+early+'"><span>'+mtRet(s.early.median)+'<small>'+Math.round(s.early.up*100)+'% up · otherwise '+mtRet(s.early.otherMedian)+'</small></span></td><td data-label="Next 90 days, 2019-26"><span>'+mtRet(s.late.median)+'<small>'+Math.round(s.late.up*100)+'% up · otherwise '+mtRet(s.late.otherMedian)+'</small></span></td></tr>';
    }).join('');
    var evidence=sig?'<details class="research-note mt-evidence"><summary>Do these trend signals predict? Until 2018 they did; since 2019 they have not</summary><div class="mt-table-wrap"><table class="mt-table"><thead><tr><th scope="col">Signal</th><th scope="col">Now</th><th scope="col">Next 90 days, '+early+'</th><th scope="col">Next 90 days, 2019-26</th></tr></thead><tbody>'+sig+'</tbody></table></div><p class="insight-caption">Median change over the following 90 days, across every day in that state, and the share of those days that ended higher. Until 2018 each signal separated the next 90 days strongly; since 2019 the difference has been within noise. The averages describe the trend; they have not called the next move since 2019.</p></details>':'';
    return '<div class="mt-col">'+head+mtChart(x,kind,name,what)+legend+table+cross+range+mayer+extra+evidence+'</div>';
  }
  function renderMarketTrend(mt){
    if(!mt||(!mt.btc&&!mt.total)) return '';
    return '<article class="insight-card trend-card" id="trend"><div class="insight-head"><h3>'+tip('Moving averages','Where each average sits, where it is heading if the price holds (exact: the old prices about to leave each average are already known), the likely range ahead, and what has actually followed each trend state.')+' · Bitcoin and the total crypto market</h3><span class="subtle-chip">UPDATED HOURLY · '+esc(String(mt.generatedAt||'').slice(11,16))+' UTC</span></div>'
      +'<div class="mt-grid">'+mtSeries(mt.btc,'btc','Bitcoin')+mtSeries(mt.total,'total','Total crypto market cap')+'</div></article>';
  }
  function measuredNumber(v){return typeof v==='number'&&isFinite(v);}
  function renderDashboard(d,pricesOnly){
    var o=d.overview||{},g=o.global||{},fg=o.fear_greed;
    var changes=[{name:'Bitcoin',value:o.btc&&o.btc.chg24h},{name:'Ethereum',value:o.eth&&o.eth.chg24h},{name:'SPY · 1d',value:o.spy&&o.spy.chg24h},{name:'Crypto cap',value:g.mcap_chg24h}];
    var max=Math.ceil(Math.max.apply(null,[1].concat(changes.map(function(x){return measuredNumber(x.value)?Math.abs(x.value):0;})))*10)/10;
    var chart=changes.map(function(x){
      var ok=measuredNumber(x.value),width=ok?Math.abs(x.value)/max*50:0;
      return '<div class="move-chart-row"><span>'+esc(x.name)+'</span><span class="move-track" aria-hidden="true"><i class="'+(x.value<0?'negative':'')+'" style="left:'+(x.value<0?50-width:50)+'%;width:'+width+'%"></i></span><b class="'+pctCls(x.value)+'">'+(ok?fmtPct(x.value,2):'—')+'</b></div>';
    }).join('');
    var chartContent='<div class="move-chart">'+chart+'</div><div class="chart-axis" aria-hidden="true"><span>−'+max.toFixed(1)+'%</span><span>0</span><span>+'+max.toFixed(1)+'%</span></div>';
    if(pricesOnly){if($('marketMovement')) $('marketMovement').innerHTML=chartContent;return;}
    var fgValue=fg&&measuredNumber(fg.value)&&fg.value>=0&&fg.value<=100?fg.value:null;
    var sentiment='<div class="sentiment-layout"><div class="sentiment-ring" style="--sentiment:'+(fgValue==null?0:fgValue)+'%" aria-hidden="true"><div class="sentiment-center"><b>'+(fgValue==null?'—':fgValue)+'</b><small>OUT OF 100</small></div></div><div class="sentiment-copy"><b>'+(fgValue==null?'Unavailable':esc(fg.label||'Fear & Greed'))+'</b><p>'+(fgValue==null?'Waiting for a measured sentiment reading.':'Crypto Fear &amp; Greed: '+fgValue+'/100. A sentiment reading, not a direction forecast.')+'</p></div></div>';
    var cs=d.classSkill||{};
    var evidence=['crypto','stock'].map(function(key){
      var proven=cs[key]&&cs[key].proven===true;
      return '<div class="evidence-status-row"><span>'+(key==='crypto'?'Crypto':'US equities')+'</span><b>'+(proven?'Class evidence passed':'Direction withheld')+'</b></div>';
    }).join('');
    var rt=d.retrospective,patterns=rt&&rt.patterns||[];
    var total=patterns.reduce(function(n,x){return n+(measuredNumber(x.n)?x.n:0);},0);
    var caught=patterns.reduce(function(n,x){return n+(x.cause==='caught'&&measuredNumber(x.n)?x.n:0);},0);
    var missed=total-caught;
    var retrospective=total?'<div class="dashboard-number">'+missed.toLocaleString('en-US')+' <small>/ '+total.toLocaleString('en-US')+' missed</small></div><div class="coverage-track misses" aria-hidden="true"><i style="width:'+(missed/total*100)+'%"></i></div><p class="insight-caption">'+(missed/total*100).toFixed(1)+'% of audited large moves were not called before the move.</p>':'<div class="dashboard-number">—</div><p class="insight-caption">No completed retrospective is available yet.</p>';
    var a=d.adaptiveResearch;
    var hasResearch=a&&measuredNumber(a.freshForecasts)&&measuredNumber(a.assetHorizons)&&a.assetHorizons>0;
    var research=hasResearch?'<div class="dashboard-number">'+a.freshForecasts.toLocaleString('en-US')+' <small>/ '+a.assetHorizons.toLocaleString('en-US')+' fresh</small></div><div class="coverage-track" aria-hidden="true"><i style="width:'+Math.min(100,a.freshForecasts/a.assetHorizons*100)+'%"></i></div><p class="insight-caption">Asset/horizon pairs with usable inputs at the last research run. '+(a.status==='stale'?'This research run is stale.':'Shadow evaluation; no live trade vote.')+'</p>':'<div class="dashboard-number">—</div><p class="insight-caption">Research coverage is unavailable. No readiness value is inferred.</p>';
    // Per-asset learning. The headline is the mean shrinkage weight: the share
    // of each asset's own fitted coefficients that survived pooling with its
    // class. That, not an accuracy, is what this model can establish -- whether
    // the evidence supports per-asset models at all. Low is a measurement, not
    // a failure, and never a call: this lane is actionable:false by construction.
    var hr=d.hierarchicalResearch;
    var hrPrediction=hr&&hr.prediction&&(hr.prediction['crypto|1']||hr.prediction['stock|1']);
    var perAsset='';
    var hrShrinkage=hrPrediction&&hrPrediction.shrinkage;
    if(hrShrinkage&&measuredNumber(hrShrinkage.atFinalRefit)){
      var earned=Math.max(0,Math.min(1,hrShrinkage.atFinalRefit));
      var pooledPct=(100-earned*100);
      perAsset='<div class="evidence-status-row"><span>Own coefficients earned</span><b>'+(earned*100).toFixed(0)+'%</b></div>'
        +'<p class="insight-caption">'+pooledPct.toFixed(0)+'% of the average asset model is pooled with its class, because its own history does not support differing by more than sampling noise. Shadow research; no live vote.</p>';
    } else if(hr&&hr.status){
      perAsset='<p class="insight-caption">Per-asset regression research is '+(hr.status==='awaiting-first-run'?'awaiting its first run':hr.status)+'. No value is inferred.</p>';
    }
    var quality=hr&&hr.dataQuality;
    if(quality&&Array.isArray(quality.assets)){
      perAsset+='<details class="research-note"><summary>Tracked data checks · '+quality.needsAttention+' / '+quality.assets.length+' need review</summary>'
        +'<p class="insight-caption">Daily archive as of '+esc(quality.asOf)+'. Coverage does not establish prediction accuracy.</p>'
        +quality.assets.map(function(asset){return '<p class="insight-caption"><b>'+esc(asset.symbol)+'</b>: '+esc((asset.issues||[]).join('; ')||'Coverage checks passed')+'.</p>';}).join('')+'</details>';
    }
    $('dashboardInsights').innerHTML=
      '<article class="insight-card"><div class="insight-head"><h3>Market movement</h3><span class="subtle-chip">OBSERVED · 24H</span></div><p class="insight-caption">Major reference markets · SPY uses its daily change</p><div id="marketMovement">'+chartContent+'</div></article>'
      +'<article class="insight-card"><div class="insight-head"><h3>Market sentiment</h3><span class="subtle-chip">CONTEXT</span></div>'+sentiment+'<div class="context-stat"><span>BTC dominance</span><b>'+(measuredNumber(g.btc_dominance)?g.btc_dominance.toFixed(1)+'%':'—')+'</b></div><div class="context-stat"><span>VIX</span><b>'+(o.vix&&measuredNumber(o.vix.price)?o.vix.price.toFixed(2):'—')+' <span class="'+pctCls(o.vix&&o.vix.chg24h)+'">'+(o.vix?fmtPct(o.vix.chg24h)+' 1d':'')+'</span></b></div></article>'
      +renderMarketTrend(d.marketTrend)
      +'<div class="dashboard-bottom"><article class="insight-card"><div class="insight-head"><h3>Direction evidence</h3><span class="subtle-chip">LIVE MODEL</span></div>'+evidence+'<p class="insight-caption">Each current setup must also pass its own evidence gate.</p><a class="card-link" href="#screens">Explore the screens ↗</a></article>'
      +'<article class="insight-card"><div class="insight-head"><h3>What the model missed</h3></div>'+retrospective+'<a class="card-link" href="#learning">Review the retrospective ↗</a></article>'
      +'<article class="insight-card"><div class="insight-head"><h3>Learning coverage</h3><span class="subtle-chip">SHADOW</span></div>'+research+perAsset+'<a class="card-link" href="#research">Open research &amp; evidence ↗</a></article></div>';
  }

  function fgTone(v){ if(v==null) return 'flat'; if(v<=25) return 'down'; if(v>=65) return 'up'; return 'amber-t'; }

  function renderOverview(o){
    if(!o) return;
    var g=o.global||{}, fg=o.fear_greed;
    var html='';
    html+=tile('BTC / USD', o.btc?fmtPrice(o.btc.price):'—', o.btc?'<span class="'+pctCls(o.btc.chg24h)+'">'+fmtPct(o.btc.chg24h)+' 24h</span>':'');
    html+=tile('ETH / USD', o.eth?fmtPrice(o.eth.price):'—', o.eth?'<span class="'+pctCls(o.eth.chg24h)+'">'+fmtPct(o.eth.chg24h)+' 24h</span>':'');
    html+=tile('TOTAL CRYPTO MCAP', fmtBig(g.total_mcap), g.mcap_chg24h!=null?'<span class="'+pctCls(g.mcap_chg24h)+'">'+fmtPct(g.mcap_chg24h)+' 24h</span>':'');
    html+=tile('SPY', o.spy?fmtPrice(o.spy.price):'—', o.spy?'<span class="'+pctCls(o.spy.chg24h)+'">'+fmtPct(o.spy.chg24h)+' 1d</span>':'');
    $('overview').innerHTML=html;
  }

  function renderMarketContext(d){
    var el=$('marketContext');
    if(!el) return;
    var ctx=d&&d.marketContext;
    function ctxPanel(meta,body){
      return panelStart({id:'marketContext', tone:'learn', open:false,
        eyebrow:'MARKET CYCLE &middot; <b>SHADOW RESEARCH</b>',
        title:'Context being tested, not assumed', meta:meta})
        +'<div class="track-record">'+body+'</div>'+PANEL_END;
    }
    if(!ctx||!ctx.metrics||!Object.keys(ctx.metrics).length){
      el.innerHTML=ctxPanel('WARMING UP','<div class="tr-empty">No point-in-time cycle context has been archived yet. No cycle value is inferred or substituted while the daily history warms up.</div>');
      wirePanels(el);
      return;
    }
    var labels={btc_mvrv:'BTC MVRV',btc_mayer_multiple:'Mayer / 200DMA',altcoin_season_index:'Altcoin breadth',btc_dominance_pct:'BTC dominance'};
    var order=['btc_mvrv','btc_mayer_multiple','altcoin_season_index','btc_dominance_pct'];
    var rows=order.filter(function(key){return ctx.metrics[key];}).map(function(key){
      var x=ctx.metrics[key];
      var value=(key==='altcoin_season_index'?Number(x.value).toFixed(0)+'/100':key==='btc_dominance_pct'?Number(x.value).toFixed(1)+'%':Number(x.value).toFixed(3));
      var percentile=x.percentile!=null&&isFinite(x.percentile)&&x.trainingN>=30?Math.round(x.percentile*100)+'th prior-history percentile':'percentile warming up';
      var freshness=x.fresh?'<span class="up">fresh</span>':'<span class="down">stale — ignored</span>';
      return '<div class="tr-row">'
        +'<span class="tr-asset"><span class="sym">'+esc(labels[key]||key)+'</span></span>'
        +'<span class="tr-price">'+value+'</span>'
        +'<span class="tr-range-wrap">'+esc(percentile)+'</span>'
        +'<span class="tr-class">'+freshness+'</span>'
        +'<span class="tr-samples">as of '+esc(x.date)+'</span>'
        +'</div>';
    }).join('');
    var fresh=order.filter(function(k){return ctx.metrics[k]&&ctx.metrics[k].fresh;}).length;
    var tracked=order.filter(function(k){return ctx.metrics[k];}).length;
    el.innerHTML=ctxPanel('<b>'+fresh+'</b> / '+tracked+' FRESH &middot; NO LIVE VOTE',
      '<div class="tr-empty">MVRV is the distinct on-chain valuation candidate; Mayer is its transparent moving-average control. Altcoin breadth and dominance are rotation context only. These values have <b>no live vote</b> unless a family-corrected, non-overlapping, after-cost test later confirms them on data recorded after discovery.</div><div class="tr-list">'+rows+'</div>');
    wirePanels(el);
  }

  // Range context (scripts/range-context.mjs, docs/RANGE_CONTEXT.md): how the
  // always-tracked coins traded over the last seven completed UTC days, from
  // CoinMarketCap cross-exchange candles. Descriptive only -- no direction, no
  // call, no forecast input. The live column repeats the hourly model's own
  // consolidation inputs with their source and build time, so a reader can see
  // how close each flag sits to its cut-offs. Every value may be null and then
  // renders as a dash; an absent or failed section renders as unavailable
  // instead of disappearing, and an unavailable row shows none of its numbers.
  var closeChoice='', closeAssets=[];
  function renderCloseAsset(a) {
    var ok=Number.isFinite;
    function pct(v){return ok(v)?fmtPct(v,2):'—';}
    function pp(v){return ok(v)?(v>0?'+':'')+v.toFixed(2)+' pp':'—';}
    function hour(v){return String(v).padStart(2,'0')+':00';}
    var position=ok(a.position)?'<div class="cs-bar"><i style="left:'+Math.max(0,Math.min(100,a.position))+'%"></i></div>'
      +'<div class="cs-between"><span>Daily low</span><b>Closed '+a.position.toFixed(1)+'% up the range</b><span>High</span></div>':'';
    return '<div class="cs-head"><div><b>'+esc(a.symbol)+' · '+(ok(a.close)?fmtPrice(a.close):'Close unavailable')+'</b><br>'+esc(a.market)+'</div><div>'+position+'</div></div>'
      +'<div class="cs-grid">'+a.periods.map(function(p){
        var h=p.history, l=p.live, s=l&&l.stats, m=p.monitor;
        var clock=!ok(h.hour)?'Not tested · too little early history':h.hour===0?'Midnight also led in 2023–24':
          hour(h.hour)+' UTC · did not pass<br>Range accuracy vs midnight '+pp(h.gain)
          +(m&&ok(m.gain)?'<br>Latest '+esc(m.n)+' paired days '+pp(m.gain):'');
        var range=l&&ok(l.low)&&ok(l.high)&&ok(a.close)
          ?'<strong>'+pct(l.low)+' to '+pct(l.high)+'</strong><div>'+fmtPrice(a.close*(1+l.low/100))+' to '+fmtPrice(a.close*(1+l.high/100))+'</div>'
            +'<p>'+esc(l.count)+' completed windows. '+(l.n?'Both levels reached in '+esc(l.both)+' of '+esc(l.n)+' recent windows.':'')+'</p>'
          :'<p>Current range unavailable</p>';
        var result=a.market!=='Binance spot'||a.symbol==='HYPE'?'Price study only':!s?'Rolling sample unavailable':
          s.events<30?'Only '+esc(s.events)+' near-low closes · estimate withheld':
          '<strong>'+pct(s.ev)+'</strong><div>All entries '+pct(s.base)+' · '+esc(s.baseN)+' dates</div>'
          +'<p>'+(ok(s.margin)?'Approx. 95% interval '+pct(s.ev-s.margin)+' to '+pct(s.ev+s.margin)+'<br>':'Interval unavailable<br>')
          +esc(s.events)+' near-low closes · '+esc(s.separate)+' non-overlapping · '+(ok(s.hit)?s.hit.toFixed(1)+'% positive':'')+'<br>Entries through '+esc(s.through)+'</p>';
        return '<article><h3>'+esc(h.days)+(h.days===1?' day':' days')+'</h3>'+range
          +'<h4>Net expectancy · trailing year</h4>'+result
          +'<h4>Closing hour study · 2025–26</h4><p>'+clock+'</p>'
          +'<p>Midnight range accuracy '+(ok(h.utc)?h.utc.toFixed(1)+'%':'—')+' · '+esc(h.n)+' days<br>Mean endpoint error '+pp(h.mae)+'</p>'
          +(ok(h.events)?'<p>Near-low net '+(h.events>=30?pct(h.ev)+' vs '+pct(h.base)+' for all entries. At double costs '+pct(h.stress)+'.':'withheld.')+' '+esc(h.events)+' cases.</p>':'')
          +'</article>';
      }).join('')+'</div>';
  }
  document.addEventListener('change',function(e){
    if(e.target.id!=='close-coin')return;
    var a=closeAssets.find(function(x){return x.symbol===e.target.value;});
    if(a&&$('close-detail')){closeChoice=a.symbol;$('close-detail').innerHTML=renderCloseAsset(a);}
  });
  function renderCloseStudy(study) {
    if(!study||study.version!==1||!Array.isArray(study.assets))return '';
    closeAssets=study.assets.filter(function(a){return a&&typeof a.symbol==='string'&&Array.isArray(a.periods)
      &&a.periods.length===3&&a.periods.every(function(p){return p&&p.history;});});
    if(!closeAssets.length)return '';
    var current=closeAssets.find(function(a){return a.symbol===(closeChoice||emPick.coin);})||closeAssets[0];
    var stale=Date.parse(study.day)<Math.floor(Date.now()/86400000)*86400000;
    return panelStart({id:'closeStudy',tone:'timing',open:false,eyebrow:'MIDNIGHT RESEARCH · 1 / 3 / 7 DAYS',
      title:'Coin ranges and near-low returns',meta:closeAssets.length+' coins · 1, 3 and 7 days'})
      +'<div class="cs-controls"><label>Coin <select id="close-coin">'+closeAssets.map(function(a){
        return '<option'+(a===current?' selected':'')+'>'+esc(a.symbol)+'</option>';}).join('')+'</select></label>'
      +'<span>'+(stale?'Older snapshot · ':'')+esc(study.day)+' · 00:00 UTC</span></div>'
      +'<p class="rc-caption">Typical movement from midnight UTC over the last 60 completed windows. The hourly calculator above adjusts for current volatility. These daily medians have no implied order. No alternate close passed the reliability checks. A close in the bottom fifth of the day’s range did not reliably predict a profitable rebound.</p>'
      +'<div id="close-detail" aria-live="polite">'+renderCloseAsset(current)+'</div>'
      +'<details class="rc-method"><summary>How the comparison works</summary>'
      +'<p>Each midnight we project from that close using the last 60 completed windows per horizon, requiring 45. The joint count checks each earlier projection against its own next window over the last 90 available daily starts. It does not tell you which level came first.</p>'
      +'<p>Net expectancy averages percentage returns from buying one hour after a near-low close and exiting 1, 3 or 7 days later, less an assumed 0.20% round trip. All entries use the same timing on every eligible day. Each sample covers up to 365 matured dates. Multi-day windows overlap. The approximate interval groups observations into 28-day blocks and requires 10 active blocks. This is hypothetical, not a trading signal.</p>'
      +'<p>We compared 24 UTC hours per coin and period. 24 coins had enough days in 2023–24 to select an hour. We checked those choices from January 2025 through December 18, 2026. A change needed lower errors in both years, a gain of at least two percentage points and statistical support after multiple comparisons. Recent results are a separate rolling check and can overlap the study.</p>'
      +'<p>Range accuracy measures the reduction in mean absolute error against expecting zero movement, not the percentage of correct calls. The hour comparison uses paired dates and each hour’s own future window. pp means percentage points. The fixed December 2026 coin list reflects survivors. The historical HYPE and PIEVERSE tests used perpetuals. Today’s ranges use Binance spot for HYPE and KuCoin spot for PIEVERSE. LEO uses Bitfinex USD. These three have no profit estimate.</p></details>'+PANEL_END;
  }
  function renderRangeContextPanel(rc){
    var RC_ORDER=['Choppy','Tight','Wide','Normal'];
    var RC_CUT={'7d change':'7-day change','OBV slope':'volume tilt'};
    var RC_DAYS=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    function ok(v){return typeof v==='number'&&isFinite(v);}
    function ord(x){var r=Math.round(x),v=r%100;return r+(v>=11&&v<=13?'th':({1:'st',2:'nd',3:'rd'})[r%10]||'th');}
    function times(v){return ok(v)?v.toFixed(2)+'×':'—';}
    function day(s){return typeof s==='string'&&/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(s)?s.slice(0,10):'—';}
    function when(s){var t=Date.parse(s);return isFinite(t)?new Date(t).toISOString().slice(0,10)+' '+utcStamp(new Date(t)):'—';}
    var assets=rc&&Array.isArray(rc.assets)?rc.assets.filter(function(a){return a&&typeof a.symbol==='string';}):[];
    var markets=rc&&Array.isArray(rc.markets)?rc.markets.filter(function(m){return m&&typeof m.provider==='string';}):[];
    var counts={},stale=0,missing=0,readout=null;
    var rows=assets.map(function(a){
      var status=a.status==='available'||a.status==='stale'?a.status:'unavailable';
      var labelled=status!=='unavailable'&&RC_ORDER.indexOf(a.state)!==-1;
      if(!labelled){missing++;}
      else{counts[a.state]=(counts[a.state]||0)+1;if(status==='stale')stale++;if(day(a.asOf)!=='—'&&(!readout||day(a.asOf)>readout))readout=day(a.asOf);}
      var state=labelled?'<b class="rc-state-label">'+esc(a.state)+'</b>'
        +(status==='stale'?'<small class="amber-t">stale · '+esc(day(a.asOf))+'</small>':'')
        :'<span class="amber-t">Unavailable</span><small>no label inferred</small>';
      var lv=a.live,live;
      if(!lv||typeof lv!=='object'){live='<span class="flat">Live model inputs unavailable</span>';}
      else{
        var near=(Array.isArray(lv.nearCutoffs)?lv.nearCutoffs:[]).map(function(k){return RC_CUT[k]||String(k);});
        var flag=lv.vote===1?'Consolidation flag: volume tilted to up-close days'
          :lv.vote===-1?'Consolidation flag: volume tilted to down-close days'
          :ok(lv.change7d)&&ok(lv.obvSlope)?'No consolidation flag':'Consolidation inputs incomplete';
        live='<details class="rc-live"><summary>'+flag+'</summary>'
          +'<small>7-day change '+(ok(lv.change7d)?fmtPct(lv.change7d,2):'—')+' (flag needs under 5% in either direction) · volume tilt '
          +(ok(lv.obvSlope)?(lv.obvSlope>0?'+':'')+lv.obvSlope.toFixed(2):'—')+' (flag needs beyond ±0.5)</small>'
          +'<small>'+esc(lv.historySource||'source not stated')+' · built '+esc(when(lv.asOf))+'</small>'
          +(labelled?'<small>Daily candles through '+esc(day(a.asOf))+'</small>':'')+'</details>'
          +(near.length?'<small class="amber-t rc-alert" data-rc-near>Near cut-off: '+esc(near.join(', '))+'</small>':'');
      }
      return '<tr data-rc="'+esc(a.symbol)+'" data-rc-state="'+(labelled?esc(a.state):'unavailable')+'" data-rc-status="'+status+'">'
        +'<th class="rc-ticker" scope="row">'+esc(a.symbol)+'</th>'
        +'<td class="rc-state-cell" data-label="Range state">'+state+'</td>'
        +'<td data-label="Closing moves"><span>'+(labelled&&ok(a.closeVolPercentile)?ord(a.closeVolPercentile)+' percentile':'—')+'</span></td>'
        +'<td data-label="Daily swing"><span>'+(labelled&&ok(a.rangeRatio)?times(a.rangeRatio)+' typical':'—')+'</span></td>'
        +'<td data-label="Weekday volume"><span>'+(labelled?times(a.volumeRatio):'—')+'</span></td>'
        +'<td class="mt-wide rc-live-cell" data-label="Live model flag">'+live+'</td></tr>';
    }).join('');
    var meta=RC_ORDER.filter(function(k){return counts[k];}).map(function(k){return '<b>'+counts[k]+'</b> '+k.toUpperCase();});
    if(stale) meta.push('<span class="amber-t">'+stale+' STALE</span>');
    if(missing) meta.push('<span class="amber-t">'+missing+' UNAVAILABLE</span>');
    if(!assets.length) meta.push('<span class="amber-t">UNAVAILABLE</span>');
    if(readout) meta.push('READOUT '+esc(readout));
    var mRows=markets.map(function(m){
      var status=m.status==='available'||m.status==='stale'?m.status:'unavailable';
      if(status==='unavailable') return '<tr data-rc-market="'+esc(m.provider)+'" data-rc-status="unavailable"><th scope="row">'+esc(m.provider)+'</th><td class="mt-wide" data-label="Status" colspan="6"><span class="amber-t">Unavailable this build</span></td></tr>';
      var other=[];
      if(ok(m.derivativesVolume24h)) other.push('Derivatives turnover '+fmtBig(m.derivativesVolume24h));
      if(ok(m.dexVolume24h)) other.push('DEX spot volume '+fmtBig(m.dexVolume24h)+', completed UTC day');
      return '<tr data-rc-market="'+esc(m.provider)+'" data-rc-status="'+status+'"><th scope="row">'+esc(m.provider)+'</th>'
        +'<td data-label="24h spot volume"><span>'+(ok(m.volume24h)?fmtBig(m.volume24h):'—')+'</span></td>'
        +'<td data-label="vs previous 24h"><span>'+(ok(m.volumeChangePct)?fmtPct(m.volumeChangePct,1):'—')+'</span></td>'
        +'<td data-label="Market cap"><span>'+(ok(m.marketCap)?fmtBig(m.marketCap):'—')+'</span></td>'
        +'<td data-label="BTC share"><span>'+(ok(m.btcDominance)?m.btcDominance.toFixed(1)+'%':'—')+'</span></td>'
        +'<td class="mt-wide" data-label="Separate coverage"><span>'+(other.length?esc(other.join(' · ')):'—')+'</span></td>'
        +'<td data-label="As of"><span>'+esc(m.provider==='DefiLlama'?day(m.asOf):when(m.asOf))+(status==='stale'?'<small class="amber-t">stale</small>':'')+'</span></td></tr>';
    }).join('');
    // Only the three broad-market estimates share this zero-based scale.
    var spot=markets.filter(function(m){return ['CoinMarketCap','CoinGecko','CoinPaprika'].indexOf(m.provider)!==-1;});
    function hasSpot(m){return (m.status==='available'||m.status==='stale')&&ok(m.volume24h)&&m.volume24h>=0;}
    var largest=spot.reduce(function(max,m){return hasSpot(m)?Math.max(max,m.volume24h):max;},0);
    var quotes=spot.map(function(m){
      var valid=hasSpot(m),width=valid&&largest>0?100*m.volume24h/largest:0;
      return '<li class="rc-quote" data-rc-quote="'+esc(m.provider)+'"><span>'+esc(m.provider)
        +(m.status==='stale'?'<small>stale</small>':'')+'</span><span class="rc-track" aria-hidden="true"><i style="--rc-width:'+width.toFixed(2)+'%"></i></span>'
        +(valid?'<strong>'+fmtBig(m.volume24h)+'</strong>':'<strong class="rc-missing">Unavailable</strong>')+'</li>';
    }).join('');
    var w=rc&&rc.weekday,wt=w?Date.parse(w.asOf):NaN,weekday;
    if(w&&ok(w.volume24h)&&ok(w.medianVolume)&&w.medianVolume>0&&ok(w.ratio)&&w.samples===4&&isFinite(wt)){
      var dn=RC_DAYS[new Date(wt).getUTCDay()];
      var delta=(w.ratio-1)*100;
      var change=Math.abs(delta)<0.05?'At the median':Math.abs(delta).toFixed(1)+'% '+(delta>0?'above':'below')+' median';
      weekday='<span class="rc-change">'+change+'</span><p class="rc-caption"><b>'+fmtBig(w.volume24h)+'</b> at '+esc(when(w.asOf))+' ('+dn+'). '
        +w.ratio.toFixed(2)+'× the median of the previous '+w.samples+' '+dn+'s at this hour ('+fmtBig(w.medianVolume)+').</p>';
    } else {
      weekday='<p class="rc-caption">Same-weekday volume comparison unavailable'+(w&&ok(w.samples)?'. It needs 4 earlier readings at this hour and found '+w.samples:'')+'.</p>';
    }
    return panelStart({id:'rangeContext',tone:'timing',open:false,
        eyebrow:'CROSS-EXCHANGE DATA',title:'Market volume and coin ranges',meta:meta.join(' &middot; ')})
      +'<div class="rc-market-grid"><section aria-labelledby="rc-market-title"><h3 class="rc-section-title" id="rc-market-title">24-hour market volume</h3>'
      +'<p class="rc-caption">Coverage overlaps. Provider estimates are never added together.</p>'
      +(quotes?'<ul class="rc-quotes">'+quotes+'</ul>':'<p class="rc-caption">Broad-market estimates unavailable.</p>')+'</section>'
      +'<section class="rc-baseline" data-rc-weekday aria-labelledby="rc-week-title"><h3 class="rc-section-title" id="rc-week-title">CoinMarketCap weekday comparison</h3>'+weekday+'</section></div>'
      +(markets.length?'<details class="rc-extra"><summary>Provider details, derivatives and DEX volume</summary><div class="mt-table-wrap"><table class="mt-table rc-markets" aria-label="Market coverage and provider timestamps"><thead><tr><th scope="col">Provider</th><th scope="col">24h spot volume</th><th scope="col">vs previous 24h</th><th scope="col">Market cap</th><th scope="col">BTC share</th><th scope="col">Separate coverage</th><th scope="col">As of</th></tr></thead><tbody>'+mRows+'</tbody></table></div></details>'
        :'<div class="tr-empty" data-rc-markets-empty>Provider totals are unavailable in this build.</div>')
      +'<h3 class="rc-section-title rc-asset-heading">Seven-day coin ranges</h3>'
      +'<p class="rc-caption">Completed UTC days from CoinMarketCap'+(readout?' through '+esc(readout):'')+'. A 1.00× reading matches the coin’s own baseline.</p>'
      +(assets.length?'<div class="mt-table-wrap"><table class="mt-table rc-table" aria-label="Seven-day coin ranges and live model flags"><thead><tr><th scope="col">Asset</th><th scope="col">Range state</th><th scope="col">Closing volatility</th><th scope="col">Daily swing</th><th scope="col">Weekday volume</th><th scope="col">Live model flag</th></tr></thead><tbody>'+rows+'</tbody></table></div>'
        :'<div class="tr-empty" data-rc-empty>Range context is unavailable in this build'+(rc&&rc.asOf?' ('+esc(when(rc.asOf))+')':'')+'.</div>')
      +'<details class="rc-method"><summary>How to read the ranges and volume tilt</summary>'
      +'<p>These labels describe the past week and carry no weight in any forecast. Closing volatility ranks seven daily moves against the coin’s own history. A reading at or below the 25th percentile counts as quiet. Daily swing compares the week’s average high-to-low range with its usual range over the preceding 357 days.</p>'
      +'<p><b>Choppy</b> combines quiet closes with swings at least 1.20× typical. <b>Tight</b> combines quiet closes with swings at most 0.80× typical. <b>Wide</b> marks swings of at least 1.20× when closes exceed the quiet threshold. <b>Normal</b> covers the remaining combinations. Weekday volume compares each day with its eight preceding matching weekdays and takes the median of those seven ratios.</p>'
      +'<p>The live model uses its own price history and build time. Its consolidation flag requires a quiet-price test, an absolute seven-day change below 5% and a volume tilt beyond ±0.5. The tilt measures whether volume favored up-close or down-close days. A near cut-off is within 0.5 percentage points of the price limit or 0.10 of the tilt limit.</p></details>'
      +PANEL_END;
  }

  // Expected move (scripts/expected-move.mjs, lab E064): the prices each coin
  // reaches about 1 day in 2, 5 and 20, and the chance it reaches a price the
  // reader types. Size only: the two sides are computed separately and neither
  // is a call. Numbers older than three hours are shown as stale and the
  // calculator is switched off rather than answer from an old price.
  var EM_STALE_MS=3*36e5,emExpiryTimer;
  var emPick={coin:'',price:''};
  function emZ(curve,p){ return curve[Math.round(100*(1-p))-1]; }
  function emChance(dist,curve){
    if(!isFinite(dist)) return NaN;
    if(!(dist>0)) return 1;
    if(dist<=curve[0]) return 1-0.01*dist/curve[0];
    if(dist>=curve[98]) return 0.01*curve[98]/dist;
    var i=0; while(dist>curve[i+1]) i++;
    return 1-((i+1)/100+(dist-curve[i])/((curve[i+1]-curve[i])||1)/100);
  }
  function emPrice(v){
    if(!num(v)) return '—';
    if(v>=1000) return Math.round(v).toLocaleString('en-US');
    if(v>=100) return v.toFixed(1);
    if(v>=10) return v.toFixed(2);
    if(v>=1) return v.toFixed(3);
    return v.toPrecision(4);
  }
  function emSay(p){ var r=Math.round(100*p); return p<0.01?'under 1%':r>=99?'about 99%':r+'%'; }
  function emStale(c){
    var age=Date.now()-Date.parse(c.asOf);
    return !num(age)||age<0||age>=EM_STALE_MS||Date.parse(c.asOf)%36e5!==0;
  }
  function emCurves(pair){
    return pair&&['high','low'].every(function(key){
      var a=pair[key];
      return Array.isArray(a)&&a.length===99&&a.every(function(x,i){return num(x)&&x>=0&&(!i||x>=a[i-1]);});
    });
  }
  function emStamp(c,h){
    return new Date(Date.parse(c.asOf)+h*36e5).toISOString().slice(5,16).replace('T',' ')+' UTC';
  }
  function emAnswer(em){
    var c=em&&em.bySymbol&&em.bySymbol[emPick.coin],raw=String(emPick.price).trim().replace(/^[$]/,'');
    var want=/^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)?(?:[.][0-9]+)?$/.test(raw)?Number(raw.replace(/,/g,'')):NaN;
    if(!c||!num(c.ref)||c.ref<=0||!num(c.scale24)||c.scale24<=0||!em.curves||!emCurves(em.curves['24'])) return 'Only the daily study is available for this coin.';
    if(emStale(c)) return 'This reading is too old or its timestamp is invalid. Check again after the next update.';
    var start=emStamp(c,0);
    if(!String(emPick.price).trim()) return 'Type a price to compare with the '+esc(emPick.coin)+' hourly close of $'+emPrice(c.ref)+' at '+start+'.';
    if(!num(want)||!(want>0)) return 'Please type a price above zero. Use a decimal point and optional thousands commas.';
    if(want===c.ref) return 'That matches the '+esc(emPick.coin)+' hourly close at '+start+'.';
    var gap=want/c.ref-1,side=gap>0?'high':'low',d=Math.abs(Math.log(want/c.ref));
    if(!num(d)||!num(gap*100))return 'Price outside the measured range.';
    var c24=emChance(d/c.scale24,em.curves['24'][side]),c4=num(c.scale4)&&c.scale4>0&&emCurves(em.curves['4'])?emChance(d/c.scale4,em.curves['4'][side]):null;
    if(!num(c24))return 'Price outside the measured range.';
    if(!num(c4)||c4>c24)c4=null;
    var dist=Math.abs(gap)<0.0005?'less than 0.05%':Math.abs(gap*100).toFixed(1)+'%';
    return '<b>'+esc(emPick.coin)+' at $'+esc(raw)+'</b> is '+dist+' '+(gap>0?'above':'below')+' the last hourly close ($'+emPrice(c.ref)+' at '+start+'). '
      +'Estimated chance of a touch from that close is '+(c4==null?'':'<b data-em-c4>'+emSay(c4)+'</b> within 4 hours (by '+emStamp(c,4)+'), ')+'<b data-em-c24>'+emSay(c24)+'</b> within 24 hours (by '+emStamp(c,24)+').';
  }
  function renderExpectedMovePanel(em,study){
    var coins=em&&Array.isArray(em.coins)&&em.curves&&emCurves(em.curves['24'])&&em.bySymbol?em.coins.filter(function(s){var c=em.bySymbol[s];return c&&typeof s==='string'&&num(c.ref)&&c.ref>0&&num(c.scale24)&&c.scale24>0&&num(Date.parse(c.asOf))&&Date.parse(c.asOf)%36e5===0&&Date.parse(c.asOf)<=Date.now();}):[];
    var head={id:'expectedMove',tone:'timing',open:true,eyebrow:'HOURLY ESTIMATES &middot; <b>4 / 24 HOURS</b>',title:'How far is each coin likely to move?'};
    if(!coins.length){ head.meta='<span class="amber-t">UNAVAILABLE</span>'; return panelStart(head)+'<div class="tr-empty" data-em-empty>Price levels are unavailable in this update.</div>'+PANEL_END; }
    var newest=Math.max.apply(null,coins.map(function(s){return Date.parse(em.bySymbol[s].asOf);})),stale=0;
    function pair(c,scale,curve,p){
      if(!num(scale)||scale<=0||!emCurves(curve)) return '—';
      var lo=Math.exp(-emZ(curve.low,p)*scale),hi=Math.exp(emZ(curve.high,p)*scale);
      return '<span class="em-lo">'+emPrice(c.ref*lo)+'</span> to <span class="em-hi">'+emPrice(c.ref*hi)+'</span><small>'+fmtPct(100*(lo-1))+' / '+fmtPct(100*(hi-1))+'</small>';
    }
    var choices=coins.slice();
    if(study&&Array.isArray(study.assets)) study.assets.forEach(function(a){
      if(a&&typeof a.symbol==='string'&&choices.indexOf(a.symbol)<0) choices.push(a.symbol);
    });
    if(choices.indexOf(emPick.coin)<0) emPick={coin:coins.indexOf('XLM')>=0?'XLM':coins[0],price:''};
    var rows=coins.map(function(s){
      var c=em.bySymbol[s],old=emStale(c),dy=c.day; if(old) stale++;
      var today=dy&&!old&&Date.parse(c.asOf)>Math.floor(Date.now()/86400000)*86400000&&num(dy.open)&&dy.open>0&&num(dy.low)&&num(dy.high)?fmtPct(100*(dy.low/dy.open-1))+' / '+fmtPct(100*(dy.high/dy.open-1)):'—';
      return '<tr data-em="'+esc(s)+'"'+(s===emPick.coin?' data-em-current':'')+'><th scope="row">'+esc(s)+'<small'+(old?' class="amber-t"':'')+'>'+(old?'stale &middot; ':'')+emPrice(c.ref)+' at '+utcStamp(new Date(c.asOf))+'</small></th>'
        +'<td data-label="Half of days" data-em-cell="24-50"><span>'+pair(c,c.scale24,em.curves['24'],0.5)+'</span></td>'
        +'<td data-label="1 day in 5" data-em-cell="24-20"><span>'+pair(c,c.scale24,em.curves['24'],0.2)+'</span></td>'
        +'<td data-label="1 day in 20" data-em-cell="24-5"><span>'+pair(c,c.scale24,em.curves['24'],0.05)+'</span></td>'
        +'<td data-label="Next 4 hours, 1 in 5" data-em-cell="4-20"><span>'+pair(c,c.scale4,em.curves['4'],0.2)+'</span></td>'
        +'<td class="em-day" data-label="Since 00:00 UTC"><span>'+today+'</span></td></tr>';
    }).join('');

    var r=em.evidence&&em.evidence.rates&&em.evidence.rates['24'],lo=em.evidence&&em.evidence.min&&em.evidence.min['24'],hi=em.evidence&&em.evidence.max&&em.evidence.max['24'];
    var pct=function(v){return num(v)?Math.round(100*v)+'%':'n/a';};
    head.meta='<b>'+coins.length+'</b> COINS &middot; AS OF '+utcStamp(new Date(newest))+(stale?' &middot; <span class="amber-t">'+stale+' STALE</span>':'')+(Array.isArray(em.missing)&&em.missing.length?' &middot; <span class="amber-t">NO DATA: '+esc(em.missing.join(', '))+'</span>':'');
    return panelStart(head)
      +'<div class="em-ask"><label for="emCoin">Chance of reaching a price</label><span class="em-fields"><select id="emCoin" aria-label="Coin">'+choices.map(function(s){return '<option value="'+esc(s)+'"'+(s===emPick.coin?' selected':'')+'>'+esc(s)+(coins.indexOf(s)<0?' · daily only':'')+'</option>';}).join('')+'</select>'
      +'<label for="emPrice">Target in USD</label><input id="emPrice" type="text" inputmode="decimal" autocomplete="off" placeholder="Price in dollars" aria-label="Price in dollars" value="'+esc(emPick.price)+'"></span>'
      +'<p class="rc-caption em-answer" id="emAnswer" role="status" aria-live="polite">'+emAnswer(em)+'</p></div>'
      +'<p class="rc-caption">Each pair is a lower and an upper price. &ldquo;1 day in 5&rdquo; means the coin trades that far down about 1 day in 5, and that far up about 1 day in 5, within 24 hours of the time shown.</p>'
      +'<div class="em-switch"><input type="checkbox" id="em-all"><label for="em-all">Compare all hourly ranges</label>'+(study?'<a href="#panel-closeStudy">Daily ranges and net returns</a>':'')+'</div>'
      +'<div class="mt-table-wrap"><table class="mt-table em-table" aria-label="Expected move by coin"><thead><tr><th scope="col">Coin</th><th scope="col">Reached on half of days</th><th scope="col">1 day in 5</th><th scope="col">1 day in 20</th><th scope="col">Next 4 hours, 1 in 5</th><th scope="col">Low / high since 00:00 UTC</th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      +'<details class="rc-method"><summary>How to use this, and how often it has been right</summary>'
      +'<p><b>Use it to estimate distance.</b> Hourly levels start at the last closed hour. Estimates cover the full interval from that close, including elapsed time. They do not measure the remaining chance from now. The two sides can both be touched.</p>'
      +'<p><b>It does not say which way price goes.</b> In the same study, 0 of 20 simple direction rules passed the after-cost evidence checks. Reaching a price does not establish that it will reverse there.</p>'
      +(r&&lo&&hi?'<p><b>Record.</b> Tested on available hourly perpetual prices for 14 coins from January 2024 through December 19, 2026. Live prices use spot data, so touch rates can differ. The 1 day in 5 prices were reached '+pct(r.low20)+' of the time below and '+pct(r.high20)+' above (coin by coin, '+pct(Math.min(lo.low20,lo.high20))+' to '+pct(Math.max(hi.low20,hi.high20))+'). The 1 day in 20 prices: '+pct(r.low05)+' and '+pct(r.high05)+'.</p>':'')
      +'<p><b>Why hourly prices?</b> No alternative daily close passed the test. The hourly model combines volatility over the last 24 hours, 7 days and 30 days. In hourly tests on 13 established coins it reduced average 24-hour range forecast loss by about 3% versus a model using midnight volatility. Research only. Live source is '+esc(em.source||'Binance spot')+'.</p></details>'
      +PANEL_END;
  }
  // Today's map (Kwame 2026-12-21): per coin the price, the low and high it
  // reaches about 1 day in 5, the bullish setup in progress and what moves it on.
  // The range and the chances are the expected move above; the stages come from
  // payload.setups (scripts/setups.mjs) and change only at the 00:00 UTC close.
  // Old or missing numbers are left out and said so, never guessed.
  var TM_ORDER=['XLM','NEAR','BTC','ETH','SOL','XRP','HBAR','ARB','HYPE','BNB','TRX','ZEC','DOGE','LINK'],TM_MAIN=9,tmAll=false,tmTimer;
  var TM_STEP={early:'Early at','low confirmed':'Low confirmed at',complete:'Completes above','past high':'Next past high','measured move':'Next measured move'};
  var TM_STAGES=[
    ['Shape','a second low is forming near or above the first.'],
    ['Early','a daily close 5% above that low.'],
    ['Low confirmed','a daily close 10% above it.'],
    ['Complete','a daily close above the high between the two lows.'],
    ['Tight base','30 quiet days in a narrow range. Completes on a close above it with heavy volume.'],
    ['Ends','a daily close below the lows, or no finish in 60 days.']];
  function tmDay(s){ return new Date(s+'T00:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'}); }
  function renderTodaysMap(em,su){
    clearTimeout(tmTimer);
    var el=$('todaysMap'); if(!el) return;
    var curve=em&&em.bySymbol&&em.curves&&emCurves(em.curves['24'])?em.curves['24']:null;
    var closed=su&&Array.isArray(su.rows)?Date.now()-(Date.parse(su.asOf+'T00:00:00Z')+864e5):NaN,fresh=closed>=0&&closed<27*36e5,lastClose=closed<864e5;
    var rowsOf={}; if(fresh) su.rows.forEach(function(r){ if(r&&typeof r.coin==='string'&&Array.isArray(r.steps)) (rowsOf[r.coin]=rowsOf[r.coin]||[]).push(r); });
    function move(s){ var c=curve&&em.bySymbol[s]; return c&&num(c.ref)&&c.ref>0&&num(c.scale24)&&c.scale24>0&&!emStale(c)?c:null; }
    var coins=TM_ORDER.filter(function(s){return move(s)||rowsOf[s];});
    var head={id:'todaysMap',tone:'timing',open:true,eyebrow:'NEXT 24 HOURS',title:'Today\u2019s map'};
    if(!coins.length){ head.meta='<span class="amber-t">UNAVAILABLE</span>'; el.innerHTML=panelStart(head)+'<div class="tm-body"><p class="tm-cap" data-tm-empty>Price levels and setups are unavailable in this update.</p></div>'+PANEL_END; wirePanels(el); return; }
    var asOf=0,more=0,until=fresh?[(lastClose?864e5:27*36e5)-closed]:[];
    var html=coins.map(function(s){
      var c=move(s),list=rowsOf[s]||[],hide=TM_ORDER.indexOf(s)>=TM_MAIN&&!list.length; if(hide) more++;
      if(c){ asOf=Math.max(asOf,Date.parse(c.asOf)); until.push(Date.parse(c.asOf)+EM_STALE_MS-Date.now()); }
      var range=c?emPrice(c.ref*Math.exp(-emZ(curve.low,0.2)*c.scale24))+' to '+emPrice(c.ref*Math.exp(emZ(curve.high,0.2)*c.scale24)):'<span class="amber-t">no fresh price</span>';
      // no chance on a mark beyond a completed setup: those were reached more often than the curve says (lab E066)
      function step(x,base,done){
        if(!x||!num(x.price)||!(x.price>0)) return '';
        var tail=!c||(done&&x.price>c.ref)?'':x.price===c.ref?' <i>at it now</i>':x.price<c.ref?' <i>trading above it</i>':' <i>'+emSay(emChance(Math.log(x.price/c.ref)/c.scale24,curve.high))+' chance</i>';
        return '<span class="tm-step">'+(base?'Tight base completes above':TM_STEP[x.name]||esc(x.name))+' <b>'+emPrice(x.price)+'</b>'+tail+'</span>';
      }
      var stage=list.map(function(r){
        var n={shape:1,early:2,'low confirmed':3,complete:4}[r.stage]||0,pips='';
        if(n&&r.kind!=='tight base'){ for(var i=1;i<=4;i++) pips+='<i'+(i<=n?' class="on"':'')+'></i>'; pips='<span class="tm-pips" aria-hidden="true">'+pips+'</span>'; }
        var name=r.stage==='base'?'Tight base':r.kind==='tight base'?'Tight base complete':String(r.stage).charAt(0).toUpperCase()+String(r.stage).slice(1);
        return '<div class="tm-stage" data-tm-stage="'+esc(r.stage)+'">'+pips+esc(name)+(r.isNew&&lastClose?'<span class="tm-new">NEW</span>':'')+'</div>';
      }).join('');
      var next=list.map(function(r){
        var out=r.steps.map(function(x){return step(x,r.stage==='base'&&list.length>1,r.stage==='complete');}).join('');
        if(r.stage==='ended') out='<span class="tm-ends">'+(r.why==='failed'?'Closed below '+emPrice(r.ends):r.why==='expired'?'Not finished in 60 days':'A new swing formed first')+'</span>';
        else if(r.stage==='complete'&&r.day) out='<span class="tm-step tm-ends">Since '+tmDay(r.day)+'</span>'+out;
        else if(num(r.ends)) out+='<span class="tm-ends">Ends below '+emPrice(r.ends)+(c&&c.ref<r.ends?' (trading below it)':'')+'</span>';
        return '<div>'+out+'</div>';
      }).join('');
      return '<tr data-tm="'+esc(s)+'"'+(hide?' data-tm-more':'')+'><th scope="row">'+esc(s)+(c?'<span>'+emPrice(c.ref)+'</span>':'')+'</th>'
        +'<td class="tm-range">'+range+'</td>'
        +'<td class="tm-setup'+(list.length?'':' tm-idle')+'">'+(stage||'<span class="tm-none">'+(fresh&&(su.coins||[]).indexOf(s)>=0?'none':'no reading')+'</span>')+'</td>'
        +'<td class="tm-next'+(list.length?'':' tm-idle')+'">'+next+'</td></tr>';
    }).join('');
    head.meta=(asOf?'PRICES AT '+utcStamp(new Date(asOf)):'<span class="amber-t">NO FRESH PRICES</span>')+(!fresh?' &middot; <span class="amber-t">SETUPS NOT UPDATED</span>':!lastClose?' &middot; <span class="amber-t">SETUPS AT THE '+esc(tmDay(su.asOf).toUpperCase())+' CLOSE</span>':'');
    el.innerHTML=panelStart(head)
      +'<div class="tm-body"><p class="tm-cap">Each low and each high is reached about 1 day in 5. A % is the chance price trades there in 24 hours, not that it closes there.</p>'
      +'<table class="tm-table'+(tmAll?' tm-all':'')+'" aria-label="Today\u2019s map by coin"><thead><tr><th scope="col">Coin and price</th><th scope="col">Low and high, next 24 h</th><th scope="col">Setup stage</th><th scope="col">Next step</th></tr></thead><tbody>'+html+'</tbody></table>'
      +'<div class="tm-foot">'+(more?'<button type="button" id="tmMore" aria-expanded="'+tmAll+'">'+(tmAll?'Show fewer coins':'Show '+more+' more coins')+'</button>':'')+'<a href="#panel-expectedMove">Check any price</a><a href="/signals/near">NEAR · 5 min watch</a><a href="/signals/xlm">XLM · watch &amp; practice</a><a href="/signals/btc">BTC · watch &amp; practice</a><a href="/signals/eth">ETH · watch &amp; practice</a></div>'
      +'<details class="rc-method tm-stages"'+(window.innerWidth>760?' open':'')+'><summary>What the stages mean</summary><dl>'+TM_STAGES.map(function(x){return '<dt>'+x[0]+'</dt><dd>'+x[1]+'</dd>';}).join('')+'</dl>'
      +'<p>Only the 00:00 UTC close counts. A setup is a map, not a forecast: none of 11 tested setups beat similar coins. The size of the next move has been easiest to forecast on NEAR, by a small margin.</p></details></div>'
      +PANEL_END;
    wirePanels(el);
    // a page left open, or refreshes that fail: draw again when the next price or setup goes out of date
    if(until.length) tmTimer=setTimeout(function(){ renderTodaysMap(em,su); },Math.max(1000,Math.min.apply(null,until)+500));
    var b=$('tmMore'); if(b) b.addEventListener('click',function(){ tmAll=!tmAll; el.querySelector('.tm-table').classList.toggle('tm-all',tmAll); b.setAttribute('aria-expanded',String(tmAll)); b.textContent=tmAll?'Show fewer coins':'Show '+more+' more coins'; });
  }
  function wireExpectedMove(em){
    clearTimeout(emExpiryTimer);
    var coin=$('emCoin'),price=$('emPrice'),out=$('emAnswer');
    if(!coin||!price||!out) return;
    function go(){
      if(coin.value!==emPick.coin) price.value='';
      emPick.coin=coin.value; emPick.price=price.value;
      var available=coin.selectedOptions.length>0&&coin.selectedOptions[0].textContent===coin.value;
      price.disabled=!available;
      out.innerHTML=emAnswer(em);
      clearTimeout(emExpiryTimer);
      if(available&&!emStale(em.bySymbol[coin.value])){
        emExpiryTimer=setTimeout(function(){
          if($('emAnswer')===out&&emStale(em.bySymbol[coin.value]))go();
        },Math.max(1,Date.parse(em.bySymbol[coin.value].asOf)+EM_STALE_MS-Date.now()+30));
      }
      var panel=$('panel-expectedMove');
      panel.querySelectorAll('tr[data-em]').forEach(function(tr){tr.toggleAttribute('data-em-current',tr.dataset.em===coin.value);});
      panel.querySelector('.em-table').hidden=!available&&!$('em-all').checked;
      var lower=$('close-coin');
      if(lower&&lower.value!==coin.value){
        lower.value=coin.value;
        if(lower.value) lower.dispatchEvent(new Event('change',{bubbles:true}));
      }
    }
    $('em-all').addEventListener('change',go);
    var daily=$('close-coin');
    if(daily)daily.addEventListener('change',function(){
      if(coin.value!==daily.value){coin.value=daily.value;go();}
    });
    go();
    coin.addEventListener('change',go); price.addEventListener('input',go);
  }

  function renderQuantResearch(d){
    var el=$('quantResearch');
    if(!el) return;
    var q=d&&d.quantResearch;
    function qPanel(meta,body){
      return panelStart({id:'quantResearch', tone:'learn', open:false,
        eyebrow:'AUTOMATIC LEARNING &middot; <b>QUANT RESEARCH</b>',
        title:'Strategies must earn promotion', meta:meta})
        +'<div class="track-record">'+body+'</div>'+PANEL_END;
    }
    if(!q){
      el.innerHTML=qPanel('<span class="amber-t">REGISTRY UNAVAILABLE</span>','<div class="tr-empty">The research registry is unavailable. No strategy is promoted while its evidence cannot be loaded.</div>');
      wirePanels(el);
      return;
    }
    var confirmed=(q.decisions&&q.decisions.confirmed)||0;
    var provisional=(q.decisions&&q.decisions.provisional)||0;
    var abstain=(q.decisions&&q.decisions.abstain)||0;
    var summary='<div class="tr-empty"><b>'+confirmed+' confirmed</b> · '+provisional+' provisional · '+abstain+' abstained/decayed. '+esc(q.promotionRule||'')+'. A profitable-looking backtest alone never triggers a live setup.</div>';
    var rows=(q.rows||[]).slice(0,12).map(function(r){
      var tone=r.decision==='confirmed'?'up':r.decision==='provisional'?'amber-t':'down';
      var expectancy=r.netLower95Pct!=null&&isFinite(r.netLower95Pct)
        ? 'net '+fmtPct(Number(r.netMeanPct),3)+' · lower 95% '+fmtPct(Number(r.netLower95Pct),3)
        : 'after-cost edge not established';
      return '<div class="tr-row">'
        +'<span class="tr-asset"><span class="sym">'+esc(r.symbol||r.assetClass||'market')+'</span><span class="tr-name">'+esc(r.family)+'</span></span>'
        +'<span class="tr-class '+tone+'">'+esc(String(r.decision).toUpperCase())+'</span>'
        +'<span class="tr-price">'+esc(String(r.side).toUpperCase())+' · '+r.horizonDays+'d</span>'
        +'<span class="tr-range-wrap">'+esc(expectancy)+'</span>'
        +'<span class="tr-score">'+r.trades+' OOS</span>'
        +'<span class="tr-samples" title="'+esc(r.reason)+'">'+esc(r.walkForward)+'</span>'
        +'</div>';
    }).join('');
    el.innerHTML=qPanel('<b>'+confirmed+'</b> CONFIRMED &middot; '+provisional+' PROVISIONAL',
      summary+(rows?'<div class="tr-list">'+rows+'</div>':''));
    wirePanels(el);
  }

  // A separate, higher-frequency measurement layer. This deliberately has no
  // current direction call: it reports live range usage and historically
  // validated hour windows. Missing or stale live prices fail closed so an old
  // card can never masquerade as usable scalp timing.
  var SCALP_MAX_PRICE_AGE_MS = 15*60*1000;
  function renderScalpUnavailable(detail){
    var el=$('intraday');
    if(!el) return;
    el.innerHTML='<div class="eyebrow">MEASURED SCALP CONTEXT</div>'
      +'<div class="board-title">No live scalp context shown</div>'
      +'<div class="id-empty"><b>Fail-closed:</b> '+esc(detail||'No current measured read is available.')
      +' No direction, entry, target, top, or bottom is inferred while the feed is unavailable.</div>';
  }
  function scalpPricesAreFresh(d){
    if(!d||!d.prices_generated_at) return false;
    var stamp=new Date(d.prices_generated_at).getTime();
    var age=Date.now()-stamp;
    return isFinite(stamp)&&age>=-60000&&age<=SCALP_MAX_PRICE_AGE_MS;
  }
  function scalpStateLabel(state){
    return state==='extended-up'?'Range extended upward'
      :state==='extended-down'?'Range extended downward'
      :state==='dislocated'?'Dislocated move — do not fade'
      :state==='quiet'?'Quiet session':'Inside normal daily range';
  }
  function untilText(minutes){
    if(minutes==null||!isFinite(minutes)) return '';
    if(minutes<=0) return 'now';
    return minutes<60?'in '+Math.round(minutes)+'m':'in '+Math.floor(minutes/60)+'h '+Math.round(minutes%60)+'m';
  }
  function scalpWindow(w,label){
    if(!w) return '';
    var mean=w.meanPct!=null&&isFinite(w.meanPct)?(w.meanPct>=0?'+':'')+w.meanPct.toFixed(3)+'%/hr':'—';
    var win=w.winRate!=null&&isFinite(w.winRate)?w.winRate.toFixed(1)+'% positive':'—';
    var samples=w.n!=null?'n='+w.n:'sample count unavailable';
    var cost=w.beatsCosts?'historically above modeled costs':'historical mean is under modeled retail costs';
    return '<div class="id-window"><b>'+label+':</b> '+esc(w.label||w.slot||'measured hour')+' '+untilText(w.minutesUntil)
      +'<br>'+mean+' · '+win+' · '+samples+' · '+cost+'</div>';
  }
  function renderScalp(d){
    var el=$('intraday');
    if(!el) return;
    if(!d||!d.assets||!d.assets.length){
      renderScalpUnavailable('No asset currently has both a measured range context and a relevant validated hour window.');
      return;
    }
    var head='<div class="id-head"><div><div class="eyebrow">MEASURED SCALP CONTEXT · NO DIRECTION CALL</div>'
      +'<div class="board-title">Live range state and validated time windows</div></div></div>';
    var cards=d.assets.map(function(a){
      var r=a.range;
      var state=r?scalpStateLabel(r.state):'No current range read';
      var read=r
        ? 'Observed session move '+fmtPct(r.movePct,2)+' · '+(r.usedPct!=null?Math.round(r.usedPct)+'%':'—')+' of a normal daily range used'
          +' · '+(r.posInDayRange!=null?Math.round(r.posInDayRange*100)+'%':'—')+' of today’s range'
          +(r.medianPct!=null?' · median daily range '+r.medianPct.toFixed(2)+'%':'')
        : 'A validated hour window is near, but a live range measurement is not available.';
      var windows=scalpWindow(a.hours&&a.hours.buy,'Historically strongest upward hour')
        +scalpWindow(a.hours&&a.hours.sell,'Historically strongest downward hour');
      return '<div class="id-card" data-symbol="'+esc(a.symbol)+'" data-class="'+esc(a.asset_class)+'">'
        +'<div class="id-sym">'+esc(a.symbol)+' <span class="dim">'+(a.asset_class==='stock'?'EQUITY':'CRYPTO')+'</span></div>'
        +'<div class="id-price">'+fmtPrice(a.price)+'</div>'
        +'<div class="id-state">'+esc(state)+'</div>'
        +'<div class="id-read">'+read+'</div>'
        +windows
        +'</div>';
    }).join('');
    var pt=new Date(d.prices_generated_at);
    var fresh='<div class="id-fresh"><b>Observation only:</b> no current long/short call, entry, target, top, or bottom is produced here. '
      +'Hour effects are historical averages, not a promise that this hour repeats. Live prices measured '+pt.toUTCString()+'.</div>';
    el.innerHTML=head+'<div class="id-grid">'+cards+'</div>'+fresh;
  }
  function loadScalp(){
    fetch(SCALP_URL,{cache:'no-store'})
      .then(function(r){ if(!r.ok) throw new Error('HTTP '+r.status); return r.json(); })
      .then(function(d){
        if(!d||d.error) throw new Error(d&&d.error?d.error:'empty response');
        if(!scalpPricesAreFresh(d)){
          renderScalpUnavailable('The live price timestamp is missing or more than 15 minutes old.');
          return;
        }
        renderScalp(d);
      })
      .catch(function(e){ renderScalpUnavailable('The measured scalp feed is unavailable: '+String(e&&e.message||e)); });
  }

  function meter(score){
    var on=Math.round((score||0)/10), h='';
    for(var i=0;i<10;i++) h+='<i class="'+(i<on?'on':'')+'"></i>';
    return '<span class="meter" role="img" aria-label="screen score '+score+' of 100">'+h+'</span>';
  }
  function rsiCls(v){ if(v==null) return ''; if(v>=70) return 'rsi-hi'; if(v<=30) return 'rsi-lo'; return ''; }

  function assetUrl(assetClass,r){
    if(assetClass==='stock') return 'https://finance.yahoo.com/quote/'+encodeURIComponent(r.symbol);
    if(assetClass==='crypto'&&r.id) return 'https://www.coingecko.com/en/coins/'+encodeURIComponent(r.id);
    return null;
  }

  var SORT_COLS_LEFT = [
    {key:'symbol', label:'Asset', dir:1},
    {key:'price', label:'Price', dir:-1},
    {key:'chg24h', label:'24h', dir:-1},
    {key:'chg7d', label:'7d', dir:-1},
    {key:'rsi', label:'RSI', dir:-1}
  ];
  var SIGNAL_COL = {key:'score', label:'Screen', dir:-1};
  function sortableTh(c, spec, boardId){
    var active = spec&&spec.key===c.key;
    var arrow = active ? (spec.dir===1?' ▲':' ▼') : '';
    return '<th class="sortable'+(active?' active':'')+'" data-board="'+boardId+'" data-key="'+c.key+'" data-dir="'+(active?spec.dir:c.dir)+'" aria-sort="'+(active?(spec.dir===1?'ascending':'descending'):'none')+'"><button type="button" class="sort-button" aria-label="Sort by '+c.label+'">'+c.label+arrow+'</button></th>';
  }
  function sortRows(rows, spec){
    if(!spec||!rows) return rows;
    var key=spec.key, dir=spec.dir;
    return rows.slice().sort(function(a,b){
      var av=a[key], bv=b[key];
      if(av==null&&bv==null) return 0;
      if(av==null) return 1;
      if(bv==null) return -1;
      if(av<bv) return -dir;
      if(av>bv) return dir;
      return 0;
    });
  }

  // ---- Search + asset-class filter ---------------------------------------
  // Both act on the rows already in the DOM. Re-running renderBoards() per
  // keystroke would rebuild four tables, drop the between-build live price
  // patches, and close every open row detail -- so filtering only toggles
  // [hidden], and only sorting re-renders.
  var screenFilters = { q:'', cls:'all' };
  function rowMatchesQuery(row,q){
    if(!q) return true;
    if((row.getAttribute('data-symbol')||'').toLowerCase().indexOf(q)>=0) return true;
    if((row.getAttribute('data-name')||'').indexOf(q)>=0) return true;
    // A use matches from the start of any of its words ("lend", "ai", "fees"),
    // so a short query like "ai" does not hit "cross-chain".
    var tags=(row.getAttribute('data-tags')||'').split('|');
    for(var i=0;i<tags.length;i++){
      if(tags[i]===q||tags[i].indexOf(q)===0) return true;
      var words=tags[i].split(/[^a-z0-9]+/);
      for(var j=0;j<words.length;j++) if(words[j]&&words[j].indexOf(q)===0) return true;
    }
    return false;
  }
  function classLabel(cls){ return cls==='crypto'?'crypto':'US equities'; }
  function applyScreenFilters(){
    var q=screenFilters.q.trim().toLowerCase();
    var slots=document.querySelectorAll('#boards .board-slot');
    var shownTotal=0, rowTotal=0, visibleBoards=0;
    for(var i=0;i<slots.length;i++){
      var slot=slots[i];
      var classHidden = screenFilters.cls!=='all' && slot.getAttribute('data-board-class')!==screenFilters.cls;
      slot.hidden=classHidden;
      var rows=slot.querySelectorAll('tr[data-symbol]');
      var shown=0;
      for(var j=0;j<rows.length;j++){
        var ok=rowMatchesQuery(rows[j],q);
        rows[j].hidden=!ok;
        if(ok) shown++;
      }
      var empty=slot.querySelector('.filter-empty');
      if(empty) empty.hidden=!(rows.length&&shown===0);
      // A collapsed panel has to carry its own match count, or a search looks
      // like it found nothing when the hits are simply behind a shut summary.
      var tag=slot.querySelector('.ps-filtered');
      if(tag){
        if(!classHidden&&q&&rows.length){ tag.hidden=false; tag.innerHTML=' &middot; <b>'+shown+'</b> MATCH'+(shown===1?'':'ES'); }
        else { tag.hidden=true; tag.innerHTML=''; }
      }
      if(!classHidden){ visibleBoards++; shownTotal+=shown; rowTotal+=rows.length; }
    }
    var banners=document.querySelectorAll('#boards [data-withheld-class]');
    for(var k=0;k<banners.length;k++){
      banners[k].hidden = screenFilters.cls!=='all' && banners[k].getAttribute('data-withheld-class')!==screenFilters.cls;
    }
    var st=$('screenStatus');
    if(st){
      var typed=esc(screenFilters.q.trim());
      if(!slots.length) st.innerHTML='';
      else if(q&&shownTotal===0)
        st.innerHTML='<span class="sc-none">Nothing listed matches “'+typed+'”'
          +(screenFilters.cls!=='all'?' in '+classLabel(screenFilters.cls):'')+'.</span> '
          +'Only assets that reached a board in this build are listed here — the full screened universe is larger.';
      else
        st.innerHTML='Showing <b>'+shownTotal+'</b> of <b>'+rowTotal+'</b> listed rows across <b>'+visibleBoards+'</b> board'+(visibleBoards===1?'':'s')
          +(q?' &middot; matching “'+typed+'”':'')
          +(screenFilters.cls!=='all'?' &middot; '+classLabel(screenFilters.cls)+' only':'')+'.';
    }
    var clearBtn=$('assetSearchClear');
    if(clearBtn) clearBtn.hidden=!screenFilters.q;
  }
  // Boards are rebuilt from scratch by renderBoards(), so the active filters
  // and the last price tick both have to be replayed onto the new DOM.
  function refreshBoards(){
    if(!state.data) return;
    renderBoards(state.data);
    applyScreenFilters();
    if(state.live) applyLivePrices(state.live,true);
  }

  function abstentionText(row, fallbackReason){
    var a=row&&row.abstained;
    var reason=(a&&a.reason)||fallbackReason||'insufficient-evidence';
    var measured=a&&a.measured;
    if(reason==='no-demonstrated-edge'){
      var numbers=measured&&isFinite(measured.accuracy)&&isFinite(measured.baseline)
        ? ' ('+Number(measured.accuracy).toFixed(1)+'% measured vs '+Number(measured.baseline).toFixed(1)+'% baseline'+(measured.samples!=null?', n='+measured.samples:'')+')'
        : '';
      return 'Direction withheld: no demonstrated edge over baseline'+numbers+'.';
    }
    if(reason==='unproven-current-setup'){
      var setupNumbers=measured&&isFinite(measured.conservative_win_rate)&&isFinite(measured.baseline)
        ? ' (conservative '+Number(measured.conservative_win_rate).toFixed(1)+'% vs '+Number(measured.baseline).toFixed(1)+'% baseline)'
        : '';
      return 'Direction withheld: this exact asset, side, score, and horizon has not cleared the calibrated evidence gate'+setupNumbers+'.';
    }
    if(reason==='insufficient-evidence') return 'Direction withheld: insufficient independent matured outcomes.';
    return 'Direction withheld: '+String(reason).replace(/-/g,' ')+'.';
  }

  function classWithheldBanner(assetClass, skill){
    if(skill&&skill.proven===true) return '';
    var label=assetClass==='crypto'?'Crypto':'Equity';
    var detail;
    if(skill&&isFinite(skill.accuracy)&&isFinite(skill.baseline)){
      detail='Across '+(skill.samples||0)+' raw outcomes ('+(skill.effectiveSamples||skill.samples||0)+' independent time periods), measured accuracy is '+(100*skill.accuracy).toFixed(1)+'% versus a '+(100*skill.baseline).toFixed(1)+'% no-skill baseline'
        +(isFinite(skill.edge)?' ('+(100*skill.edge>=0?'+':'')+(100*skill.edge).toFixed(1)+' points)':'')+'.';
    }else{
      detail='There are not yet enough independent matured outcomes to establish an edge over the no-skill baseline.';
    }
    return '<div class="xp-banner class-withheld" role="note" data-withheld-class="'+assetClass+'"><b>'+label+' direction calls are withheld.</b> '
      +detail+' Rankings, prices, and descriptive measurements remain visible; long/short arrows, trade timeframes, and projected ranges stay hidden until the class and current setup earn them.</div>';
  }

  // A class whose feed collapsed this build is served from the last complete
  // build (carryForwardCollapsedClasses). Say so, with the time, so an old
  // board is never mistaken for this hour's.
  function classCarriedBanner(assetClass, section){
    var cf=section&&section.carriedForward;
    if(!cf||!cf.from) return '';
    var t=new Date(cf.from);
    if(!isFinite(t.getTime())) return '';
    var label=assetClass==='crypto'?'Crypto':'Equity';
    return '<div class="xp-banner class-carried" role="note" data-carried-class="'+assetClass+'"><b>'+label+' boards are from '+utcStamp(t,false)+' ('+relAge(Date.now()-t.getTime())+').</b> '
      +'This hour&#39;s '+(assetClass==='crypto'?'crypto':'equity')+' feed returned '+(cf.freshUniverse||0)+' of the usual '+(cf.priorUniverse||0)+' assets, so the last complete board is shown instead of an empty one. Prices on these rows are still live.</div>';
  }

  // ---- Sell pressure (scripts/exhaustion-gauge.mjs, exhaustion-io.mjs) -----
  // Per-coin volume exhaustion, the coins you hold, and the market as context.
  // Every figure quoted comes from the payload's own evidence block, so the
  // page can never claim more than the research measured.
  function renderSellPressure(x){
    if(!x||x.status==='unavailable') return '<div class="dashboard-empty">The sell-pressure reading is unavailable right now.</div>';
    var ev=x.evidence||{}, tiers=ev.byTier||{}, both=ev.bothRules||{}, mk=ev.market||{};
    var pct=function(v,dp){return num(v)?(v>0?'+':'')+v.toFixed(dp==null?1:dp)+'%':'n/a';};
    var share=function(v){return num(v)?Math.round(v*100)+'%':'n/a';};
    var share1=function(v){return num(v)?(v*100).toFixed(1)+'%':'n/a';};
    var out='<div class="xp-banner" role="note"><b>What this watches.</b> Volume exhaustion is an hour where a coin trades far more than its own normal, jumps in price, and has already run up. On smaller coins that has usually been followed by weakness: across 478 coins since January 2024, those hours were followed by '
      +pct(tiers.mid&&tiers.mid.excess24)+' on mid-size coins and '+pct(tiers.thin&&tiers.thin.excess24)+' on the thinnest, against the market over the next day. Upside can continue, so this is a weakness warning, not a short entry. In a separate pooled historical futures sample, the mark price rose at least 8.5% above a modeled entry at some point within 24 hours in about 4 in 10 events. On the biggest coins (BTC, ETH, SOL, XRP and similar), no reliable weakness signal was established: their volume spikes are cautions only. Not financial advice.</div>'
      +'<details class="xp-banner"><summary>How the path-risk figures were measured</summary><p>9,902 events on coins with a USDT perpetual, January 2023 to October 2026, eligible under the current alert rules. The reference is the futures traded open five minutes after the signal hour closed, not the price shown when a notification arrives. The outcome is the highest futures mark price over the following 24 hours. These are any-time excursion frequencies, not the probability that a rise precedes a decline or calibrated odds for this coin. They do not determine an account liquidation price.</p></details>';
    if(x.status==='awaiting-first-run') return out+'<div class="dashboard-empty">The first scan has not landed yet. It runs a few minutes after every hour.</div>';
    var g=x.gauge||{};
    out+=panelStart({id:'exhMarket',tone:'watch',open:true,eyebrow:'CRYPTO &middot; <b>WHOLE MARKET</b>',title:g.headline||'The whole market',
        meta:'as of '+esc(String(x.at||'').slice(11,16))+' UTC &middot; '+(g.scanned||0)+' coins'+(x.status==='stale'?' &middot; <span class="amber-t">stale</span>':'')})
      +'<div class="ex-tiles">'
        +'<div class="ex-tile"><span>Coins printing exhaustion, 24h</span><b>'+share1(g.breadth)+'</b><em>a typical day is '+share1(x.reference&&x.reference.median)+'</em></div>'
        +'<div class="ex-tile"><span>Total volume vs 30-day norm</span><b>'+fmtZ(g.aggVolumeZ)+'</b><em>standard deviations</em></div>'
        +'<div class="ex-tile"><span>Market, last 24h</span><b>'+pct(g.marketRet24Pct)+'</b><em>equal-weight, '+(g.indexCoins||0)+' coins</em></div>'
        +'<div class="ex-tile"><span>Market run, 3 days</span><b>'+fmtZ(g.marketRun72Z)+'</b><em>in its own hourly volatility</em></div>'
      +'</div>'
      +'<div class="dr-note">'+esc(g.detail||'')+' Across the history tested, a market-wide volume surge during a rally was followed by more upside ('+pct(mk.surgeInRally72)+' over 3 days, '+pct(mk.surgeInRally168)+' over a week), so this panel is context, never a sell signal.</div>'
      +PANEL_END;
    var watch=x.watch||[];
    if(watch.length){
      var wRows=watch.map(function(w){
        var reading;
        if(w.onVenue===false) reading='<span class="ex-quiet">Not on Binance spot, so not scanned</span>';
        else if(w.tier==='major') reading='<span class="ex-quiet">Large coin: volume surges here have tended to continue, so no sell warnings</span>';
        else if(!num(w.volZ)) reading='<span class="ex-quiet">Not enough trading history on Binance yet</span>';
        else if(w.lastPrint) reading='<span class="ex-warn">Exhaustion '+hoursAgo(w.lastPrint.at)+'</span>, '+pct(w.moveSinceLastPrintPct)+' since';
        else reading='<span class="ex-quiet">Quiet</span>';
        var size=w.tier==='major'?'Large':w.tier==='thin'?'Thin':w.tier==='mid'?'Mid':'n/a';
        return '<div class="bh-row" data-exh="'+esc(w.symbol)+'"><span class="bh-sym">'+esc(w.symbol)+'</span>'
          +'<span class="bh-cell" data-l="Price">'+(num(w.price)?fmtPrice(w.price):'n/a')+'</span>'
          +'<span class="bh-cell" data-l="Size">'+size+'</span>'
          +'<span class="bh-cell" data-l="Volume vs its norm">'+fmtZ(w.volZ)+'</span>'
          +'<span class="bh-cell" data-l="Last hour">'+pct(w.barPct)+'</span>'
          +'<span class="bh-cell" data-l="Reading">'+reading+'</span></div>';
      }).join('');
      out+=panelStart({id:'exhWatch',tone:'watch',open:true,eyebrow:'YOUR COINS &middot; <b>FAVORITES AND HOLDINGS</b>',title:'Sell warnings on what you hold',meta:watch.length+' coins'})
        +'<div class="bh-list"><div class="bh-head"><span>Coin</span><span>Price</span><span>Size</span><span>Volume vs its norm</span><span>Last hour</span><span>Reading</span></div>'+wRows+'</div>'
        +'<div class="dr-note">Checked a few minutes after every hour closes, and a warning on one of these is pushed to your phone. Size comes from the coin&#39;s own trading volume over the last 30 days.</div>'
        +PANEL_END;
    }
    var prints=(x.prints||[]).slice(0,30);
    var pRows=prints.map(function(p){
      var rules=(p.configs||[]).length>1?'both rules':((p.configs||[])[0]==='exhaustion20'?'20x rule':'per-coin rule');
      return '<div class="bh-row"><span class="bh-sym">'+esc(p.symbol)+'</span>'
        +'<span class="bh-cell" data-l="Hour (UTC)">'+esc(String(p.at||'').slice(11,16))+'</span>'
        +'<span class="bh-cell" data-l="Hour move">'+pct(p.barPct)+'</span>'
        +'<span class="bh-cell" data-l="Volume vs its norm">'+fmtZ(p.volZ)+'</span>'
        +'<span class="bh-cell" data-l="Size">'+esc(p.tier||'n/a')+'</span>'
        +'<span class="bh-cell" data-l="Rule">'+rules+'</span>'
        +'<span class="bh-cell '+pctCls(p.moveSincePct)+'" data-l="Since then">'+pct(p.moveSincePct)+'</span></div>';
    }).join('');
    out+=panelStart({id:'exhPrints',tone:'watch',open:false,eyebrow:'CRYPTO &middot; <b>LAST 24 HOURS</b>',title:'Recent exhaustion prints',meta:prints.length+' prints'})
      +(prints.length?'<div class="bh-list"><div class="bh-head"><span>Coin</span><span>Hour (UTC)</span><span>Hour move</span><span>Volume vs its norm</span><span>Size</span><span>Rule</span><span>Since then</span></div>'+pRows+'</div>'
        :'<div class="dr-note">No coin printed exhaustion in the last 24 hours.</div>')
      +PANEL_END;
    var cfgRows=(x.configs||[]).map(function(c){
      var line=(num(c.excessPct)&&c.days)
        ?(c.excessPct>=0?'coins then trailed the market by ':'coins then beat the market by ')+Math.abs(c.excessPct).toFixed(2)+'% over 24h, averaged by day with one coin counted at most 20% (t='+(num(c.excessT)?c.excessT.toFixed(2):'n/a')+', '+c.days+' days, '+(c.casts||0)+' scored)'
        :'live record still collecting';
      return '<li><b>'+esc(c.label)+'</b>: '+line+(c.notifying?'':' &middot; <span class="amber-t">silent</span>')+'</li>';
    }).join('');
    out+=panelStart({id:'exhRecord',tone:'watch',open:false,eyebrow:'EVIDENCE &middot; <b>TRACK RECORD</b>',title:'How well the warnings have worked',meta:''})
      +(cfgRows?'<ul class="ex-list">'+cfgRows+'</ul>':'')
      +'<div class="dr-note"><b>Measured before it was built</b> ('+esc(ev.period||'')+'; the first half of the dates chose the rule and the second half judged it). Against the market over the next day: thin coins '+pct(tiers.thin&&tiers.thin.excess24)+', mid-size '+pct(tiers.mid&&tiers.mid.excess24)+', large coins '+pct(tiers.major&&tiers.major.excess24)+', which is no reliable effect. When both rules fire on the same hour: '+pct(both.excess24)+', and the coin fell in '+share(both.fellShare24)+' of cases.</div>'
      +'<div class="dr-note">'+esc((x.stocks&&x.stocks.note)||'')+'</div>'
      +PANEL_END;
    return out;
  }

  // ---- Profit growers (scripts/profit-growth.mjs) --------------------------
  function renderProfitGrowers(pg){
    if(!pg||pg.status==='unavailable') return '<div class="dashboard-empty">The profit-grower lists are unavailable right now.</div>';
    var ev=pg.evidence||{}, sm=ev.small||{}, md=ev.mid||{};
    var pq=function(v){return num(v)?(v>0?'+':'')+v.toFixed(1)+'%':'n/a';};
    var out='<div class="xp-banner" role="note"><b>What this is.</b> US companies worth $300M to $10B that are making money and growing it, read straight from their SEC filings: net profit above zero over the last four quarters, revenue up on the year before, and either profit higher than a year earlier in at least three of the last four quarters or operating profit up 20% or more. Small caps are ordered by revenue growth and mid caps by operating-profit growth, the orderings that tested best. In a test over '+esc(ev.period||'')+', the top 25 beat other companies their size by about '+pq(sm.perQuarterPct)+' (small) and '+pq(md.perQuarterPct)+' (mid) a quarter, and by '+pq(sm.recentPerQuarterPct)+' and '+pq(md.recentPerQuarterPct)+' a quarter since mid-2021. That is moderate evidence, not a guarantee. Not financial advice.</div>';
    if(pg.status==='awaiting-first-run') return out+'<div class="dashboard-empty">The first lists are built after the next US close.</div>';
    var list=function(key,rows,title){
      var rh=(rows||[]).map(function(r){
        return '<div class="bh-row" data-pg="'+esc(r.symbol)+'"><span class="bh-sym">'+r.rank+'. '+esc(r.symbol)
            +'<span class="pg-name">'+esc(shortName(r.name))+'</span>'+(r.why?'<span class="pg-why">'+esc(r.why)+'</span>':'')+'</span>'
          +'<span class="bh-cell" data-l="Sector">'+esc(r.sector||'n/a')+'</span>'
          +'<span class="bh-cell" data-l="Market cap">'+fmtUsd(r.mcap)+'</span>'
          +'<span class="bh-cell" data-l="Net profit, 4 qtrs">'+fmtUsd(r.ttm_ni)+'</span>'
          +'<span class="bh-cell" data-l="Profit growth">'+fmtGrowth(r.ni_growth,r.prev_ni,r.ttm_ni)+'</span>'
          +'<span class="bh-cell" data-l="Revenue growth">'+fmtGrowth(r.rev_growth)+'</span>'
          +'<span class="bh-cell" data-l="Op. profit growth">'+fmtGrowth(r.oi_growth,r.oi_prev,r.oi_ttm)+'</span>'
          +'<span class="bh-cell" data-l="P/E">'+(num(r.pe)&&r.pe>0?r.pe.toFixed(0):'n/a')+'</span></div>';
      }).join('');
      var lv=(pg.live||{})[key+'|91'];
      var liveLine=lv&&lv.cohorts
        ?'<b>Live record</b>: '+lv.cohorts+' weekly list'+(lv.cohorts===1?'':'s')+' scored after 13 weeks, averaging '+pq(lv.meanExcessPct)+' against other '+key+' caps, ahead in '+Math.round(lv.winShare*100)+'% of them.'
        :'<b>Live record</b>: each week&#39;s list is scored against every other '+key+'-cap stock after 4, 13 and 26 weeks. The first 13-week result lands about three months after launch.';
      return panelStart({id:key==='small'?'profitSmall':'profitMid',tone:'watch',open:true,
          eyebrow:'US EQUITIES &middot; <b>'+(key==='small'?'SMALL CAP, $300M TO $2B':'MID CAP, $2B TO $10B')+'</b>',title:title,
          meta:'filings as of '+esc(pg.asOf||'')+' &middot; '+((rows||[]).length)+' companies'+(pg.status==='stale'?' &middot; <span class="amber-t">stale</span>':'')})
        +((rows||[]).length?'<div class="bh-list"><div class="bh-head"><span>Company</span><span>Sector</span><span>Market cap</span><span>Net profit, 4 qtrs</span><span>Profit growth</span><span>Revenue growth</span><span>Op. profit growth</span><span>P/E</span></div>'+rh+'</div>'
          :'<div class="dr-note">No company in this size range passes every test today.</div>')
        +'<div class="dr-note">'+liveLine+'</div>'+PANEL_END;
    };
    out+=list('small',pg.lists&&pg.lists.small,'Small caps growing their profits');
    out+=list('mid',pg.lists&&pg.lists.mid,'Mid caps growing their profits');
    out+='<div class="dr-note"><b>Keep in mind.</b> '+(ev.caveats||[]).map(esc).join(' ')+' Growth compares the last four quarters with the four before them. P/E is market cap over the last four quarters of net profit. On the Live screens, each US stock&#39;s details now show the same profit figures.</div>';
    return out;
  }

  function boardHtml(cfg, rowsIn, universe){
    // A column header click pins one board; the toolbar's selection applies to
    // every board and is the only sort control that exists on a phone.
    var spec = state.sort[cfg.boardId] || state.sortAll;
    var rows = spec ? sortRows(rowsIn, spec) : rowsIn;
    var visualSide=cfg.callsWithheld?'withheld':cfg.side;
    var eyebrow=cfg.callsWithheld?(cfg.assetClass==='crypto'?'CRYPTO':'US EQUITIES')+' · <b>SCREEN ONLY</b>':cfg.eyebrow;
    var h=panelStart({
      id:cfg.boardId, tone:'board '+visualSide, open:cfg.open,
      eyebrow:eyebrow, title:cfg.title,
      meta:'TOP <b>'+(rows?rows.length:0)+'</b> / '+(universe||0)+' SCREENED<span class="ps-filtered" hidden></span>'
    });
    // Any disclaimer specific to this board rides inside the panel, so it is
    // on screen exactly when the rows it qualifies are.
    if(cfg.note) h+=cfg.note;
    // Which clock each column follows, said once per board and next to the
    // numbers themselves rather than only in the status bar.
    h+='<div class="board-stamp">Score, direction, RSI, 7d and range are fixed at the model build '
      +(state.stamps.model
        ? '<b>'+utcStamp(state.stamps.model,false)+'</b> (<span class="stamp-age">'+relAge(Date.now()-state.stamps.model.getTime())+'</span>)'
        : '<b>pending</b>')
      +'. Price and 24h tick live between builds, about every 20 seconds.</div>';
    h+='<div class="tbl-wrap"><table><thead><tr>';
    h+='<th>#</th>';
    SORT_COLS_LEFT.forEach(function(c){ h+=sortableTh(c, spec, cfg.boardId); });
    h+='<th>Range</th>';
    h+=sortableTh(SIGNAL_COL, spec, cfg.boardId);
    h+='</tr></thead><tbody>';
    if(rows&&rows.length){
      rows.forEach(function(r,i){
        var url = assetUrl(cfg.assetClass, r);
        // Three states, not a boolean. The old fallback treated dir=0 as long,
        // turning the model's correct abstention into a visible bullish call.
        var rowSide = (!cfg.callsWithheld&&!r.abstained&&r.dir===1)?'long'
          :(!cfg.callsWithheld&&!r.abstained&&r.dir===-1)?'short':'withheld';
        var symHtml = url
          ? '<a class="sym-link" target="_blank" rel="noopener noreferrer" href="'+url+'" data-symbol="'+esc(r.symbol)+'" data-class="'+cfg.assetClass+'" data-side="'+rowSide+'" data-rank="'+(i+1)+'" data-score="'+r.score+'"><span class="sym">'+esc(r.symbol)+'</span></a>'
          : '<span class="sym">'+esc(r.symbol)+'</span>';
        var name = r.name && r.name!==r.symbol ? '<span class="nm">'+esc(r.name)+'</span>' : '';
        var utags = (r.utility&&r.utility.length) ? '<span class="utags" aria-label="Used for">'+r.utility.map(function(t){ return '<span class="utag" title="'+esc(t.title)+'">'+esc(t.label)+'</span>'; }).join('')+'</span>' : '';
        var tagText = (r.utility||[]).map(function(t){ return String(t.label).toLowerCase(); }).join('|');
        var why = (r.drivers&&r.drivers.length)?'<span class="why">'+esc(r.drivers.join(' · '))+'</span>':'';
        var topInd = r.topIndicator && r.topIndicator.id!=='yieldcurve' ? '<span class="topind" title="Best individually-proven indicator for '+esc(r.symbol)+' so far, out of '+r.topIndicator.total+' scored calls">Leans on '+esc(r.topIndicator.id)+' ('+Math.round(r.topIndicator.accuracy*100)+'%)</span>' : '';
        var coil = (r.consolidating===1||r.consolidating===-1)
          ? '<span class="coil '+(r.consolidating===1?'coil-up':'coil-down')+'" title="Coiled range detected (tightening Bollinger bands or realized volatility well under baseline) with on-balance volume already leaning '+(r.consolidating===1?'up':'down')+', ahead of price confirming it">⏳ Consolidating '+(r.consolidating===1?'↑':'↓')+'</span>'
          : '';
        var quality = r.quality
          ? '<span class="quality" title="Utility/community percentile vs. every other tracked coin with data today (GitHub commits + PR contributors, Telegram/Reddit reach, CoinGecko watchlist users) -- informational only, never part of the score above">Quality '+r.quality.score+'/100</span>'
          : '';
        var rotation = r.rotation
          ? '<span class="rotation" title="Sustained outperformance vs. the broad crypto market since '+r.rotation.startDate+' -- '+r.rotation.checkpoints+' consecutive monthly checkpoints, peak +'+Math.round(r.rotation.peakRel)+'pts relative strength. The Solana-2021-style pattern -- informational only, never part of the score above">⬆️ Rotating in</span>'
          : '';
        var flipNote = '';
        if(r.recentFlip){
          var flipMs = Date.now() - new Date(r.recentFlip.flipRunAt).getTime();
          var flipAgo = flipMs < 3600000 ? Math.max(1,Math.round(flipMs/60000))+'m' : Math.round(flipMs/3600000)+'h';
          var flipArrow = (r.recentFlip.fromDir===1?'▲':'▼')+'→'+(r.recentFlip.toDir===1?'▲':'▼');
          var stabTitle = r.flipStability
            ? " This asset's past flips held "+Math.round(r.flipStability.heldRate*100)+"% of the time and reverted "+Math.round(r.flipStability.revertedRate*100)+"% of the time, over "+r.flipStability.n+" evaluated flips."
            : " Not enough of this asset's own past flips have matured yet to say whether they tend to hold or revert.";
          flipNote = '<span class="flip-note" title="Call reversed direction '+flipAgo+' ago -- treat with extra caution until it either holds or reverts.'+stabTitle+'">⚠️ Flipped '+flipArrow+' '+flipAgo+' ago</span>';
        }
        var ltpNote = '';
        if(r.longTermPotential){
          var ltp = r.longTermPotential;
          ltpNote = '<span class="ltp-note" title="'+(ltp.rank?'Ranked #'+ltp.rank+' of the top '+'20 by depth of the fall'+(typeof ltp.drawdownPct==='number'?' ('+ltp.drawdownPct.toFixed(0)+'% below the 52-week high)':'')+' and how long the low has held. ':'')+'Currently near a fresh multi-month/year low ('+ltp.daysSinceLow+' days since the low, '+ltp.pctAboveLow.toFixed(0)+'% above it). Historically, a genuine isolated low like this has gone on to 10x or more within about 3 years roughly 38% of the time (56 of 146 real cases studied) -- but no tested signal reliably predicts WHICH specific ones will. This is descriptive history only, not a prediction for this asset, not guaranteed, and not financial advice.">💎 Long-term potential ('+ltp.daysSinceLow+'d since low)</span>';
        }
        var pf = r.profit;
        var profitNote = pf
          ? '<span class="profit-note'+(pf.grower?' grower':'')+'" title="From SEC filings through the quarter ending '+esc(pf.latestQuarterEnd||'')+'. Net profit over the last four quarters, and growth on the four before.">'
            +(num(pf.ttmNi)?(pf.ttmNi>0?'Profitable, ':'Loss-making, ')+fmtUsd(pf.ttmNi)+' net over 4 quarters':'Profit n/a')
            +(num(pf.prevNi)&&pf.prevNi<=0&&num(pf.ttmNi)&&pf.ttmNi>0?' (turned profitable this year)':num(pf.niGrowth)?' ('+fmtGrowth(pf.niGrowth)+' on the year before)':'')
            +(num(pf.revGrowth)?' &middot; revenue '+fmtGrowth(pf.revGrowth):'')
            +(pf.grower?' &middot; <b>profit grower</b>':'')+'</span>'
          : '';
        var moves = r.dailyMoves;
        var moveNote = moves
          ? '<span class="move-note" title="Computed from the archived daily bars for this asset ('+moves.samples+' daily moves).">1d '+(moves.highestGain.pct>=0?'+':'')+moves.highestGain.pct.toFixed(1)+'% ('+fmtPrice(moves.highestGain.dollar)+') '+esc(moves.highestGain.date||'')+' · low '+moves.highestLoss.pct.toFixed(1)+'% ('+fmtPrice(moves.highestLoss.dollar)+') '+esc(moves.highestLoss.date||'')+' · median |move| '+moves.medianAbsPct.toFixed(2)+'%</span>'
          : '';
        var directionMark = rowSide==='long'
          ? '<span class="dir-arrow dir-up" title="Leaning up">▲</span>'
          : rowSide==='short'
            ? '<span class="dir-arrow dir-down" title="Leaning down">▼</span>'
            : '<span class="dir-arrow dir-neutral" title="No directional edge has been demonstrated">— WITHHELD</span>';
        var conf = r.conf ? '<span class="conf">'+r.conf.agree+'/'+r.conf.total+' '+(rowSide==='withheld'?'screen factors':'aligned')+'</span>' : '';
        if(rowSide!=='withheld'&&r.confidence){
          conf+='<span class="conf" title="One-sided conservative estimate after requiring both this asset’s own record and matching score calibration; not a guarantee">conservative win estimate '+Math.round(r.confidence.conservative_win_rate*100)+'% · '+Math.round(r.confidence.conservative_edge*100)+'pts over baseline</span>';
        }
        var horizon = rowSide==='withheld'
          ? '<span class="horizon hz-meth" title="A trade-resolution timeframe is not shown without a validated direction call">timeframe withheld</span>'
          : r.horizon ? '<span class="horizon hz-hist" title="Based on this exact setup family&#39;s independent historical outcomes by horizon">'+esc(r.horizon.label)+' ✓</span>' : '';
        var abstain = rowSide==='withheld' ? '<span class="abstain-note">'+esc(abstentionText(r,cfg.withheldReason))+'</span>' : '';
        var rangeTitle = "Band width from this asset's independent historical move size at this validated horizon";
        var referencePrice=r.analysis&&isFinite(r.analysis.reference_price)?' Model reference price '+fmtPrice(r.analysis.reference_price)+' at '+esc(r.analysis.analyzed_at||'the model build')+'.':'';
        var range = rowSide==='withheld'
          ? '<span class="dim" title="A projected price band is not shown without a validated current setup">withheld</span>'
          : r.range ? '<span class="range '+(r.range.basis==='historical'?'hz-hist':'hz-meth')+'" title="'+rangeTitle+'. This is an expected-move band, not an exact top, bottom, target, or stop.'+referencePrice+'">'+fmtPrice(r.range.low)+'–'+fmtPrice(r.range.high)+'</span>' : '<span class="dim">—</span>';
        h+='<tr class="in" style="animation-delay:'+(i*30)+'ms" data-symbol="'+esc(r.symbol)+'" data-name="'+esc(String(r.name||'').toLowerCase())+'" data-tags="'+esc(tagText)+'" data-class="'+cfg.assetClass+'"'+(r.id?' data-coin="'+esc(r.id)+'"':'')+'>'
          +'<td class="rk">#'+(i+1)+'</td>'
          +'<td class="asset">'+symHtml+name+utags+flipNote+'<details class="asset-details"><summary>Asset details</summary><div>'+why+topInd+coil+quality+rotation+ltpNote+profitNote+moveNote+'</div></details></td>'
          +'<td class="live-price-cell" data-at="'+boardObservation(r)+'" data-label="Price" ><span class="live-price">'+fmtPrice(r.price)+'</span>'+(cfg.assetClass==='crypto'?quoteTime(r):'')+'</td>'
          +'<td class="live-chg-cell '+pctCls(r.chg24h)+'" data-label="24h"><span class="live-chg">'+fmtPct(r.chg24h)+'</span></td>'
          +'<td class="'+pctCls(r.chg7d)+'" data-label="7d">'+fmtPct(r.chg7d)+'</td>'
          +'<td class="'+rsiCls(r.rsi)+'" data-label="RSI">'+(r.rsi!=null?r.rsi.toFixed(0):'—')+'</td>'
          +'<td data-label="Range">'+range+'</td>'
          +'<td class="sig-td" data-label="Screen"><span class="sigcell"><span class="sigrow">'+meter(r.score)+'<span class="score">'+r.score+'</span>'+directionMark+'</span>'+conf+horizon+(abstain?'<details class="evidence-details"><summary>Why withheld</summary>'+abstain+'</details>':'')+'</span></td>'
          +'</tr>';
      });
    } else {
      h+='<tr><td colspan="8" style="text-align:left;padding:16px 10px;color:var(--dim)">No qualifying setups this hour.</td></tr>';
    }
    // Shown by applyScreenFilters() when a search hides every row in this
    // board, so a filtered board never reads as an empty one.
    h+='<tr class="filter-empty" hidden><td colspan="8" style="text-align:left;padding:16px 10px;color:var(--dim)">No asset on this board matches the current search.</td></tr>';
    h+='</tbody></table></div>'+PANEL_END;
    // The wrapper is what the asset-class filter hides, and what the search
    // counts rows within -- boards are emitted in three different shapes
    // (paired, solo watchlist, filtered) and this gives all of them one handle.
    return '<div class="board-slot" data-board-class="'+cfg.assetClass+'" data-board-id="'+cfg.boardId+'">'+h+'</div>';
  }

  // Assembled as four labelled zones rather than one long column: what the
  // engine got wrong, what it is screening now, what it always watches, and
  // the backward-looking timing measurements. Every heavy table is a panel
  // that remembers whether this visitor had it open.
  function renderBoards(d){
    var b='';
    var cs=d.classSkill||{};
    // Missing evidence is not permission to publish. This UI gate is a second
    // fail-closed layer over abstainBoards, and also protects clients viewing a
    // payload written by an older build that did not strip the row directions.
    var cryptoCallsWithheld=!(cs.crypto&&cs.crypto.proven===true);
    var stockCallsWithheld=!(cs.stock&&cs.stock.proven===true);
    var cryptoWithheldReason=cryptoCallsWithheld&&cs.crypto?'no-demonstrated-edge':'insufficient-evidence';
    var stockWithheldReason=stockCallsWithheld&&cs.stock?'no-demonstrated-edge':'insufficient-evidence';

    // ---- Zone 1: retrospective ---------------------------------------------
    // The overview prominently summarizes missed moves. The full audit leads
    // the Research view, retaining its counts, explanations, and saved panel
    // state without filling the initial screen with every historical episode.
    // Renders nothing until the daily job runs.
    if(d.retrospective && d.retrospective.patterns && d.retrospective.patterns.length){
      var rt = d.retrospective;
      var causeLabel = {
        'out-of-universe':'Absent from the pre-move scored universe',
        'filtered-out':'Legacy: dropped by size/volume floors',
        'unranked':'Scored, but never reached a board',
        'withheld':'Surfaced, but direction withheld for insufficient evidence',
        'conflicted':'Both directions were published at once',
        'wrong-side':'Called, on the opposite side',
        'late':'Called, but only after the move had run',
        'caught':'Called before the move'
      };
      var totalN = rt.patterns.reduce(function(a,p){return a+p.n;},0) || 1;
      var caughtN = rt.patterns.reduce(function(a,p){return a+(p.cause==='caught'?p.n:0);},0);
      var worst = rt.patterns.filter(function(p){return p.cause!=='caught';})
        .sort(function(x,y){return y.n-x.n;})[0];
      var rtMeta = '<b>'+(totalN-caughtN)+'</b> / '+totalN+' MISSED'
        + (worst ? ' &middot; <span class="amber-t">'+esc(String(worst.cause))+'</span>' : '');
      var pRows = rt.patterns.map(function(p){
        var pct = p.share!=null ? p.share*100 : (p.n/totalN*100);
        var isGood = p.cause==='caught';
        return '<div class="rt-row">'
          +'<span class="rt-cause'+(isGood?' rt-good':'')+'">'+esc(causeLabel[p.cause]||p.cause)+'</span>'
          +'<span class="rt-bar"><span class="rt-fill'+(isGood?' rt-fill-good':'')+'" style="width:'+pct.toFixed(1)+'%"></span></span>'
          +'<span class="rt-n">'+p.n+' <span class="dim">('+pct.toFixed(0)+'%)</span></span>'
          +'<span class="rt-avail" title="Average % still available between the first detectable volume tell and the peak. This is what a miss actually cost: a move only detectable at its own top cost nothing.">'
            +(p.avgAvailablePct!=null? (p.avgAvailablePct>=0?'+':'')+p.avgAvailablePct.toFixed(1)+'%' : '<span class="dim">&mdash;</span>')+'</span>'
          +'<span class="rt-lead" title="Average hours between the first detectable tell and the peak.">'
            +(p.avgLeadHours!=null? Math.round(p.avgLeadHours)+'h' : '<span class="dim">&mdash;</span>')+'</span>'
        +'</div>';
      }).join('');
      var eRows = (rt.recent||[]).slice(0,8).map(function(r){
        var tell = r.detected
          ? '<span class="rt-tell" title="Quote volume and trade count both lifted clear of their 48-hour trailing medians into a rising bar, at this time.">vol '+(r.surgeRatio!=null?r.surgeRatio.toFixed(1):'?')+'x'
            +(r.tradeRatio!=null?' &middot; '+r.tradeRatio.toFixed(1)+'x trades':'')+'</span>'
            +(r.leadHours!=null?'<span class="rt-lead-inline">'+Math.round(r.leadHours)+'h before peak</span>':'')
          : '<span class="dim">no advance volume tell</span>';
        return '<div class="rt-ep">'
          +'<span class="rt-sym">'+esc(r.symbol)+'</span>'
          +'<span class="rt-move '+(r.movePct>=0?'up':'down')+'">'+(r.movePct>=0?'+':'')+r.movePct.toFixed(1)+'%</span>'
          +'<span class="rt-tag rt-tag-'+esc(String(r.cause))+'">'+esc(causeLabel[r.cause]||r.cause)+'</span>'
          +tell
          +(r.gainToPeakPct!=null && r.detected ? '<span class="rt-avail-inline" title="Available from the first tell to the peak.">+'+r.gainToPeakPct.toFixed(1)+'% available</span>' : '')
        +'</div>';
      }).join('');
      b+='<section data-dashboard-view="research" hidden>'+zoneHead('learning','Engine retrospective','Failures counted, not argued')
        +'<div class="zone">'
        +panelStart({id:'retrospective', tone:'learn', open:true,
          eyebrow:'LEARNING &middot; <b>RETROSPECTIVE</b>',
          title:'What moved, and why it was missed', meta:rtMeta})
        +'<p class="rt-sub">Every large move is checked back against what the engine believed at the time, and against Binance global hourly bars to find the earliest hour the move was detectable. Failure causes are counted so the dominant one can be fixed, rather than argued about. This is the engine marking its own homework.</p>'
        +'<div class="rt-table">'
          +'<div class="rt-row rt-hdr"><span class="rt-cause">Cause</span><span class="rt-bar"></span><span class="rt-n">Episodes</span><span class="rt-avail">Avg available</span><span class="rt-lead">Avg lead</span></div>'
          +pRows
        +'</div>'
        +(eRows?'<div class="rt-eps"><div class="rt-eps-h">Most recent episodes</div>'+eRows+'</div>':'')
        +PANEL_END
        +'</div></section>';
    }

    // Coin rotation on paper (scripts/coin-rotation.mjs): the one pattern the
    // cadence study found, logged live with no money on it (docs/CADENCE.md).
    var cr=d.coinRotation;
    if(cr&&(cr.status==='live'||cr.status==='stale')&&cr.horizons){
      var crPct=function(x,dp){return typeof x==='number'&&isFinite(x)?(x>=0?'+':'')+(x*100).toFixed(dp==null?2:dp)+'%':'n/a';};
      var crT=function(t){return typeof t==='number'&&isFinite(t)?'t '+t.toFixed(2):'';};
      var crEv=cr.evidence||{};
      var crRows=[2,40].map(function(k){
        var h=cr.horizons[k]||cr.horizons[String(k)];
        if(!h)return '';
        var rec=h.record||{},cur=h.current,ev=crEv[k]||crEv[String(k)]||{};
        var live=rec.cohorts?crPct(rec.netPerCohort)+' a round, about '+crPct(rec.netPerYear,1)+' a year ('+rec.cohorts+' round'+(rec.cohorts===1?'':'s')+' since '+esc(rec.since||'')+(crT(rec.t)?', '+crT(rec.t):'')+')'
          :'none scored yet ('+(h.open||0)+' open)';
        var hist=function(p){var e=ev[p]||{};return e.netPerYear==null?'n/a':crPct(e.netPerYear,1)+' a year'+(crT(e.t)?' ('+crT(e.t)+')':'');};
        var names=function(list){return (list||[]).map(function(x){return esc(x[0])+' '+crPct(x[1],1);}).join(', ')||'n/a';};
        return '<div class="bh-row" data-cr="'+k+'"><span class="bh-sym">'+k+'-day</span>'
          +'<span class="bh-cell" data-l="Live, after costs">'+live+(h.state==='paying'?' <b>clearing its costs</b>':'')+'</span>'
          +'<span class="bh-cell" data-l="2021-23 replay">'+hist('2021-23')+'</span>'
          +'<span class="bh-cell" data-l="2024-26 replay">'+hist('2024-26')+'</span>'
          +'<span class="bh-cell" data-l="Now holding: the laggards">'+(cur?names(cur.laggards)+' <span class="muted">('+cur.nLaggards+' in all, to '+esc(cur.maturesOn)+')</span>':'n/a')+'</span>'
          +'<span class="bh-cell" data-l="Now short: the leaders">'+(cur?names(cur.leaders)+' <span class="muted">('+cur.nLeaders+' in all)</span>':'n/a')+'</span></div>';
      }).join('');
      var crAgo=function(iso){var hh=(Date.now()-Date.parse(iso))/3600000;return !isFinite(hh)?'':(hh<1?'within the hour':Math.round(hh)+'h ago');};
      b+='<section data-dashboard-view="research" hidden>'+zoneHead('rotation','Coin rotation, on paper','Logged live, never traded')
        +'<div class="zone">'
        +panelStart({id:'coinRotation', tone:'learn', open:true,
          eyebrow:'RESEARCH &middot; <b>COIN ROTATION</b>',
          title:'Does holding the laggards against the leaders pay again?',
          meta:'daily, the 100 most-traded Binance coins &middot; last run '+esc(crAgo(cr.lastRunAt))+(cr.status==='stale'?' &middot; <span class="amber-t">stale</span>':'')})
        +'<div class="xp-banner" role="note"><b>On paper only.</b> Each UTC day the 100 most-traded coins on Binance are split by their move against the rest of the market over the last 2 days, and separately the last 40: the laggards are held, the leaders sold short. Each round is scored when its days are up, after 0.2% costs. Replayed on these coins since 2021, the 2-day version never paid after costs and the 40-day version did, in both halves; but the replay only sees coins still listed today, which flatters holding laggards. This live record has no such bias. A phone alert goes out only if a horizon clears its costs on its live record (t of 2 or more over 4 months of 2-day rounds, or a year of 40-day ones). Not a trade, not financial advice.</div>'
        +'<div class="bh-list"><div class="bh-head"><span>Horizon</span><span>Live, after costs</span><span>2021-23 replay</span><span>2024-26 replay</span><span>Now holding: the laggards</span><span>Now short: the leaders</span></div>'+crRows+'</div>'
        +'<div class="dr-note">Moves are each coin&#39;s over the horizon against the other 99, as of the round&#39;s formation day. Replays: '+esc(crEv.universe||'')+', the same rules and costs.</div>'
        +PANEL_END
        +'</div></section>';
    }

    // ---- Zone 2: the live screens ------------------------------------------
    // The four directional boards, paired long/short per asset class, are the
    // reason the page exists, so they lead and they open by default.
    b+='<section data-dashboard-view="screens" hidden>'+zoneHead('screens','Live screens','Rebuilt hourly · crypto and US equities')+'<div class="zone">';
    b+=classCarriedBanner('crypto',d.crypto);
    b+=classWithheldBanner('crypto',cs.crypto);
    b+='<div class="board-pair">'
      +boardHtml({side:'long', assetClass:'crypto', boardId:'crypto-long', eyebrow:'CRYPTO &middot; <b>LONG SIDE</b>', title:'Breakout watch', callsWithheld:cryptoCallsWithheld, withheldReason:cryptoWithheldReason}, d.crypto.breakout, d.crypto.universe)
      +boardHtml({side:'short', assetClass:'crypto', boardId:'crypto-short', eyebrow:'CRYPTO &middot; <b>RISK SIDE</b>', title:'Breakdown risk', callsWithheld:cryptoCallsWithheld, withheldReason:cryptoWithheldReason}, d.crypto.breakdown, d.crypto.universe)
      +'</div>';
    b+=classCarriedBanner('stock',d.stocks);
    b+=classWithheldBanner('stock',cs.stock);
    b+='<div class="board-pair">'
      +boardHtml({side:'long', assetClass:'stock', boardId:'stock-long', eyebrow:'US EQUITIES &middot; <b>LONG SIDE</b>', title:'Breakout watch', callsWithheld:stockCallsWithheld, withheldReason:stockWithheldReason}, d.stocks.breakout, d.stocks.universe)
      +boardHtml({side:'short', assetClass:'stock', boardId:'stock-short', eyebrow:'US EQUITIES &middot; <b>RISK SIDE</b>', title:'Breakdown risk', callsWithheld:stockCallsWithheld, withheldReason:stockWithheldReason}, d.stocks.breakdown, d.stocks.universe)
      +'</div>';
    b+='</div></section>';

    // ---- Zone 3: standing watchlists ---------------------------------------
    // Not this hour's output: lists that are tracked regardless of score. The
    // long-term-potential boards are descriptive history, so they start shut
    // and carry their disclaimer inside, where the rows are.
    var watch='';
    // Big-move watch (scripts/big-move-watch.py): the coins most likely to
    // move >= 12% either way in the next two days, across every archived coin
    // -- including the ones outside the ranked universe, where half of all
    // missed moves were. Direction is not forecastable and the panel says so.
    var bmw=d.bigMoveWatch;
    if(bmw&&bmw.watch&&bmw.watch.length){
      var bmPct=function(x,signed){return typeof x==='number'&&isFinite(x)?(signed&&x>=0?'+':'')+x.toFixed(1)+'%':'—';};
      var bmRows=bmw.watch.map(function(r){
        return '<div class="bh-row" data-bmw="'+esc(r.symbol)+'"><span class="bh-sym">'+r.rank+'. '+esc(r.symbol)+'</span>'
          +'<span class="bh-cell" data-l="Chance of a 12%+ move">'+Math.round(r.p*100)+'%</span>'
          +'<span class="bh-cell" data-l="Last day">'+bmPct(r.move_today_pct,true)+'</span>'
          +'<span class="bh-cell" data-l="5 days">'+bmPct(r.r5_pct,true)+'</span>'
          +'<span class="bh-cell" data-l="Daily volatility">'+bmPct(r.vol20_pct)+'</span>'
          +'<span class="bh-cell" data-l="Volume vs usual">'+(typeof r.volume_ratio==='number'?r.volume_ratio.toFixed(1)+'×':'—')+'</span></div>';
      }).join('');
      var lv=bmw.live||{};
      var liveLine=lv.days?'<b>Live record</b>: '+Math.round((lv.hitRate||0)*100)+'% of watched coins moved 12%+ within two days, against '+Math.round((lv.baseRate||0)*100)+'% of all coins on the same days ('+lv.days+' day'+(lv.days===1?'':'s')+(typeof lv.t==='number'?', t='+lv.t.toFixed(2):'')+').'
        +(typeof bmw.recall==='number'?' '+Math.round(bmw.recall*100)+'% of all 12%+ movers on those days were on the watch the day before.':'')
        :'<b>Live record</b>: starts with this list; each day is scored against every coin once its two days are over.';
      watch+=panelStart({id:'bigMoveWatch',tone:'watch',open:true,
          eyebrow:'CRYPTO &middot; <b>BIG-MOVE WATCH</b>',
          title:'Most likely to move 12%+ in the next two days',
          meta:'from the '+esc(bmw.asOf||'')+' close · direction unknown'+(bmw.status==='stale'?' · <span class="amber-t">stale</span>':'')})
        +'<div class="xp-banner" role="note"><b>Size, not direction.</b> These coins are the likeliest of every archived coin to move 12% or more <b>either way</b> over the next two days. Studied on 330,100 coin-days and walked forward over nine half-years, the daily top 10 did so 30% of the time against 8.6% for a typical coin; which way they move is not forecastable (52% of the flagged movers rose). Not a buy or sell signal, not financial advice.</div>'
        +'<div class="bh-list"><div class="bh-head"><span>Coin</span><span>Chance of a 12%+ move</span><span>Last day</span><span>5 days</span><span>Daily volatility</span><span>Volume vs usual</span></div>'+bmRows+'</div>'
        +'<div class="dr-note">'+liveLine+' '+esc(bmw.statusNote||'')+'</div>'
        +PANEL_END;
    } else if(bmw&&bmw.status&&bmw.status!=='live'){
      watch+=panelStart({id:'bigMoveWatch',tone:'watch',open:false,eyebrow:'CRYPTO &middot; BIG-MOVE WATCH',title:'Most likely to move 12%+ in the next two days',meta:esc(bmw.status)})
        +'<div class="dr-note">The big-move watch has not published a list yet ('+esc(bmw.status)+').</div>'+PANEL_END;
    }
    // Decoupling watch (scripts/decoupling-watch.mjs): the 40 largest coins,
    // hourly, when one pulls away from the market on volume that is its own.
    // Size of the next move, not its direction, and the panel says so. Every
    // rate quoted comes from the payload's evidence block, not from here.
    var dcw=d.decouplingWatch;
    if(dcw&&(dcw.status==='live'||dcw.status==='stale')){
      var dcPct=function(x){return typeof x==='number'&&isFinite(x)?(x>=0?'+':'')+x.toFixed(1)+'%':'n/a';};
      // A setup is seen when its bar closes, an hour after the cast_at it is keyed on.
      var dcAgo=function(iso,lagH){var h=(Date.now()-Date.parse(iso))/3600000-(lagH||0);return !isFinite(h)?'':(h<1?'within the hour':Math.round(h)+'h ago');};
      var dcRange=function(xs){if(!xs||xs.length<2)return 'n/a';var a=Math.round(Math.min(xs[0],xs[1])*100),b=Math.round(Math.max(xs[0],xs[1])*100);return a===b?a+'%':a+'-'+b+'%';};
      var dcEv=dcw.evidence||{},dcA=dcEv.ahead||{},dcB=dcEv.behind||{};
      var dcRows=(dcw.recent||[]).map(function(r){
        var next=r.big==null?'<span class="muted">scored 24h after</span>'
          :(r.big?'moved '+dcPct(r.outcome_excess_pct)+' vs market':'no big move ('+dcPct(r.outcome_excess_pct)+')');
        var vol=(typeof r.volume_ratio==='number'?r.volume_ratio.toFixed(1)+'&times;':'n/a')
          +(typeof r.rel_volume==='number'?' <span class="muted">('+r.rel_volume.toFixed(1)+'&times; typical coin)</span>':'');
        return '<div class="bh-row" data-dcw="'+esc(r.symbol)+'"><span class="bh-sym">'+esc(r.symbol)+'</span>'
          +'<span class="bh-cell" data-l="Side">'+(r.side>0?'pulling ahead':'falling behind')+'</span>'
          +'<span class="bh-cell" data-l="Seen">'+dcAgo(r.cast_at,1)+'</span>'
          +'<span class="bh-cell" data-l="8h vs market">'+dcPct(r.excess_pct)+'</span>'
          +'<span class="bh-cell" data-l="Volume vs usual">'+vol+'</span>'
          +'<span class="bh-cell" data-l="Market 8h">'+dcPct(r.market_pct)+'</span>'
          +'<span class="bh-cell" data-l="Open interest 8h">'+dcPct(r.oi_change_pct)+'</span>'
          +'<span class="bh-cell" data-l="Next 24h">'+next+'</span></div>';
      }).join('');
      var dcRec=function(label,rec){
        return rec&&rec.scored?'<b>'+label+'</b>: '+Math.round((rec.hitRate||0)*100)+'% moved 5% or more further from the market within a day, against '+Math.round((rec.baseRate||0)*100)+'% of all the coins over the same hours ('+rec.scored+' setup'+(rec.scored===1?'':'s')+(typeof rec.t==='number'?', t='+rec.t.toFixed(2):'')+').'
          :'<b>'+label+'</b>: none scored yet.';
      };
      var dcl=dcw.live||{},dcLA=dcl.ahead||{},dcLB=dcl.behind||{};
      var dcLive=(dcLA.scored||dcLB.scored)?dcRec('Pulling ahead, live',dcLA)+'<br>'+dcRec('Falling behind, live',dcLB)
        :'<b>Live record</b>: none scored yet. Each setup is scored 24 hours after it appears, against every coin over the same hours.';
      var dcPush=dcw.notifying===false?'Phone alerts are paused: '+esc(dcw.statusNote||'the live record trails the same hours')+'.'
        :'Phone alerts are on for coins pulling ahead.';
      watch+=panelStart({id:'decouplingWatch',tone:'watch',open:!!dcRows,
          eyebrow:'CRYPTO &middot; <b>PULLING AWAY FROM THE MARKET</b>',
          title:'Large coins breaking away from the market on volume of their own',
          meta:'hourly, the 40 largest coins &middot; last run '+esc(dcAgo(dcw.lastRunAt))+(dcw.status==='stale'?' &middot; <span class="amber-t">stale</span>':'')})
        +'<div class="xp-banner" role="note"><b>A heads-up, not a direction.</b> A coin appears here when, over the last 8 hours, it traded at least 3&times; its usual volume, at least twice the typical large coin&#39;s surge, and moved at least 2 of its usual swings away from the market. HBAR met it at the 08:00 UTC close on 2026-09-28, when it was up 1% on the day; it was up 31% by 17:00 while the other large coins fell 4%. '
          +'Over two years of the largest coins, '+dcRange(dcA.hitRate)+' of coins pulling ahead then moved 5% or more further from the market within a day, against '+dcRange(dcA.baseRate)+' of all of them over the same hours. '
          +'For coins falling behind it was '+dcRange(dcB.hitRate)+' against '+dcRange(dcB.baseRate)+', and only the second year of that held up, so those are shown here but never sent to your phone. '
          +'Which way the move goes is not predictable: about two in three big moves were up, yet the typical next day gave a little back. Not a buy or sell signal, not financial advice.</div>'
        +(dcRows?'<div class="bh-list"><div class="bh-head"><span>Coin</span><span>Side</span><span>Seen</span><span>8h vs market</span><span>Volume vs usual</span><span>Market 8h</span><span>Open interest 8h</span><span>Next 24h</span></div>'+dcRows+'</div>'
          :'<div class="dr-note">No large coin has pulled away from the market in the last 72 hours.</div>')
        +'<div class="dr-note">'+dcLive+'<br>'+dcPush+'</div>'
        +PANEL_END;
    }
    // Low-cap watch (scripts/lowcap-watch.py, docs/LOWCAP_SPIKES.md): Binance's
    // smallest coins whose trading is likely to surge, and the coins to stay
    // away from. Volume, not direction, and the panel says so. Every rate quoted
    // comes from the payload's evidence block. The spike ranking renders only
    // when its gate is live AND its list arrived (lowcap-watch.py SPIKE_GATE);
    // until then the panel states that it is being logged and nothing more.
    var lcw=d.lowcapWatch;
    if(lcw&&(lcw.status==='live'||lcw.status==='stale')&&lcw.inflowWatch){
      var lcPct=function(x,signed){return typeof x==='number'&&isFinite(x)?(signed&&x>=0?'+':'')+Math.round(x*100)+'%':'n/a';};
      var lcUsd=function(x){return typeof x!=='number'||!isFinite(x)?'n/a':x>=1e6?'$'+(x/1e6).toFixed(1)+'M':'$'+Math.max(1,Math.round(x/1e3))+'k';};
      var lcKorea=function(k){return k==='krw'?'on Upbit KRW':k==='btc-usdt-only'?'Upbit BTC/USDT only':'not on Upbit';};
      var lcRow=function(r,attr){
        return '<div class="bh-row" data-'+attr+'="'+esc(r.symbol)+'"><span class="bh-sym">'+r.rank+'. '+esc(r.symbol)+(r.name?'<span class="pg-name">'+esc(r.name)+'</span>':'')+'</span>'
          +'<span class="bh-cell" data-l="Market cap">'+lcUsd(r.mcap)+'</span>'
          +'<span class="bh-cell" data-l="30 days">'+lcPct(r.mom30,true)+'</span>'
          +'<span class="bh-cell" data-l="Volume vs usual">'+(typeof r.volRatio==='number'&&isFinite(r.volRatio)?r.volRatio.toFixed(1)+'&times;':'n/a')+'</span>'
          +'<span class="bh-cell" data-l="Buying that lifts it 20%">'+lcUsd(r.lift20Usd)+'</span>'
          +'<span class="bh-cell" data-l="Korea">'+lcKorea(r.korea)+'</span></div>';
      };
      var lcHead='<div class="bh-head"><span>Coin</span><span>Market cap</span><span>30 days</span><span>Volume vs usual</span><span>Buying that lifts it 20%</span><span>Korea</span></div>';
      var lcEv=lcw.evidence||{},lcIn=lcEv.inflow||{},lcSp=lcEv.spike||{},lcEp=lcEv.episodes||{},lcE=lcEv.events||{},lcWf=lcEv.walkForward||{};
      var lcU=lcw.universe||{},lcLive=lcw.live||{},lcLI=lcLive.inflow||{},lcLS=lcLive.spike||{};
      var lcInflow=lcw.inflowWatch.status==='live'?(lcw.inflowWatch.list||[]):[];
      var lcRows=lcInflow.map(function(r){return lcRow(r,'lcw');}).join('');
      var lcSpikeLive=!!(lcw.spike&&lcw.spike.status==='live'&&lcw.spike.list&&lcw.spike.list.length);
      var lcMon=(lcE.monitoring||{}).post90||{},lcUpw=(lcE.upbitCaution||{}).post90||{};
      var lcAvoid=(lcw.avoid||[]).map(function(a){
        return '<span class="subtle-chip" data-lca="'+esc(a.symbol)+'" title="'+esc((a.reasons||[]).join('; '))+'">'+esc(a.symbol)+' &middot; '+esc((a.reasons||[]).join(', '))+'</span>';
      }).join('');
      var lcRecord=lcLI.cohorts?'<b>Live record</b>: the top 10 saw their volume triple '+Math.round((lcLI.top10||0)*100)+'% of the time, against '+Math.round((lcLI.base||0)*100)+'% of all the low caps on the same days ('+lcLI.cohorts+' day'+(lcLI.cohorts===1?'':'s')+(typeof lcLI.t==='number'?', t='+lcLI.t.toFixed(2):'')+').'
        :'<b>Live record</b>: starts with this list; each day is scored 30 days later against every low cap of that day.';
      var lcSpikeNote=lcSpikeLive?'':'<div class="dr-note"><b>Not shown: which low caps will double.</b> A second ranking, of the low caps most likely to close at twice today&#39;s price within 90 days, is logged every day but kept off this page. In the study its top 10 did so '+Math.round((lcSp.top10Rate||0)*100)+'% of the time against '+Math.round((lcSp.baseRate||0)*100)+'%, an edge too small to publish on a backtest. It appears here only if its own live record beats the low-cap average after costs (t of '+((lcw.spike&&lcw.spike.gate&&lcw.spike.gate.minT)||2)+' or more over '+((lcw.spike&&lcw.spike.gate&&lcw.spike.gate.minCohorts)||180)+' days). '+(lcLS.cohorts?'Scored so far: '+lcLS.cohorts+' day'+(lcLS.cohorts===1?'':'s')+'.':'Nothing scored yet; the first outcomes come 90 days after the first list.')+'</div>';
      watch+=panelStart({id:'lowcapWatch',tone:'watch',open:!!lcRows,
          eyebrow:'CRYPTO &middot; <b>LOW CAPS</b>',
          title:'Binance low caps where trading is likely to surge',
          meta:'from the '+esc(lcw.asOf||'')+' close &middot; '+(lcU.lowcaps||0)+' coins under '+lcUsd(lcU.mcapCeiling)+' &middot; direction unknown'+(lcw.status==='stale'?' &middot; <span class="amber-t">stale</span>':'')})
        +'<div class="xp-banner" role="note"><b>Volume, not direction.</b> Of the '+(lcU.lowcaps||0)+' smallest coins on Binance (the bottom 40% by market cap), these are the likeliest to see their trading volume triple over the next 30 days. '
          +'Walked forward over '+(lcWf.anchors||0)+' dates ('+esc(lcWf.from||'')+' to '+esc(lcWf.to||'')+'), the daily top 10 did so '+Math.round((lcIn.top10Rate||0)*100)+'% of the time against '+Math.round((lcIn.baseRate||0)*100)+'% of all low caps. Whether the price follows is not forecast. '
          +'Low caps that explode usually give it back: of '+(lcEp.count||0)+' runs of 3&times; or more since '+esc(lcEp.since||'2019')+', the typical coin was '+Math.round(Math.abs(lcEp.medianAfter90||0)*100)+'% below its peak 90 days later. Not a buy signal, not financial advice.</div>'
        +(lcRows?'<div class="bh-list">'+lcHead+lcRows+'</div>'
          :'<div class="dr-note">'+(lcw.inflowWatch.status==='demoted'?'The list is paused: its live record trails the low-cap average.':'No low cap qualifies today.')+'</div>')
        +(lcSpikeLive?'<div class="dr-note"><b>Most likely to double within 90 days</b> (cleared its live-record gate).</div><div class="bh-list">'+lcHead+lcw.spike.list.map(function(r){return lcRow(r,'lcs');}).join('')+'</div>':'')
        +'<div class="dr-note">'+lcRecord+' &ldquo;Buying that lifts it 20%&rdquo; is the dollars on Binance&#39;s order book between today&#39;s price and 20% above it; the same coins trade far more than that every day, so a lift rarely holds on its own.</div>'
        +(lcAvoid?'<div class="dr-note"><b>Stay away from</b>: coins under Binance&#39;s monitoring tag (the typical one ran '+Math.round(Math.abs(lcMon.median||0)*100)+'% behind the market over the next 90 days, '+(lcMon.n||0)+' cases), Upbit&#39;s warning designation ('+Math.round(Math.abs(lcUpw.median||0)*100)+'% behind, '+(lcUpw.n||0)+' cases) or an announced Binance delisting. Fan tokens are left out of the list above.</div><div class="lc-avoid">'+lcAvoid+'</div>':'')
        +lcSpikeNote
        +((lcw.notes&&lcw.notes.length)?'<div class="dr-note">'+lcw.notes.map(esc).join(' &middot; ')+'</div>':'')
        +PANEL_END;
    } else if(lcw&&lcw.status==='awaiting-first-run'){
      watch+=panelStart({id:'lowcapWatch',tone:'watch',open:false,eyebrow:'CRYPTO &middot; LOW CAPS',title:'Binance low caps where trading is likely to surge',meta:'awaiting first run'})
        +'<div class="dr-note">The low-cap watch has not published a list yet.</div>'+PANEL_END;
    }
    if(d.crypto.favorites && d.crypto.favorites.length){
      watch+=boardHtml({side:'favorites', assetClass:'crypto', boardId:'crypto-favorites', eyebrow:'CRYPTO &middot; <b>FAVORITES</b>', title:'Always tracked', callsWithheld:cryptoCallsWithheld, withheldReason:cryptoWithheldReason}, d.crypto.favorites, d.crypto.favorites.length);
    }
    var ltpNoteCrypto='<div class="xp-banner" role="note"><b>Not a recommendation, not guaranteed, not financial advice.</b> Long-term candidates are descriptive historical lows only; no tested signal reliably predicts which specific asset will recover. At most 20 are shown, ranked by how deep the fall was and how long the low has held.</div>';
    var ltpNoteStock='<div class="xp-banner" role="note"><b>Historical context only.</b> These equities are near a fresh long-term low; the list is not a recovery forecast or recommendation. At most 20 are shown, ranked by how deep the fall was and how long the low has held.</div>';
    if(d.crypto.longTermPotential && d.crypto.longTermPotential.length){
      watch+=boardHtml({side:'favorites', assetClass:'crypto', boardId:'crypto-ltp', open:false, note:ltpNoteCrypto, eyebrow:'CRYPTO &middot; <b>LONG-TERM POTENTIAL</b>', title:'Possible multi-month/year lows', callsWithheld:cryptoCallsWithheld, withheldReason:cryptoWithheldReason}, d.crypto.longTermPotential, d.crypto.longTermPotential.length);
    }
    if(d.stocks.longTermPotential && d.stocks.longTermPotential.length){
      watch+=boardHtml({side:'favorites', assetClass:'stock', boardId:'stock-ltp', open:false, note:ltpNoteStock, eyebrow:'EQUITIES &middot; <b>LONG-TERM POTENTIAL</b>', title:'Possible multi-month/year lows', callsWithheld:stockCallsWithheld, withheldReason:stockWithheldReason}, d.stocks.longTermPotential, d.stocks.longTermPotential.length);
    }
    b+='<section data-dashboard-view="watchlists" hidden>'+zoneHead('watchlists','Watchlists','Tracked regardless of this hour’s score')+'<div class="zone">'+(watch||'<div class="dashboard-empty">No watchlist rows are available in this update.</div>')+'</div></section>';

    // ---- Zone 4: timing and range ------------------------------------------
    // All three are backward-looking measurement, none of them is a call, and
    // none is what a first-time visitor came for -- so they group together at
    // the foot of the page and start collapsed behind summaries that state
    // their own headline.
    var timing='';

    // Link hourly touch probabilities to the separate daily study.
    timing+=renderExpectedMovePanel(d.expectedMove,d.closeStudy);
    timing+=renderCloseStudy(d.closeStudy);
    timing+=renderRangeContextPanel(d.rangeContext);

    // Trend, seasonality, cycles, variations and irregular moves for the
    // market and every always-tracked asset (scripts/time-series-research.mjs).
    // Only the volatility band is a forecast -- of the SIZE of the next move --
    // and the panel says so in its own text; nothing here renders a direction.
    var tsr=d.hierarchicalResearch&&d.hierarchicalResearch.timeSeries;
    if(tsr&&tsr.assets&&Object.keys(tsr.assets).length){
      var tsNum=function(x,dg){return typeof x==='number'&&isFinite(x)?x.toFixed(dg==null?1:dg):'—';};
      var tsSigned=function(x,dg){return typeof x==='number'&&isFinite(x)?(x>0?'+':'')+x.toFixed(dg==null?1:dg)+'%':'—';};
      var tsP=function(p){return typeof p!=='number'||!isFinite(p)?'no test':p<0.001?'adj. p&lt;0.001':'adj. p='+p.toFixed(p<0.1?3:2);};
      var tsWindow=function(w){return w.days===365?'1y':w.days+'d';};
      var tsOrdinal=function(n){var v=n%100;return n+(v>=11&&v<=13?'th':({1:'st',2:'nd',3:'rd'})[n%10]||'th');};
      var tsDays=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      var tsBars=function(sizes){
        var keys=tsDays.filter(function(k){return sizes&&typeof sizes[k]==='number'&&isFinite(sizes[k]);});
        if(!keys.length)return '';
        var top=Math.max.apply(null,keys.map(function(k){return sizes[k];}));
        return '<span class="ts-bars" role="img" aria-label="Relative move size by weekday">'+keys.map(function(k){
          return '<i style="height:'+Math.max(10,Math.round(sizes[k]/top*100))+'%" title="'+k+' '+sizes[k].toFixed(2)+'x"></i>';}).join('')+'</span>';
      };
      var tsSize=function(sizes){return tsDays.filter(function(k){return sizes&&typeof sizes[k]==='number';}).map(function(k){return k+' '+sizes[k].toFixed(2)+'×';}).join(' · ');};
      var tsRows=Object.keys(tsr.assets).map(function(sym){
        var a=tsr.assets[sym]||{};
        var head='<span class="bh-sym">'+esc(a.label||sym)+(a.label&&a.label!==sym?' <small>'+esc(sym)+'</small>':'')
          +(a.lastBar?'<br><small class="'+(a.status==='stale'?'amber-t':'')+'">'+(a.status==='stale'?'stale · ':'')+'last close '+esc(a.lastBar)+'</small>':'')+'</span>';
        if(a.status!=='measured'&&a.status!=='stale'){
          var why=a.status==='insufficient-history'?'Not enough daily history yet ('+(a.observations||0)+' daily returns; the models need 250).'
            :a.status==='no-archive'?'No archived daily bars for this series.':'Unavailable this run; no value is inferred.';
          return '<div class="bh-row" data-ts="'+esc(sym)+'">'+head+'<span class="bh-cell" data-l="Status">'+esc(why)+'</span><span class="bh-cell"></span><span class="bh-cell"></span></div>';
        }
        var windows=a.trend&&a.trend.windows||[];
        var clears=windows.filter(function(w){return w.distinguishable;});
        var trend=windows.map(function(w){return tsWindow(w)+' '+tsSigned(w.changePct);}).join(' · ')+'<br>'
          +(clears.length?clears.map(function(w){return tsWindow(w)+' drift clears noise ('+esc(w.direction)+', t='+tsNum(w.tStatistic,2)+', '+tsP(w.adjustedP)+')';}).join('; ')
            :'No window’s drift is distinguishable from noise after correction.');
        var v=a.variations||{},band=v.band||{},sv=(a.seasonality&&a.seasonality.volatility)||{},sd=a.seasonality&&a.seasonality.direction;
        var seasonal=typeof sv.adjustedP==='number'&&sv.adjustedP<0.05
          ?'Move size varies by weekday: '+esc(sv.calmest)+' '+tsNum(sv.calmestRelative,2)+'×, '+esc(sv.busiest)+' '+tsNum(sv.busiestRelative,2)+'× ('+tsP(sv.adjustedP)+')'
          :'No confirmed weekday effect on move size ('+tsP(sv.adjustedP)+')';
        var vol=(v.band?'80% band for '+esc(v.nextSession||'the next session')+': '+tsSigned(band.lowerPct,2)+' to '+tsSigned(band.upperPct,2)
            :'80% band withheld: the daily archive is behind, so no current forecast exists')
          +'<br>Volatility '+esc(v.regime||'unmeasured')+' ('+tsOrdinal(Math.round((v.percentileOfYear||0)*100))+' percentile of the past year); shocks fade by half in '+tsNum(v.halfLifeDays,1)+' days'
          +'<br>'+tsBars(sv.relativeMoveSize)+seasonal;
        var c=a.cycles||{},vr=c.varianceRatio20||{},ir=a.irregular||{},big=ir.largestLast90;
        var cycles=(typeof c.adjustedP==='number'&&c.adjustedP<0.05
            ?'Candidate ~'+tsNum(c.dominantPeriodDays,0)+'-day cycle ('+tsP(c.adjustedP)+')'
            :'No cycle detected (strongest period ~'+tsNum(c.dominantPeriodDays,0)+' days, '+tsP(c.adjustedP)+')')
          +'<br>'+(typeof vr.adjustedP==='number'&&vr.adjustedP<0.05
            ?(vr.ratio<1?'Multi-day swings tend to reverse':'Multi-day swings tend to persist')+' ('+tsP(vr.adjustedP)+')'
            :'Multi-day swings behave like a random walk (20-session variance ratio '+tsNum(vr.ratio,2)+')')
          +'<br>Irregular: '+(ir.shocksLast90||0)+' move'+(ir.shocksLast90===1?'':'s')+' beyond 3σ in 90 sessions'
          +(big?'; largest '+tsSigned(big.returnPct,1)+' on '+esc(big.date)+' ('+tsNum(Math.abs(big.z),1)+'σ)':'')
          +(sd?'<br>'+(typeof sd.adjustedP==='number'&&sd.adjustedP<0.05?'Weekday direction: candidate pattern only':'No weekday effect on direction')+' ('+tsP(sd.adjustedP)+')':'');
        return '<div class="bh-row" data-ts="'+esc(sym)+'">'+head
          +'<span class="bh-cell" data-l="Trend">'+trend+'</span>'
          +'<span class="bh-cell" data-l="Volatility &amp; seasonality">'+vol+'</span>'
          +'<span class="bh-cell" data-l="Cycles &amp; irregular moves">'+cycles+'</span></div>'
          +(sv.relativeMoveSize?'<div class="dr-note ts-detail">'+esc(a.label||sym)+' move size by weekday: '+esc(tsSize(sv.relativeMoveSize))+'</div>':'');
      }).join('');
      var ev=tsr.evidence||{};
      var tsEvidence=function(label,e){
        if(!e||e.status)return '<b>'+esc(label)+'</b>: not computed this run.';
        var m=e.magnitude||{},bd=e.band||{},tv=bd.trailingVol||{},gw=bd.garchWeekdayVol||{},dr=e.direction||{};
        var size=m.verdict==='improves'?'GARCH with a weekday factor beat the production volatility scale (QLIKE t='+tsNum(m.qlikeT,2)+'; each half '+tsNum(m.qlikeTFirstHalf,2)+' / '+tsNum(m.qlikeTSecondHalf,2)+')'
          :m.verdict==='worse'?'GARCH with a weekday factor did worse than the production scale (QLIKE t='+tsNum(m.qlikeT,2)+')'
            :m.verdict==='no-clear-difference'?'no clear difference from the production scale (QLIKE t='+tsNum(m.qlikeT,2)+')':'insufficient data';
        // A lower QLIKE with a band that under-covers is half a win; say so in
        // the same sentence rather than leave it to the numbers after it.
        if(m.verdict==='improves'&&typeof gw.coverage==='number'&&gw.coverage<0.785)size+=', but its band under-covers';
        var width=(typeof gw.coverage==='number'&&typeof tv.coverage==='number')
          ?'; its 80% band was '+tsNum(gw.meanWidthPct,2)+'% wide at '+tsNum(gw.coverage*100,1)+'% coverage vs '+tsNum(tv.meanWidthPct,2)+'% at '+tsNum(tv.coverage*100,1)+'%'
            +(typeof gw.weekdayCoverageSpread==='number'&&typeof tv.weekdayCoverageSpread==='number'?', weekday-to-weekday coverage gap '+tsNum(gw.weekdayCoverageSpread*100,1)+' vs '+tsNum(tv.weekdayCoverageSpread*100,1)+' points':''):'';
        var dir=dr.verdict==='candidate'?'a direction candidate appeared; it would still need the evidence gate'
          :'no skill after costs (ARIMA net t='+tsNum(dr.arima&&dr.arima.netT,2)+', structural net t='+tsNum(dr.structural&&dr.structural.netT,2)+')';
        return '<b>'+esc(label)+'</b>: move size — '+size+width+'. Direction — '+dir+'.';
      };
      timing+=panelStart({id:'timeSeriesResearch',tone:'timing',open:false,
          eyebrow:'TIME-SERIES MODEL &middot; <b>MARKET &amp; TRACKED</b>',
          title:'Trend, seasonality, cycles, volatility and irregular moves',
          meta:esc(tsr.asOf||'')+' · move-size forecast only'})
        +'<div class="dr-note">Five readings per series. <b>Only the 80% band is a forecast</b>, and it forecasts how large the next session’s move may be, never which way: GARCH(1,1) with a weekday factor, sized by a conformal radius. Trend, cycle and weekday-direction readings describe the past; the time-series direction models showed no skill after costs. Every p-value is Holm-adjusted across the '+Object.keys(tsr.assets).length+' series shown. The crypto market line is an equal-weighted composite of coins that survived to today, so its drift reads high. <b>Research only; no trade call.</b></div>'
        +'<div class="bh-list"><div class="bh-head"><span>Series</span><span>Trend · change over window</span><span>Volatility &amp; seasonality</span><span>Cycles &amp; irregular moves</span></div>'+tsRows+'</div>'
        +'<div class="dr-note"><b>What the out-of-sample test found</b> (walk-forward; assets listed before the test window)<br>'
          +tsEvidence('Crypto, 1 day',ev.crypto1d)+'<br>'+tsEvidence('US stocks, 1 day',ev.stock1d)+'<br>'
          +tsEvidence('Crypto, 7 days',ev.crypto7d)+'<br>'+tsEvidence('US stocks, 5 days',ev.stock5d)+'</div>'
        +PANEL_END;
    } else if(tsr&&tsr.status){
      timing+=panelStart({id:'timeSeriesResearch',tone:'timing',open:false,eyebrow:'TIME-SERIES MODEL',title:'Trend, seasonality, cycles, volatility and irregular moves',meta:esc(tsr.status)})
        +'<div class="dr-note">The time-series readings are unavailable this run ('+esc(tsr.status)+'). No value is inferred.</div>'+PANEL_END;
    }

    // Per-asset model tournament (scripts/model-tournament.py). Each slot names
    // the method in force and how far its challengers are toward the
    // forward-evidence bar. A model changes what is shown here only once it
    // has been promoted on forecasts it logged before their outcomes; until
    // then the current method stands, and nothing here is a trade call.
    var mt=d.modelTournament;
    if(mt&&mt.assets&&Object.keys(mt.assets).length){
      var mtPct=function(x){return typeof x==='number'&&isFinite(x)?(x*100).toFixed(0)+'%':'—';};
      // Evidence on a log scale: 0% at e=1 (no evidence), 100% at the promotion bar.
      var mtProgress=function(c){return c&&c.eValue>1&&c.threshold>1?Math.max(0,Math.min(1,Math.log(c.eValue)/Math.log(c.threshold))):0;};
      var mtFirings=['00:00','04:00','08:00','12:00','16:00','20:00'];
      var mtForecast=function(key,f){
        if(!f)return '';
        if(key.indexOf('direction')===0&&typeof f.pUp==='number')return 'P(up) '+mtPct(f.pUp);
        if(key.indexOf('magnitude')===0&&typeof f.sigma==='number')return 'typical move ±'+(Math.expm1(f.sigma)*100).toFixed(1)+'%';
        if(key.indexOf('timing')===0&&f.probs&&f.probs.length===6){
          var top=f.probs.indexOf(Math.max.apply(null,f.probs));
          return 'likeliest cheapest firing '+mtFirings[top]+' UTC ('+mtPct(f.probs[top])+')';
        }
        return '';
      };
      var mtSlot=function(key,s){
        if(!s)return '<small>not tracked</small>';
        var h=key.split(':')[1];
        var when=key.indexOf('timing')===0?'':(h==='1'?'1 '+(s.unit||'day'):h+' '+(s.unit||'day')+'s')+': ';
        var name=esc(s.incumbentLabel||s.incumbent);
        var head=when+(s.promoted
          ?'<b class="up">'+name+'</b> <small>promoted on forward evidence'+(s.championSince?' '+esc(String(s.championSince).slice(0,10)):'')+'</small>'
          :name+' <small>current method</small>');
        var fc=mtForecast(key,s.forecast);
        var ch=s.challengers||[],lead=ch[0];
        var testing=ch.length
          ?ch.length+' challenger'+(ch.length===1?'':'s')+' logging forecasts; leader '+esc(lead.label||lead.model)+', '
            +Math.round(mtProgress(lead)*100)+'% of the way to promotion ('+(lead.forwardN||0)+' scored)'
          :'no challenger has beaten it on history yet';
        // Direction only: the leader's forward calls in confusion-matrix terms,
        // always next to the share of up days they must beat. A readout; the
        // promotion test above never uses it (docs/DAY_ZONE_METHODS_AND_CONFUSION.md).
        var lc=key.indexOf('direction')===0&&lead&&lead.calls&&lead.calls.n>0?lead.calls:null;
        var calls=lc?'<br><small data-mt-calls>leader’s forward calls ('+lc.n+'): precision '+mtPct(lc.precision)+' vs '+mtPct(lc.upRate)+' up days · NPV '+mtPct(lc.npv)
            +' · sensitivity '+mtPct(lc.sensitivity)+' · specificity '+mtPct(lc.specificity)
            +' · informedness '+(typeof lc.informedness==='number'?(lc.informedness>=0?'+':'−')+Math.abs(lc.informedness).toFixed(2):'—')+'</small>':'';
        return head+(fc?' · '+fc:'')+'<br><small>'+testing+'</small>'+calls;
      };
      var mtWeights=function(w){
        if(!w)return '<small>not fitted</small>';
        var groups=Object.keys(w.groupShare||{}).slice(0,3).map(function(k){return esc(k)+' '+mtPct(w.groupShare[k]);}).join(', ');
        var stable=(w.top||[]).filter(function(t){return t.signStability>=0.9;}).slice(0,2)
          .map(function(t){return esc(t.feature)+' '+(t.weight>0?'+':'−');}).join(', ');
        return groups+'<br><small>'+(stable?'sign held across '+(w.refits||0)+' refits: '+stable:'no top weight held its sign across refits')+'</small>';
      };
      // Pools first, then the always-tracked, then anything else promoted.
      var mtOrder=function(sym){return sym==='*'?0:sym==='*stock'?1:(mt.classes&&mt.classes[sym]==='stock')?3:2;};
      var mtSyms=Object.keys(mt.assets).sort(function(a,b){return mtOrder(a)-mtOrder(b)||(a<b?-1:a>b?1:0);});
      var mtRows=mtSyms.map(function(sym){
        var a=mt.assets[sym]||{},w=(mt.weights||{})[sym]||{};
        var stock=sym==='*stock'||(mt.classes&&mt.classes[sym]==='stock');
        // A stock's horizons are trading sessions; it has no buying-time slot.
        var sess=function(k){var v=a[k];return v&&stock?Object.assign({},v,{unit:'session'}):v;};
        var name=sym==='*'?'All crypto <small>pooled</small>':sym==='*stock'?'All stocks <small>pooled</small>':esc(sym)+(stock?' <small>stock</small>':'');
        var pooled=sym==='*'||sym==='*stock';
        return '<div class="bh-row" data-mt="'+esc(sym)+'"><span class="bh-sym">'+name+'</span>'
          +'<span class="bh-cell" data-l="Direction">'+mtSlot('direction:1',sess('direction:1'))+'<br>'+(stock?mtSlot('direction:5',sess('direction:5')):mtSlot('direction:7',a['direction:7']))+'</span>'
          +'<span class="bh-cell" data-l="Move size">'+mtSlot('magnitude:1',sess('magnitude:1'))+'<br>'+(stock?mtSlot('magnitude:5',sess('magnitude:5')):mtSlot('magnitude:7',a['magnitude:7']))+'</span>'
          +'<span class="bh-cell" data-l="Cheapest buy time">'+(stock?'<small>not applicable: the spot bot buys crypto</small>':mtSlot('timing:2',a['timing:2']))+'</span>'
          +'<span class="bh-cell" data-l="What its models weigh">'+(pooled?'<small>weighted per asset</small>'
            :'<b>direction</b> '+mtWeights(w['direction:1'])+'<br><b>size</b> '+mtWeights(w['magnitude:1']))+'</span></div>';
      }).join('');
      var mtu=mt.universe||{};
      var mtWide=(mtu.crypto||mtu.stock)?'<div class="dr-note">In the tournament: '+(mtu.crypto||0)+' coins and '+(mtu.stock||0)+' stocks, each with its own models. Shown: the always-tracked coins, the pooled slots'
          +((mt.promotedElsewhere||[]).length?', and every other asset with a promoted model ('+mt.promotedElsewhere.map(esc).join(', ')+')':'; no other asset has a promoted model yet')+'.</div>':'';
      var mtc=mt.counts||{};
      timing+=panelStart({id:'modelTournament',tone:'timing',open:false,
          eyebrow:'PER-ASSET MODELS &middot; <b>FORWARD-TESTED</b>',
          title:'Models that have to earn their place, asset by asset',
          meta:esc(mt.asOf||'')+(mt.status==='stale'?' · <span class="amber-t">stale</span>':'')+' · '+(mtc.champions||0)+' promoted · '+(mtc.challengers||0)+' testing'})
        +'<div class="dr-note">Every always-tracked asset has its own models for direction, move size and the cheapest of the spot bot’s six daily buying times (4-hour firings, for the day after the latest close). Each is fitted to that asset alone, so it learns that asset’s own weights for momentum, volatility, volume, derivatives, funding, calendar and the other tracked coins. New challengers are proposed weekly from history, but <b>a challenger replaces the current method only on forecasts it logged before their outcomes existed</b>, through a test that stays valid however often it is read; one that later falls behind is demoted the same way. Weights describe what a fitted model leans on, not proof that it helps. For direction, the leader’s forward calls are also shown as precision (said up: how often up), NPV (said down: how often down), sensitivity and specificity; read precision against the share of up days, and informedness near 0 as no skill. They never decide a promotion: tested on 1.6 million past forecasts, choosing models by them gave worse forecasts than the test used here. <b>Research only; nothing here places a trade.</b></div>'
        +'<div class="bh-list"><div class="bh-head"><span>Asset</span><span>Direction</span><span>Move size</span><span>Cheapest buy time</span><span>What its models weigh</span></div>'+mtRows+'</div>'
        +mtWide
        +PANEL_END;
    } else if(mt&&mt.status){
      timing+=panelStart({id:'modelTournament',tone:'timing',open:false,eyebrow:'PER-ASSET MODELS',title:'Models that have to earn their place, asset by asset',meta:esc(mt.status)})
        +'<div class="dr-note">The per-asset model tournament has not published a run yet ('+esc(mt.status)+'). The current methods stand.</div>'+PANEL_END;
    }

    var bh = d.bestHours || {};
    var bhKeys = Object.keys(bh);
    if(bhKeys.length){
      bhKeys.sort(function(a,b){
        var am = bh[a].buy ? bh[a].buy.minutesUntil : 9999;
        var bm = bh[b].buy ? bh[b].buy.minutesUntil : 9999;
        return am - bm;
      });
      var bhSoon = bhKeys.filter(function(k){ return bh[k].buy && bh[k].buy.minutesUntil<=60; }).length;
      var bhRows = bhKeys.map(function(k){
        var x = bh[k];
        var fmtWin = function(w, kind){
          if(!w) return '<span class="dim">&mdash;</span>';
          var when = w.minutesUntil === 0 ? 'now' : (w.minutesUntil < 60 ? 'in '+w.minutesUntil+'m' : 'in '+Math.floor(w.minutesUntil/60)+'h'+(w.minutesUntil%60)+'m');
          return '<span class="bh-'+kind+'">'+esc(w.label)+'</span>'
            +'<span class="bh-when">'+when+'</span>'
            +'<span class="bh-stat" title="Mean 1-hour forward return in this slot over '+w.n+' observations, t='+w.t.toFixed(2)+', win rate '+w.winRate.toFixed(1)+'%. Both chronological halves agree in sign.">'
            +(w.meanPct>=0?'+':'')+w.meanPct.toFixed(3)+'%/hr</span>'
            +(w.beatsCosts?'':'<span class="bh-cost" title="This edge is smaller than a typical retail round trip, so it does not survive fees and spread on its own.">under costs</span>');
        };
        return '<div class="bh-row">'
          +'<span class="bh-sym">'+esc(x.symbol)+(x.asset_class==='stock'?'<span class="dr-cls">EQ</span>':'')+'</span>'
          +'<span class="bh-cell" data-l="Strongest up hour">'+fmtWin(x.buy,'buy')+'</span>'
          +'<span class="bh-cell" data-l="Strongest down hour">'+fmtWin(x.sell,'sell')+'</span>'
          +'</div>';
      }).join('');
      timing+=panelStart({id:'bestHours', tone:'timing', open:false,
          eyebrow:'TIMING &middot; <b>BEST HOURS</b>',
          title:'When this asset has actually tended to move',
          meta:'<b>'+bhKeys.length+'</b> ASSETS'+(bhSoon?' &middot; <span class="amber-t">'+bhSoon+' WITHIN THE HOUR</span>':'')})
        +'<div class="dr-note">Mean 1-hour-forward return by UTC hour, measured on this engine&#39;s own hourly archive. '
        +'An hour is only listed if it clears a significance bar set for the number of hours &times; assets tested <b>and</b> holds the same sign across both halves of its history. '
        +'UTC slots have different local-clock mappings across daylight-saving seasons. Use the per-asset ET study below for local-session comparisons. '
        +'<b>Historical association only:</b> compare the displayed return with fees and spread. Agreement between two historical halves is not prospective validation. '
        +'These UTC summaries do not establish that timing an entry with them improves outcomes.</div>'
        +'<div class="bh-list">'
          +'<div class="bh-head"><span>Asset</span><span>Strongest up hour</span><span>Strongest down hour</span></div>'
          +bhRows
        +'</div>'
        +PANEL_END;
    }

    var session = d.sessionResearch;
    if(session && session.assets){
      var sessionPct = function(x){ return typeof x==='number' && isFinite(x) ? (x*100).toFixed(1)+'%' : 'unavailable'; };
      var sessionHours = function(p){
        if(!p) return 'Insufficient history';
        return (p.hoursET||[]).map(function(h){return String(h).padStart(2,'0')+':00';}).join(', ')
          +' ET · '+(p.replicated?'activity replicated':'activity unconfirmed')+' · n='+p.testDays;
      };
      var sessionRows = Object.keys(session.assets).map(function(sym){
        var a=session.assets[sym],p=a.profiles||{};
        var morning=(a.morning||[]).map(function(c){return 'If 8–10 ET '+esc(c.if)+': '+sessionPct(c.closeProbability)
          +' close '+(c.if==='up'?'higher':'lower')+'; '+sessionPct(c.forwardProbability)+' continue after 10 (n='+c.n+')'
          +(c.supported?' · candidate evidence':' · descriptive only');}).join('<br>');
        var directions=(p.all && p.all.directions || []).map(function(c){return c.hourET+':00 ET '+(c.meanPct>0?'up':'down')+' '+Math.abs(c.meanPct).toFixed(2)+'%';}).join(', ');
        return '<div class="bh-row"><span class="bh-sym">'+esc(sym)+(a.instrument==='perpetual'?' (perp)':'')+'</span>'
          +'<span class="bh-cell">Weekdays: '+esc(sessionHours(p.weekday))+'<br>Weekends: '+esc(sessionHours(p.weekend))
          +'<br>Direction: '+esc(directions||'no cost-clearing evidence')+'</span>'
          +'<span class="bh-cell">'+morning+'</span></div>';
      }).join('');
      var stable=session.stablecoin||{},flowRows=Object.keys(stable.assets||{}).map(function(sym){
        var c=(stable.assets[sym]||[]).find(function(x){return x.horizonDays===1 && x.features==='ratio';});
        if(!c || !c.directionEvidence) return esc(sym)+': insufficient history';
        var de=c.directionEvidence,me=c.magnitudeEvidence,mm=c.magnitudeMedianEvidence;
        var direction=de.adjustedP<0.05 && de.low>0;
        var magnitude=me.adjustedP<0.05 && me.low>0 && mm && mm.adjustedP<0.05 && mm.low>0;
        return esc(sym)+': direction '+(direction?'candidate evidence':'unconfirmed')+'; move size '+(magnitude?'candidate evidence':'unconfirmed');
      }).join('<br>');
      timing+=panelStart({id:'sessionResearch',tone:'timing',open:false,
        eyebrow:'TIMING &middot; STABLECOIN RESEARCH',title:'When each tracked asset moves most',
        meta:esc(session.asOf)+' · '+esc(session.status||'research-only')})
        +'<div class="dr-note">Hours start at the displayed Eastern time and adjust for daylight saving. Selected on history through 2025, checked from January 2026. '
        +'Larger moves do not imply an upward or downward edge. Weekdays include exchange holidays. HYPE uses perpetual prices. '
        +'The daily-close rule uses midnight New York closes; the morning move is already part of that return. Its continuation percentage measures only the move after 10 ET. '
        +'<b>Research only; these patterns do not create trade calls.</b></div>'
        +'<div class="bh-list"><div class="bh-head"><span>Asset</span><span>Largest-move hours</span><span>8–10 ET conditional history</span></div>'+sessionRows+'</div>'
        +'<div class="dr-note"><b>Stablecoin activity</b><br>'+esc(stable.proxy||'')
        +'. This measures trading turnover, not money entering crypto. BTC_ETH_SOL is a three-asset market proxy. '
        +'Original first-seen archive: '+(stable.snapshotDays||0)+' days; accumulation continues. All candidates remain research only.<br>'+flowRows+'</div>'+PANEL_END;
    } else if(session) {
      timing+=panelStart({id:'sessionResearch',tone:'timing',open:false,eyebrow:'TIMING RESEARCH',title:'Per-asset session study',meta:esc(session.status||'unavailable')})
        +'<div class="dr-note">Awaiting a completed session and stablecoin research run.</div>'+PANEL_END;
    }

    var researchPct=function(x){return typeof x==='number'&&isFinite(x)?(100*x).toFixed(1)+'%':'unavailable';};
    var researchWindow=function(x){return x&&x.hoursET&&x.hoursET.length?String(x.hoursET[0]).padStart(2,'0')+':00–'+String(x.hoursET[x.hoursET.length-1]+1).padStart(2,'0')+':00 ET':'insufficient history';};
    var calendar=session&&session.calendar;
    if(calendar&&calendar.assets){
      var calendarRows=Object.keys(calendar.assets).map(function(sym){
        var a=calendar.assets[sym],all=a.allDays||{};
        var summary=['peak','bottom'].map(function(k){var x=all[k];return k+': '+researchWindow(x)+' ('+researchPct(x&&x.holdoutProbability&&x.holdoutProbability.mean)+')';}).join(' · ');
        var days=(a.weekdays||[]).map(function(day){
          if(day.status==='insufficient-history')return '<div class="dr-note">'+esc(day.day)+': insufficient development history (test n='+day.testN+').</div>';
          var p=day.extremes.peak,b=day.extremes.bottom,j=day.events.jump,dump=day.events.dump;
          return '<div class="bh-row"><span class="bh-sym">'+esc(day.day)+'<br>n='+day.testN+'</span>'
            +'<span class="bh-cell">Peak: '+researchWindow(p)+' · '+researchPct(p.holdoutProbability.mean)+'<br>Bottom: '+researchWindow(b)+' · '+researchPct(b.holdoutProbability.mean)
            +'<br>'+((p.weekdaySupported||b.weekdaySupported)?'Candidate weekday evidence':'No confirmed weekday-specific timing')+'</span>'
            +'<span class="bh-cell">Large jumps: '+j.testCount+' ('+researchPct(j.holdoutRate.mean)+')<br>Large dumps: '+dump.testCount+' ('+researchPct(dump.holdoutRate.mean)+')'
            +'<br>'+((j.weekdaySupported||dump.weekdaySupported)?'Candidate weekday evidence':'No confirmed jump/dump weekday')+'</span></div>';
        }).join('');
        return '<details><summary>'+esc(sym)+' · '+esc(summary)+'</summary><div class="dr-note">'+esc(a.instrument)+' · '+a.testDays+' holdout days. Jump threshold '+a.thresholdsPct.jump.toFixed(2)+'%; dump threshold '+a.thresholdsPct.dump.toFixed(2)+'% from the New York opening price.</div><div class="bh-list">'+days+'</div></details>';
      }).join('');
      timing+=panelStart({id:'calendarResearch',tone:'timing',open:false,eyebrow:'DAILY EXTREMES',title:'Peak, bottom and large-move timing by weekday',meta:esc(calendar.asOf)+' · '+esc(calendar.status||'research-only')})
        +'<div class="dr-note">Three-hour windows selected through 2025; percentages measured on completed New York days in 2026. A 20% fraction does not mean an asset usually peaks there. Highs and lows are known only after the day ends; these are descriptive distributions, not live peak calls. Midnight boundary effects matter. Weekday claims must pass correction across '+calendar.testFamilySize+' tests. Expand an asset for Monday–Sunday results.</div>'+calendarRows+PANEL_END;
    }
    var basket=session&&session.stableBasket;
    if(basket&&basket.assets){
      var basketRows=Object.keys(basket.assets).map(function(sym){
        var a=basket.assets[sym],conditions=a.conditional&&a.conditional.basket8||{},up=conditions.volumeUp10pct,down=conditions.volumeDown10pct,model=a.basketModel||{},e=model.directionEvidence;
        if(a.status==='insufficient-history')return '<div class="dr-note">'+esc(sym)+': insufficient history.</div>';
        return '<div class="bh-row"><span class="bh-sym">'+esc(sym)+'<br>n='+a.testN+'</span><span class="bh-cell">Unconditional down: '+researchPct(a.baselineDownRate)
          +'<br>If basket volume rises ≥10%: '+researchPct(up&&up.downProbability)+' down (n='+(up?up.n:0)+')'
          +'<br>If volume falls ≥10%: '+researchPct(down&&down.downProbability)+' down (n='+(down?down.n:0)+')</span>'
          +'<span class="bh-cell">Direction: '+(e&&e.adjustedP<.05&&e.low>0?'candidate evidence':'unconfirmed')
          +'<br>Corrected comparisons passing: '+(a.supported&&a.supported.length||0)+'<br>Conditional percentages are descriptive.</span></div>';
      }).join('');
      timing+=panelStart({id:'stableBasketResearch',tone:'timing',open:false,eyebrow:'STABLECOIN HYPOTHESIS',title:'Do stablecoin volumes lead crypto declines?',meta:esc(basket.asOf)+' · '+esc(basket.status||'research-only')})
        +'<div class="dr-note">USDT, USDC, USDe, DAI, USD1, USDG, PYUSD and RLUSD tested individually and together, with 1/3/7-day changes and additional delays. These global rolling volumes overlap across trades and do not identify investors cashing out. The displayed rule uses a full-day delay after the snapshot, then the next 24-hour return. CMC100 is the broad-market benchmark; TRACKED_MEDIAN is the majority direction of the always-tracked assets. '+basket.testFamilySize+' corrected comparisons; research only.</div>'
        +'<div class="bh-list"><div class="bh-head"><span>Asset / market</span><span>Conditional history</span><span>Out-of-sample evidence</span></div>'+basketRows+'</div>'+PANEL_END;
    }
    var explanations=d.marketExplanations;
    if(explanations&&explanations.assets){
      var insightRows=Object.keys(explanations.assets).map(function(sym){
        var a=explanations.assets[sym];
        var facts=(a.facts||[]).map(function(f){return '<li>'+esc(f.text)+' <small>'+esc(f.source)+' · '+esc(f.asOf)+'</small></li>';}).join('');
        var interpretations=(a.interpretation||[]).map(function(s){return '<li>'+esc(s)+'</li>';}).join('');
        var levels=a.levels||{},watch=(a.watch||[]).map(function(w){return '<li>If '+esc(w.condition)+(typeof w.level==='number'?' ($'+w.level.toLocaleString('en-US',{maximumSignificantDigits:7})+')':'')+': '+esc(w.meaning)+'</li>';}).join('');
        return '<details><summary>'+esc(sym)+' · '+esc(a.status)+'</summary><div class="dr-note">As of '+esc(a.asOf)+' · Latest OI: '+esc(a.lastOiAt||'unavailable')+'<br>Levels: '+esc(levels.status||'unavailable')+' · '+esc(levels.basis||'')+' · through '+esc(levels.through||'unavailable')+'</div>'
          +'<div class="dr-note"><b>Observed</b><ul>'+facts+'</ul><b>Interpretation</b><ul>'+interpretations+'</ul><b>Conditions to watch</b><ul>'+watch+'</ul></div></details>';
      }).join('');
      timing+=panelStart({id:'marketExplanations',tone:'timing',open:false,eyebrow:'MOVE CONTEXT',title:'What the price and positioning data support',meta:esc(explanations.asOf)+' · liquidation feed: '+esc(explanations.liquidationProviderStatus||'unavailable')})
        +'<div class="dr-note">Measured observations, possible explanations and conditions to monitor. Open interest alone cannot confirm forced liquidations or predict whether a spike will fade. No unverified news attribution or trading probability is generated.</div>'+insightRows+PANEL_END;
    }

    var dr = d.dayRange || {};
    var drSyms = Object.keys(dr);
    if(drSyms.length){
      var order = { 'extended-up': 0, 'extended-down': 0, 'dislocated': 1, 'normal': 2, 'quiet': 3 };
      drSyms.sort(function(a,b){
        var oa = order[dr[a].state] != null ? order[dr[a].state] : 3;
        var ob = order[dr[b].state] != null ? order[dr[b].state] : 3;
        if(oa !== ob) return oa - ob;
        return Math.abs(dr[b].moveInMedians||0) - Math.abs(dr[a].moveInMedians||0);
      });
      var drExtended = drSyms.filter(function(k){
        return dr[k].state==='extended-up'||dr[k].state==='extended-down';
      }).length;
      var drRows = drSyms.map(function(sym){
        var x = dr[sym];
        var cls = x.state === 'extended-up' ? 'dr-up' : x.state === 'extended-down' ? 'dr-down' : x.state === 'quiet' ? 'dr-quiet' : x.state === 'dislocated' ? 'dr-dislocated' : '';
        var entry = x.watch
          ? '<span class="dr-entry">watch only</span>'
            +'<span class="dr-why">'+esc(x.watch.reasons.join(' · '))+' &middot; direction intentionally withheld until independently validated</span>'
          : x.state === 'dislocated'
            ? '<span class="dr-why">move too large to fade &mdash; treated as a dislocation or bad data, not an entry</span>'
            : '<span class="dim">&mdash;</span>';
        var moveTxt = (x.movePct>=0?'+':'')+x.movePct.toFixed(2)+'%';
        var medTxt = x.medianPct.toFixed(2)+'%';
        return '<div class="dr-row '+cls+'">'
          +'<span class="dr-sym">'+esc(x.symbol||sym)+(x.asset_class==='stock'?'<span class="dr-cls">EQ</span>':'')+'</span>'
          +'<span class="dr-move" data-l="Move" title="Move from this session&#39;s first observed price">'+moveTxt+'</span>'
          +'<span class="dr-mult" data-l="&times; median" title="Today&#39;s directional move divided by this asset&#39;s median daily high&minus;low range">'
            +(x.moveInMedians!=null?(x.moveInMedians>=0?'+':'')+x.moveInMedians.toFixed(2)+'x':'&mdash;')+'</span>'
          +'<span class="dr-med" data-l="Median range" title="Median daily high&minus;low over '+x.samples+' days, and what that is worth at the current price">'
            +medTxt+' ('+fmtPrice(x.medianAbs)+')</span>'
          +'<span class="dr-used" data-l="Used" title="How much of a normal day&#39;s full range today has already travelled">'
            +(x.usedPct!=null?Math.round(x.usedPct)+'% used':'&mdash;')+'</span>'
          +'<span class="dr-pos" data-l="Position" title="Where the price sits inside today&#39;s own range">'
            +Math.round(x.posInDayRange*100)+'% of day range</span>'
          +'<span class="dr-act">'+entry+'</span>'
          +'</div>';
      }).join('');
      timing+=panelStart({id:'dayRange', tone:'timing', open:false,
          eyebrow:'TIMING &middot; <b>DAY RANGE</b>',
          title:'How much of a normal day has already moved',
          meta:(drExtended?'<span class="amber-t"><b>'+drExtended+'</b> EXTENDED</span> &middot; ':'')+drSyms.length+' TRACKED'})
        +'<div class="dr-note">Median daily range is this asset&#39;s own median high&minus;low over the last 90 days. '
        +'&ldquo;Extended&rdquo; means today&#39;s one-way move already exceeds 80% of its complete daily ranges, and the price is sitting near the day&#39;s extreme. '
        +'Session extremes are tracked from this page&#39;s own 5-minute price ticks, so they start at the first tick after 00:00 UTC. '
        +'<b>These are unvalidated range observations, not long/short calls</b> &mdash; they are shown with their evidence while the proposed fade direction stays withheld until it earns an independent track record.</div>'
        +'<div class="dr-list">'
          +'<div class="dr-head"><span>Asset</span><span>Move</span><span>&times; median</span><span>Median range</span><span>Range used</span><span>Position</span><span>Read</span></div>'
          +drRows
        +'</div>'
        +PANEL_END;
    }

    // Path shape of matured calls. The boards above answer "which way"; this
    // answers the two questions that actually decide the trade: how much
    // better an entry the signal price usually left on the table, and how
    // long after the call the best exit historically arrived. Backward-looking
    // and measurement-only: every row is a track record of independent,
    // matured, non-overlapping forecasts for that exact asset, side and
    // horizon, and nothing here is a statement about today's setup.
    if(d.holdingEvidence && d.holdingEvidence.rows && d.holdingEvidence.rows.length){
      var hx = d.holdingEvidence;
      var hWorst = hx.rows.reduce(function(a,r){ return Math.max(a, r.giveBackPct||0); }, 0);
      var hRows = hx.rows.map(function(r){
        var sideLabel = r.dir===1?'LONG':'SHORT';
        var hLabel = r.horizonHours>=168?'7d':(Math.round(r.horizonHours)+'h');
        var peakPct = (r.peakShare*100);
        var adverseFirst = r.adverseFirstRate*100;
        var lowerPct = r.adverseFirstLower!=null ? r.adverseFirstLower*100 : null;
        return '<div class="px-row">'
          +'<span class="px-a"><b>'+esc(r.symbol)+'</b> <span class="px-side '+(r.dir===1?'up':'down')+'">'+sideLabel+'</span> '
            +'<span class="dim">'+hLabel+' &middot; n='+r.n+'</span></span>'
          +'<span class="px-bar" title="Where inside the declared horizon the best available price landed, on average."><span class="px-mark" style="left:'+peakPct.toFixed(1)+'%"></span></span>'
          +'<span class="px-peak" title="Average time from the call to its best available price.">'+r.hoursToPeak.toFixed(1)+'h</span>'
          +'<span class="px-best" title="Average best unrealized move in the called direction during the window.">'+(r.mfePct>=0?'+':'')+r.mfePct.toFixed(1)+'%</span>'
          +'<span class="px-give" title="Average difference between that best price and the price at the declared horizon. This is what holding to maturity cost.">-'+r.giveBackPct.toFixed(1)+'%</span>'
          +'<span class="px-heat" title="Average worst move against the call, and how often that worst move arrived BEFORE the best one. A high share means the signal price was usually not the best entry available.">'
            +r.maePct.toFixed(1)+'% <span class="dim">'+Math.round(adverseFirst)+'% first'
            +(lowerPct!=null?' &ge;'+Math.round(lowerPct)+'%':'')+'</span></span>'
        +'</div>';
      }).join('');
      timing+=panelStart({id:'pathShape', tone:'timing', open:false,
          eyebrow:'TIMING &middot; <b>ENTRY &amp; EXIT</b>',
          title:'Where the move actually was',
          meta:'<b>'+hx.rows.length+'</b> SETUPS &middot; <span class="amber-t">WORST GIVE-BACK '+hWorst.toFixed(1)+'%</span>'})
        +'<div class="dr-note">A direction call is only half a trade. For every matured, non-overlapping forecast the engine records the best and worst prices reached inside the declared window and when each first occurred, so entry and exit can be judged on measurement instead of assumption. Sorted by how much the declared horizon gave back against its own best price &mdash; the largest numbers are the assets this engine is holding too long. Needs '+hx.minSamples+' independent matured paths before an asset, side and horizon appears at all; a thin record is shown as nothing, not as a hint.</div>'
        +'<div class="rt-table">'
          +'<div class="px-row rt-hdr"><span class="px-a">Asset / side</span><span class="px-bar">Best price landed here in the window</span><span class="px-peak">Peak at</span><span class="px-best">Best offered</span><span class="px-give">Gave back</span><span class="px-heat">Worst against / arrived first</span></div>'
          +hRows
        +'</div>'
        +PANEL_END;
    }

    b+='<section data-dashboard-view="timing" hidden>'+zoneHead('timing','Timing and range','Range estimates and historical evidence')+'<div class="zone">'+(timing||'<div class="dashboard-empty">Timing measurements are still gathering enough historical observations.</div>')+'</div></section>';

    b+='<section data-dashboard-view="sell" hidden>'+zoneHead('sell','Sell pressure','Volume exhaustion, per coin and across the market')+'<div class="zone">'+renderSellPressure(d.exhaustion)+'</div></section>';
    b+='<section data-dashboard-view="profits" hidden>'+zoneHead('profits','Profit growers','Small and mid-sized US companies growing their profits')+'<div class="zone">'+renderProfitGrowers(d.profitGrowth)+'</div></section>';

    var active=document.activeElement,restore=active&&['emPrice','emCoin','close-coin','em-all'].indexOf(active.id)>=0?active.id:null;
    var cursor=restore==='emPrice'?[active.selectionStart,active.selectionEnd]:null;
    var compareAll=$('em-all')&&$('em-all').checked;
    $('boards').innerHTML=b;
    if(compareAll&&$('em-all')) $('em-all').checked=true;
    wirePanels($('boards'));
    wireExpectedMove(d.expectedMove);
    applyDashboardView();
    if(restore&&$(restore)){
      $(restore).focus({preventScroll:true});
      if(cursor)$(restore).setSelectionRange(cursor[0],cursor[1]);
    }
  }

  function renderTrackRecord(d){
    var list = d.highAccuracy||[];
    var el = $('trackRecord');
    function trPanel(meta,body){
      return panelStart({id:'trackRecord', tone:'long', open:false,
        eyebrow:'EVIDENCE &middot; <b>TRACK RECORD</b>',
        title:'Proven edge over guessing', meta:meta})
        +'<div class="track-record">'+body+'</div>'+PANEL_END;
    }
    if(!list.length){
      el.innerHTML = trPanel('NONE PROVEN YET', '<div class="tr-empty">No asset has yet demonstrated a directional edge over its own baseline. This list used to rank by a raw hit rate that pooled price-range containment in with directional calls — but a range band is built to contain the price, so containment carried the average and assets appeared here on the strength of it. An asset now qualifies only when the lower bound on its directional accuracy clears what constant guessing would have scored in its asset class, which is a much harder and more honest bar. Empty because not enough has matured to prove it, not because nothing works.</div>');
      wirePanels(el);
      return;
    }
    var rows = list.map(function(r){
      var url = assetUrl(r.asset_class, r);
      var symHtml = url
        ? '<a class="sym-link" target="_blank" rel="noopener noreferrer" href="'+url+'"><span class="sym">'+esc(r.symbol)+'</span></a>'
        : '<span class="sym">'+esc(r.symbol)+'</span>';
      return '<div class="tr-row">'
        +'<span class="tr-asset">'+symHtml+'<span class="tr-name">'+esc(r.name||'')+'</span></span>'
        +'<span class="tr-class">'+(r.asset_class==='crypto'?'CRYPTO':'EQUITY')+'</span>'
        +'<span class="tr-price">'+fmtPrice(r.price)+'</span>'
        +'<span class="tr-range-wrap"><span class="dim">historical record only</span></span>'
        +'<span class="tr-score" title="'+r.score+'% directional accuracy against a '+r.baseline+'% no-skill baseline for this asset class'+(r.rangeContainment?'; price-range containment '+r.rangeContainment.containment+'% over '+r.rangeContainment.samples+' bands, reported separately and never pooled into this figure':'')+'">+'+r.lowerEdge+' pts</span>'
        +'<span class="tr-samples">'+r.samples+' calls</span>'
        +'</div>';
    }).join('');
    el.innerHTML = trPanel('<b>'+list.length+'</b> WITH PROVEN EDGE', '<div class="tr-list">'+rows+'</div>');
    wirePanels(el);
  }

  // Delegated so re-renders (refresh, sort change) never need re-binding.
  $('boards').addEventListener('click', function(e){
    var link = e.target.closest('.sym-link');
    if(link){
      pushEvent('signals_asset_click',{
        symbol: link.getAttribute('data-symbol'),
        asset_class: link.getAttribute('data-class'),
        side: link.getAttribute('data-side'),
        rank: Number(link.getAttribute('data-rank')),
        score: Number(link.getAttribute('data-score'))
      });
      return;
    }
    var th = e.target.closest('th.sortable');
    if(th && state.data){
      var board = th.getAttribute('data-board'), key = th.getAttribute('data-key');
      var dir = Number(th.getAttribute('data-dir'));
      var prev = state.sort[board];
      // Same column clicked again: flip direction. Otherwise use the column's sensible default.
      var newDir = (prev && prev.key===key) ? -prev.dir : dir;
      state.sort[board] = {key:key, dir:newDir};
      pushEvent('signals_sort_change',{board:board, sort_key:key, sort_dir:newDir===1?'asc':'desc'});
      refreshBoards();
      var sortedButton=document.querySelector('th[data-board="'+board+'"][data-key="'+key+'"] button');
      if(sortedButton) sortedButton.focus({preventScroll:true});
    }
  });

  function renderStatus(d){
    var t=new Date(d.generated_at);
    // Both clocks land here; renderFreshness() owns every element that shows
    // either one, so the status bar and the strip can never disagree.
    state.stamps.model=t;
    if(d.prices_generated_at){
      var pStamp=new Date(d.prices_generated_at);
      if(isFinite(pStamp.getTime())&&(!state.stamps.prices||pStamp.getTime()>state.stamps.prices.getTime())) state.stamps.prices=pStamp;
    }
    renderFreshness();
    var hs=$('healthStat');
    var eq=d.health.stocks_ok+'/'+d.health.stocks_total;
    var cg=d.health.coingecko?'CG OK':'CG DOWN';
    var val='VAL '+(d.health.valuation_ok||0);
    var cd='CG-D '+(d.health.crypto_daily_ok||0)+'/'+(d.health.crypto_daily_total||0);
    hs.innerHTML='FEEDS <b>'+cg+' · '+cd+' · EQ '+eq+' · '+val+'</b>';
    hs.className='stat'+((!d.health.coingecko||d.health.stocks_ok<d.health.stocks_total*0.8)?' warn':'');
    var ageH=(Date.now()-t.getTime())/36e5;
    // Two different clocks, and collapsing them into one badge was misleading:
    // prices are refreshed by the Worker's own Cloudflare cron every few
    // minutes, while the learned model layer only moves when the heavy build
    // runs. A dashboard showing minutes-old prices was being labelled STALE
    // purely because the model behind them was hours old.
    var pt = d.prices_generated_at ? new Date(d.prices_generated_at) : null;
    var priceAgeM = pt ? (Date.now()-pt.getTime())/6e4 : null;
    var pricesFresh = priceAgeM != null && priceAgeM < 15;
    var modelStale = ageH > 2;
    $('sysState').textContent = pricesFresh ? (modelStale ? 'LIVE PRICES' : 'LIVE') : (modelStale ? 'STALE' : 'LIVE');
    $('sysDot').style.background = (!pricesFresh && modelStale) ? 'var(--down)' : 'var(--amber)';
    $('metaUniverse').textContent = (d.crypto.universe||0)+' + '+(d.stocks.universe||0);
    var fmtAge = function(h){ return h < 1 ? Math.round(h*60)+' min' : h.toFixed(1)+' h'; };
    $('stateBox').innerHTML = !modelStale ? ''
      : (pricesFresh
        ? '<div class="notice"><b>Prices are live; the model layer is '+fmtAge(ageH)+' old.</b> '
          +'Prices, changes and range positions were refreshed '+Math.round(priceAgeM)+' min ago. '
          +'Scores, directions and technique weights are from the last full engine run at '+t.toUTCString()+' and will update on the next one.</div>'
        : '<div class="notice"><b>Feed is stale.</b> Showing the last successful sync from '+t.toUTCString()+'. The engine rebuilds on the next request once upstream sources respond.</div>');
  }

  function renderError(msg){
    $('dashboardInsights').innerHTML='<div class="dashboard-empty">Market measurements are unavailable. The dashboard will retry automatically.</div>';
    $('sysState').textContent='OFFLINE';
    $('sysDot').style.background='var(--down)';
    $('stateBox').innerHTML='<div class="notice"><b>Signal feed unreachable.</b><br>'
      +'This dashboard reads from its own <code>api/signals</code> function relative to this page. If you opened this file directly from disk, that function is not running.<br>'
      +'Deploy the project (see README) or run it locally with <code>npx vercel dev</code>, then reload.<br>'
      +'<span style="color:var(--dim)">Detail: '+esc(msg)+'</span></div>';
  }

  var firstLoadTracked=false;
  function pushEvent(name,params){
    window.dataLayer=window.dataLayer||[];
    window.dataLayer.push(Object.assign({event:name},params||{}));
  }

  var LIVE_MS = 20*1000;
  var SCALP_MS = 60*1000;
  function flashCell(el){
    if(!el) return;
    el.classList.remove('flash');
    void el.offsetWidth; // restart the CSS animation on repeated ticks
    el.classList.add('flash');
  }

  // Patches price and 24h change straight into the rows already in the DOM,
  // never re-rendering or re-sorting a board, so it can't disturb someone
  // mid-sort or mid-scroll the way a full renderBoards() would.
  // Split out of updateLivePrices() so a board re-render (a sort, a filter, an
  // hourly reload) can replay the last tick instead of visibly rolling prices
  // back to whatever the hourly payload carried. "silent" suppresses the
  // flash on that replay: nothing actually ticked, the DOM was just rebuilt.
  // A new HTTP response can contain an older observation. Decide once
  // per symbol, including for tiles, overlapping fetches and sort replays.
  function liveObservation(tick,kind){
    if(!tick || tick.copied_from!==undefined || !measuredNumber(tick.price) || tick.price<=0) return 0;
    var at=kind==='crypto'?tick.at:tick.traded_at;
    if(!Number.isSafeInteger(at)||at<=0||at-Date.now()>120000) return 0;
    return kind==='crypto' && Date.now()-at>900000 ? 0 : at;
  }
  function boardObservation(r){
    var t=Date.parse(r&&r.price_at);
    if(isFinite(t)) return t;
    var d=state.data||{};
    return Date.parse(d.generated_at)||0;
  }
  function mergeBrowserTicks(incoming){
    var next=Object.assign({},incoming);
    ['crypto','stocks'].forEach(function(kind){
      var prev=state.live&&state.live[kind]||{}, table=Object.assign({},incoming[kind]||{});
      Object.keys(table).forEach(function(sym){
        if(liveObservation(table[sym],kind) && prev[sym] && prev[sym].id===table[sym].id && liveObservation(prev[sym],kind)>liveObservation(table[sym],kind)) table[sym]=prev[sym];
      });
      next[kind]=table;
    });
    return next;
  }
  function priceOverview(d){
    if(!d.overview) return d.overview;
    var overview=Object.assign({},d.overview);
    [['btc','crypto','BTC'],['eth','crypto','ETH'],['spy','stocks','SPY']].forEach(function(key){
      var kind=key[1],sym=key[2],base=overview[key[0]]||{};
      var at=boardObservation(base), chosen;
      Object.values(d[kind]||{}).forEach(function(rows){
        if(!Array.isArray(rows)) return;
        rows.forEach(function(r){
          if(r&&r.symbol===sym&&r.price_at&&measuredNumber(r.price)&&r.price>0&&boardObservation(r)>=at){
            chosen=r; at=boardObservation(r);
          }
        });
      });
      var tick=state.live&&state.live[kind]&&state.live[kind][sym];
      var time=liveObservation(tick,kind);
      if(time&&time>=at) chosen=tick;
      if(chosen) overview[key[0]]=Object.assign({},base,{price:chosen.price,chg24h:chosen.chg24h});
    });
    return overview;
  }
  function applyLivePrices(d,silent){
    if(!d || (!d.crypto && !d.stocks)) return;
    var rows = document.querySelectorAll('#boards tr[data-symbol]');
    rows.forEach(function(row){
      var sym = row.getAttribute('data-symbol'), cls = row.getAttribute('data-class');
      var map = cls==='crypto' ? d.crypto : cls==='stock' ? d.stocks : null;
      var v = map && map[sym];
      // The same ticker can be another coin than the one on this row.
      var coin=row.getAttribute('data-coin');
      if(v && v.id && coin && v.id!==coin) return;
      // A copy is an earlier build's price, not a tick; the board's own stands.
      var label=row.querySelector('.quote-time'), cell=row.querySelector('.live-price-cell');
      var at=liveObservation(v,cls), last=Number(cell&&cell.getAttribute('data-at'));
      if(!at){
        if(label&&last>0){label.classList.add('delayed');label.textContent=quoteLabel(last,true);}
        return;
      }
      if(last>at) return;
      if(cell) cell.setAttribute('data-at',String(at));
      if(label){
        label.setAttribute('data-at',String(at));
        label.classList.remove('delayed');
        label.textContent=quoteLabel(at,false);
      }
      var priceEl = row.querySelector('.live-price');
      if(priceEl && v.price!=null){
        var newPrice = fmtPrice(v.price);
        if(priceEl.textContent!==newPrice){ priceEl.textContent=newPrice; if(!silent) flashCell(row.querySelector('.live-price-cell')); }
      }
      var chgEl = row.querySelector('.live-chg');
      if(chgEl && v.chg24h!=null){
        var newChg = fmtPct(v.chg24h);
        if(chgEl.textContent!==newChg){
          chgEl.textContent=newChg;
          var chgCell = row.querySelector('.live-chg-cell');
          chgCell.className='live-chg-cell '+pctCls(v.chg24h);
          if(!silent) flashCell(chgCell);
        }
      }
    });
  }

  // Between-build price ticks. Independent of load()/REFETCH_MS on purpose.
  function updateLivePrices(){
    fetch(PRICES_URL,{cache:'no-store'})
      .then(function(r){ if(!r.ok) throw new Error('HTTP '+r.status); return r.json(); })
      .then(function(d){
        if(!d || (!d.crypto && !d.stocks)) return;
        var t=new Date(d.generated_at);
        if(!d.generated_at||!isFinite(t.getTime())||t.getTime()>Date.now()+120000) return;
        state.live=mergeBrowserTicks(d);
        applyLivePrices(state.live,false);
        if(state.data&&state.data.overview){
          var liveOverview=priceOverview(state.data);
          renderOverview(liveOverview);
          renderDashboard(Object.assign({},state.data,{overview:liveOverview}),true);
        }
        if(!state.stamps.prices||t>state.stamps.prices) state.stamps.prices=t;
        renderFreshness();
      })
      .catch(function(){ /* silent: a missed live tick isn't a feed error, load() already surfaces those */ });
  }

  function load(){
    var cacheState=null;
    fetch(DATA_URL,{cache:'no-store'})
      .then(function(r){ cacheState=r.headers.get('x-fcs-cache'); if(!r.ok) throw new Error('HTTP '+r.status); return r.json(); })
      .then(function(d){
        state.data=d; state.error=null;
        // Every renderer runs in one inline script, so a throw in any of them
        // stops all the ones after it. That used to be SILENT: the outer
        // .catch below only surfaces when there is no data at all, so a
        // half-rendered page reported itself as healthy -- to the visitor, to
        // analytics, and to any monitor watching from outside. Found by
        // mutation-testing test-dashboard.mjs, which is exactly the class of
        // bug that suite exists to make impossible to ship quietly.
        try{
          var snapshot=Object.assign({},d,{overview:priceOverview(d)}); renderStatus(d); renderOverview(snapshot.overview); renderTodaysMap(d.expectedMove,d.setups); renderDashboard(snapshot); renderBoards(d); applyScreenFilters(); if(state.live) applyLivePrices(state.live,true); renderTrackRecord(d); renderMarketContext(d); renderQuantResearch(d); syncDashboardHash(false);
        }catch(renderError){
          var detail=String((renderError&&renderError.message)||renderError).slice(0,200);
          pushEvent('signals_render_error',{error_detail:detail});
          $('stateBox').innerHTML='<div class="notice"><b>Part of this dashboard failed to render.</b> '
            +'What is on screen may be incomplete or from an earlier update. '
            +'This has been reported automatically.<br><span style="color:var(--dim)">Detail: '+esc(detail)+'</span></div>';
          // Re-raise out of the promise chain so it reaches window.onerror and
          // anything monitoring the page from outside, instead of dying here.
          setTimeout(function(){ throw renderError; },0);
        }
        if(!firstLoadTracked){
          firstLoadTracked=true;
          pushEvent('signals_data_loaded',{
            cache_state: cacheState||'unknown',
            data_age_minutes: Math.round((Date.now()-new Date(d.generated_at).getTime())/60000),
            crypto_universe: d.crypto.universe||0,
            stocks_universe: d.stocks.universe||0
          });
        }
      })
      .catch(function(e){
        state.error=e;
        if(!state.data){
          renderError(e.message||String(e));
          pushEvent('signals_feed_error',{error_detail:String(e.message||e).slice(0,100)});
        }
      })
      .finally(function(){ nextCheckAt = Date.now()+REFETCH_MS; });
  }
  load();
  loadScalp();
  setTimeout(updateLivePrices, 2000); // small delay so the boards exist to patch into
  var methodologyEl=document.getElementById('methodology');
  if(methodologyEl) methodologyEl.addEventListener('toggle',function(){
    if(methodologyEl.open) pushEvent('signals_methodology_open',{});
  });

  // Bulk controls. Setting .open fires each panel's own toggle handler, so
  // the localStorage state stays correct without a second write path here.
  function setAllPanels(open){
    var list=document.querySelectorAll('details[data-panel], details#methodology');
    for(var i=0;i<list.length;i++){
      var section=list[i].closest('[data-dashboard-view]');
      if(!section||!section.hidden) list[i].open=open;
    }
    pushEvent('signals_panels_bulk',{action:open?'expand_all':'collapse_all'});
  }
  var expandBtn=document.getElementById('expandAll');
  var collapseBtn=document.getElementById('collapseAll');
  if(expandBtn) expandBtn.addEventListener('click',function(){ setAllPanels(true); });
  if(collapseBtn) collapseBtn.addEventListener('click',function(){ setAllPanels(false); });

  // ---- Screen controls ---------------------------------------------------
  // The sort options are generated from the same column definitions the table
  // headers use, so the two controls can never drift apart.
  var searchInput=$('assetSearch');
  var sortSelect=$('sortKey');
  var sortDirBtn=$('sortDir');
  var sortCols=SORT_COLS_LEFT.concat([SIGNAL_COL]);
  if(sortSelect){
    var opts='<option value="">Screen rank (default)</option>';
    sortCols.forEach(function(c){ opts+='<option value="'+c.key+'">'+esc(c.label)+'</option>'; });
    sortSelect.innerHTML=opts;
  }
  function defaultDirFor(key){
    for(var i=0;i<sortCols.length;i++) if(sortCols[i].key===key) return sortCols[i].dir;
    return -1;
  }
  // "High first" is meaningless for a ticker column, so the button says what
  // the order actually is for the column that is selected.
  function sortDirLabel(key,dir){
    if(!key) return '▼ High first';
    if(key==='symbol') return dir===1?'▲ A–Z':'▼ Z–A';
    return dir===1?'▲ Low first':'▼ High first';
  }
  function refreshSortDirBtn(){
    if(!sortDirBtn) return;
    var key=state.sortAll?state.sortAll.key:'';
    sortDirBtn.textContent=sortDirLabel(key,state.sortAll?state.sortAll.dir:-1);
    sortDirBtn.disabled=!state.sortAll;
  }
  function applyGlobalSort(key,dir){
    // A per-board header sort left over from a previous click would silently
    // contradict the control the visitor is looking at, so it is cleared.
    state.sort={};
    state.sortAll = key ? {key:key,dir:dir} : null;
    refreshSortDirBtn();
    refreshBoards();
    pushEvent('signals_sort_change',{board:'all', sort_key:key||'rank', sort_dir:dir===1?'asc':'desc'});
  }
  if(sortSelect) sortSelect.addEventListener('change',function(){
    var key=sortSelect.value;
    applyGlobalSort(key, defaultDirFor(key));
  });
  if(sortDirBtn) sortDirBtn.addEventListener('click',function(){
    if(!state.sortAll) return;
    applyGlobalSort(state.sortAll.key, -state.sortAll.dir);
  });

  var searchEventTimer=null;
  function setSearch(v){
    screenFilters.q=v;
    applyScreenFilters();
    clearTimeout(searchEventTimer);
    searchEventTimer=setTimeout(function(){
      if(screenFilters.q.trim()) pushEvent('signals_asset_search',{query_length:screenFilters.q.trim().length});
    },800);
  }
  if(searchInput){
    searchInput.addEventListener('input',function(){ setSearch(searchInput.value); });
    searchInput.addEventListener('keydown',function(e){
      if(e.key==='Escape'&&searchInput.value){ e.stopPropagation(); searchInput.value=''; setSearch(''); }
    });
  }
  var searchClear=$('assetSearchClear');
  if(searchClear) searchClear.addEventListener('click',function(){
    if(searchInput){ searchInput.value=''; searchInput.focus(); }
    setSearch('');
  });

  var classChips=document.querySelectorAll('[data-class-filter]');
  for(var ci=0;ci<classChips.length;ci++){
    (function(btn){
      btn.addEventListener('click',function(){
        screenFilters.cls=btn.getAttribute('data-class-filter');
        for(var m=0;m<classChips.length;m++){
          var on=classChips[m]===btn;
          classChips[m].classList.toggle('is-on',on);
          classChips[m].setAttribute('aria-pressed',on?'true':'false');
        }
        applyScreenFilters();
        pushEvent('signals_class_filter',{asset_class:screenFilters.cls});
      });
    })(classChips[ci]);
  }

  // "/" jumps to the search box, the convention on every screener that has one.
  document.addEventListener('keydown',function(e){
    if(e.key!=='/'||e.metaKey||e.ctrlKey||e.altKey) return;
    var t=e.target;
    if(t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable)) return;
    var sc=$('screenControls');
    if(!sc||sc.hidden||!searchInput) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  });
  refreshSortDirBtn();

  document.addEventListener('click',function(e){
    var a=e.target.closest&&e.target.closest('a[href^="#"]');
    if(!a||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey) return;
    var href=a.getAttribute('href');
    var view=viewForHash(href);
    if(!view) return;
    e.preventDefault();
    if(location.hash===href) syncDashboardHash(true);
    else location.hash=href;
  });
  window.addEventListener('hashchange',function(){syncDashboardHash(true);});
  syncDashboardHash(false);
  setInterval(load, REFETCH_MS);
  setInterval(updateLivePrices, LIVE_MS);
  setInterval(loadScalp, SCALP_MS);
})();
</script>
</body>
</html>
`;

const LARGE_MOVES_PAGE_HTML = [
  "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <meta name=\"color-scheme\" content=\"dark\">\n  <title>What Precedes a Large Crypto Move? · Frontier Capital Signals</title>\n  <link rel=\"canonical\" href=\"https://frontiercapitalsignals.com/signals/research/large-moves/\">\n  <meta name=\"description\" content=\"A self-contained research dashboard built from Frontier Capital Signals' historical crypto study.\">\n  <style>\n    :root{--bg:#08111a;--panel:#101d29;--panel2:#142431;--line:#2a3c49;--text:#edf5f2;--muted:#a7bdbd;--mint:#6de0b1;--sky:#70b9df;--amber:#f4c46f;--coral:#f18b84;--max:1180px}\n    *{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:radial-gradient(circle at 80% -10%,#173449 0,transparent 36%),var(--bg);color:var(--text);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif}a{color:var(--sky)}a:hover{color:#b2e4ff}button{font:inhe",
  "rit}.skip{position:absolute;left:-9999px}.skip:focus{left:12px;top:12px;z-index:20;background:#fff;color:#000;padding:8px}header,main,footer{max-width:var(--max);margin:auto;padding:0 24px}.topbar{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:22px 0;border-bottom:1px solid var(--line)}.brand{font-size:.83rem;font-weight:800;letter-spacing:.14em;text-transform:uppercase;text-decoration:none;color:var(--text)}.topbar nav{display:flex;gap:20px;flex-wrap:wrap}.topbar nav a{color:var(--muted);font-size:.88rem;text-decoration:none}.topbar nav a:hover{color:var(--text)}.hero{padding:74px 0 56px;display:grid;grid-template-columns:minmax(0,1.4fr) minmax(250px,.6fr);gap:38px;align-items:end}.eyebrow{color:var(--mint);font-size:.77rem;font-weight:800;letter-spacing:.15em;text-transform:uppercase}h1{font-size:clamp(2.6rem,6vw,5.1rem);line-height:1.04;letter-spacing:-.055em;margin:14px 0 20px;max-width:850px}h2{font-size:clamp(1.55rem,3vw,2.15rem);line-height:1.16;l",
  "etter-spacing:-.025em;margin:0 0 10px}h3{font-size:1.05rem;margin:0 0 7px}.intro{color:#c5d5d3;font-size:1.15rem;max-width:720px}.hero-note{border-left:3px solid var(--amber);background:#14242c;padding:18px 20px;color:#d4ddcf}.hero-note strong{color:var(--amber)}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:14px;overflow:hidden}.metric{background:#111f2b;padding:22px}.metric b{display:block;font-size:clamp(1.7rem,3vw,2.4rem);line-height:1.1;color:var(--mint)}.metric span{display:block;color:var(--muted);font-size:.84rem;margin-top:8px}.section-head{display:flex;justify-content:space-between;gap:20px;align-items:end;margin:72px 0 20px}.section-head p{max-width:690px;color:var(--muted);margin:0}.tag{border:1px solid #45696a;border-radius:99px;color:var(--mint);padding:5px 11px;font-size:.75rem;white-space:nowrap}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.card{background:l",
  "inear-gradient(145deg,var(--panel),#0d1a25);border:1px solid var(--line);border-radius:16px;padding:24px;min-width:0}.card.wide{grid-column:1/-1}.card p{color:var(--muted);margin:4px 0 18px}.chart{min-height:250px;overflow-x:auto}.chart svg{display:block;width:100%;height:auto;overflow:visible}.legend{display:flex;gap:18px;flex-wrap:wrap;font-size:.79rem;color:var(--muted);margin:10px 0}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}.insight{border-top:1px solid var(--line);padding-top:15px;margin-top:18px!important;color:#d2e1dc!important}.insight b{color:var(--text)}.controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.controls button{background:#1a303d;color:var(--muted);border:1px solid #3a5561;padding:7px 11px;border-radius:8px;cursor:pointer}.controls button[aria-pressed=\"true\"]{background:var(--mint);color:#09201c;border-color:var(--mint);font-weight:700}.controls button:focus-visible,a:focus-visible{outline:3px solid var(--a",
  "mber);outline-offset:3px}.chart-note{font-size:.8rem;color:var(--muted);margin-top:9px}.mobile-hint{display:none;color:var(--muted);font-size:.85rem}.details{display:grid;grid-template-columns:1fr 1fr;gap:18px}.details ul{padding-left:20px;color:#c0d0cd}.details li{margin:8px 0}.source-box{background:#0c1822;border:1px solid var(--line);border-radius:12px;padding:20px;margin:18px 0 70px}.source-box p{color:var(--muted)}.source-box code{overflow-wrap:anywhere;color:#d6e9d9}footer{border-top:1px solid var(--line);padding-top:24px;padding-bottom:40px;color:var(--muted);font-size:.83rem}.data-table{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}.pill{display:inline-block;background:#294039;color:#9ce8c7;padding:2px 8px;border-radius:99px;font-size:.75rem;font-weight:700;margin-bottom:10px}@media(max-width:820px){.hero,.details,.grid{grid-template-columns:1fr}.metrics{grid-template-columns:repeat(2,1fr)}.card.wide{grid-column:auto}.section-head{align-items:start;flex-d",
  "irection:column}.hero{padding-top:52px}.topbar{align-items:start;flex-direction:column}}@media(max-width:480px){.mobile-hint{display:block}#feature-chart svg,#era-chart svg{min-width:700px}#model-chart svg,#direction-chart svg{min-width:460px}header,main,footer{padding-left:16px;padding-right:16px}.metrics{gap:1px}.metric{padding:16px}.card{padding:18px}.topbar nav{gap:12px}}\n  </style>\n</head>\n<body>\n  <a class=\"skip\" href=\"#main\">Skip to dashboard</a>\n  <header><div class=\"topbar\"><a class=\"brand\" href=\"https://frontiercapitalsignals.com/signals/\">Frontier Capital Signals</a><nav aria-label=\"Main navigation\"><a href=\"#findings\">Findings</a><a href=\"#method\">Method</a><a href=\"https://frontiercapitalsignals.com/signals/\">Live signals ↗</a></nav></div></header>\n  <main id=\"main\">\n    <section class=\"hero\" aria-labelledby=\"title\"><div><div class=\"eyebrow\">Crypto research · Historical dashboard</div><h1 id=\"title\">What precedes a large crypto move?</h1><p class=\"intro\">Recent volatility ",
  "and rising volume help identify coins likely to move sharply over the next two days. They do not reliably say which way the move will go.</p></div><aside class=\"hero-note\"><strong>Research, not a live forecast.</strong><br>This page presents a fixed summary of FCS's 2021–2026 historical study. The <a href=\"https://frontiercapitalsignals.com/signals/\">live signals page</a> carries the current watchlist.</aside></section>\n    <section class=\"metrics\" aria-label=\"Dataset summary\"><div class=\"metric\"><b>330,100</b><span>eligible coin-days studied</span></div><div class=\"metric\"><b>286</b><span>crypto assets in the archive</span></div><div class=\"metric\"><b>12%</b><span>two-day move threshold, either direction</span></div><div class=\"metric\"><b>10.3%</b><span>overall historical event rate</span></div></section>\n    <section id=\"findings\" aria-labelledby=\"findings-title\"><div class=\"section-head\"><div><div class=\"eyebrow\">Question one</div><h2 id=\"findings-title\">Which conditions preceded la",
  "rger moves?</h2><p>The study compared coins at each day's top and bottom deciles against the same day's event rate. Select a period to see how the measured lift changed.</p></div><span class=\"tag\">2021 Mar – 2026 Sep</span></div>\n      <p class=\"mobile-hint\">Swipe across charts to see all labels.</p><div class=\"grid\">\n        <article class=\"card wide\"><div style=\"display:flex;justify-content:space-between;gap:15px;flex-wrap:wrap\"><div><span class=\"pill\">01 / Precursor screen</span><h3>High activity raised the chance of a large move</h3><p>Event rate divided by that day's baseline; 1× means no difference.</p></div><div class=\"controls\" role=\"group\" aria-label=\"Choose historical period\"><button id=\"early\" type=\"button\" aria-pressed=\"true\">2021–23</button><button id=\"late\" type=\"button\" aria-pressed=\"false\">2024–26</button></div></div><div class=\"legend\"><span><i style=\"background:var(--mint)\"></i>Top decile</span><span><i style=\"background:var(--sky)\"></i>Bottom decile</span></div><div ",
  "class=\"chart\" id=\"feature-chart\" role=\"img\" tabindex=\"0\" aria-label=\"Precursor lift chart\"></div><p class=\"insight\"><b>Reading:</b> The highest-volatility and widest-range coins had roughly twice the same-day baseline risk of a 12% move. The quietest coins were below it. High volume alone showed a smaller, still consistent lift.</p></article>\n        <article class=\"card\"><span class=\"pill\">02 / Walk-forward test</span><h3>Did a daily shortlist beat a typical coin?</h3><p>Share of selected coins with a 12% or larger two-day move across nine forward test periods.</p><div class=\"chart\" id=\"model-chart\" role=\"img\" tabindex=\"0\" aria-label=\"Large-move rates across nine forward-test half-years: typical coin 8.6 percent; highest recent volatility 26.9 percent; logistic model 29.2 percent; boosted watch 29.9 percent.\"></div><p class=\"insight\"><b>Finding:</b> The boosted watch's daily top ten reached 29.9%, versus 8.6% for a typical coin on those test dates. A simple volatility rank reached 26.",
  "9%, leaving a 3.0 percentage-point gap. This is a modest gain over that simpler ranking.</p></article>\n        <article class=\"card\"><span class=\"pill\">03 / Direction test</span><h3>Magnitude did not reveal direction</h3><p>Among flagged coins that made a large move, the historical split was near even.</p><div class=\"chart\" id=\"direction-chart\" role=\"img\" tabindex=\"0\" aria-label=\"Among flagged large movers, 52 percent rose and 48 percent fell. Direction-model AUC ranged from 0.41 to 0.68 across half-years; 0.5 is chance.\"></div><p class=\"insight\"><b>Finding:</b> 52% of flagged large movers rose. A separate direction model's AUC ranged from 0.41 to 0.68 across ten half-years and fell below chance in three; no stable direction edge was established.</p></article>\n        <article class=\"card wide\"><span class=\"pill\">04 / Stability across time</span><h3>Were the precursors present in both eras?</h3><p>Top-decile lift over the same-day baseline, split into 2021–23 and 2024–26. Larger values",
  " mean a more concentrated large-move rate.</p><div class=\"chart\" id=\"era-chart\" role=\"img\" tabindex=\"0\" aria-label=\"Top-decile lift in 2021 to 2023 versus 2024 to 2026: 20-day volatility 2.1 versus 2.6 times; 10-day range 2.1 versus 2.5; last-day move size 2.0 versus 2.4; volume versus 20-day median 1.8 in both periods.\"></div><p class=\"insight\"><b>Finding:</b> Recent volatility, range, and volume all exceeded their same-day baseline in both eras. The full watch's worst forward half-year was 19.7% versus 7.1% for the typical coin. The original report did not publish all nine period counts.</p></article>\n      </div>\n    </section>\n    <section id=\"method\" aria-labelledby=\"method-title\"><div class=\"section-head\"><div><div class=\"eyebrow\">How to read this</div><h2 id=\"method-title\">Definitions and limits</h2></div></div><div class=\"details\"><div class=\"card\"><h3>Method</h3><ul><li>A large move means the close two calendar days later was at least 12% above or below the observation close.<",
  "/li><li>Features at a close used that close and earlier data. The watch model trained on outcomes whose two-day window had already ended.</li><li>Top and bottom deciles were defined within each day; their event rates were divided by that day's full-coin baseline.</li><li>The combined watch was tested forward over nine half-year periods. This dashboard reproduces the published aggregate results; it does not rerun the model.</li></ul></div><div class=\"card\"><h3>What the data cannot establish</h3><ul><li>The archive favors coins that still exist today. Pegs were dropped, CoinGecko rows were aligned to their true close, and windows with gaps were skipped.</li><li>Neighboring coin-days overlap in their two-day outcomes, and coins share market conditions. The aggregate figures are not independent trials.</li><li>Per-period sample counts and uncertainty intervals were not published with the checked-in summary, so none are inferred here.</li><li>These are retrospective and forward replay resul",
  "ts, not the measured performance of predictions logged before outcomes occurred. Live results must be evaluated separately.</li></ul></div></div>\n      <div class=\"source-box\"><h3>Source and freshness</h3><p>All plotted values come from FCS's checked-in <code>signals-worker/docs/MISSED_MOVES.md</code>, section “What actually comes before a big move,” and the associated <code>scripts/big-move-watch.py</code> method. The study covers March 2021 through September 2026 and was documented after the September 24, 2026 research request. This page was reviewed September 29, 2026. Figures were checked against the report and watch code in the local FCS repository. The underlying coin-day archive was not available for an independent recomputation.</p><p><a href=\"https://frontiercapitalsignals.com/signals/\">Explore FCS's live signals and big-move watch ↗</a></p></div>\n      <table class=\"data-table\"><caption>Data plotted in this dashboard</caption><thead><tr><th>Measure</th><th>2021–23 top</th><th",
  ">2021–23 bottom</th><th>2024–26 top</th><th>2024–26 bottom</th></tr></thead><tbody><tr><th>20-day volatility</th><td>2.1</td><td>0.36</td><td>2.6</td><td>0.17</td></tr><tr><th>10-day range</th><td>2.1</td><td>0.38</td><td>2.5</td><td>0.24</td></tr><tr><th>Last-day move size</th><td>2.0</td><td>0.79</td><td>2.4</td><td>0.67</td></tr><tr><th>Volume vs 20-day median</th><td>1.8</td><td>1.0</td><td>1.8</td><td>1.0</td></tr></tbody></table>\n    </section>\n  </main>\n  <footer>Frontier Capital Signals · Historical research only · No asset direction or trading recommendation is implied.</footer>\n  <script>\n    const features=[{name:'20-day volatility',top:[2.1,2.6],bottom:[.36,.17]},{name:'10-day high–low range',top:[2.1,2.5],bottom:[.38,.24]},{name:'Last-day move size',top:[2.0,2.4],bottom:[.79,.67]},{name:'Volume vs 20-day median',top:[1.8,1.8],bottom:[1,1]}];\n    const NS='http://www.w3.org/2000/svg';const colors={mint:'#6de0b1',sky:'#70b9df',amber:'#f4c46f',coral:'#f18b84',muted:'#a7bdbd',",
  "line:'#3a5260'};\n    function el(tag,attrs={},value=''){const e=document.createElementNS(NS,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,String(v));if(value)e.textContent=value;return e}\n    function svg(w,h){return el('svg',{viewBox:`0 0 ${w} ${h}`,'aria-hidden':'true',focusable:'false'})}\n    function text(s,x,y,val,attrs={}){s.append(el('text',{x,y,fill:colors.muted,'font-size':13,...attrs},val))}\n    function line(s,x1,y1,x2,y2,color=colors.line,width=1,dash=''){s.append(el('line',{x1,y1,x2,y2,stroke:color,'stroke-width':width,'stroke-dasharray':dash}))}\n    function renderFeatures(period){const root=document.getElementById('feature-chart');root.replaceChildren();const s=svg(1000,290),x0=220,plot=710,max=3,barH=17;[0,1,2,3].forEach(t=>{const x=x0+plot*t/max;line(s,x,15,x,250,colors.line,1,t===1?'5 5':'');text(s,x,275,t+'×',{ 'text-anchor':'middle'})});features.forEach((f,i)=>{const y=27+i*58;text(s,5,y+15,f.name,{fill:'#edf5f2','font-size':15});const a=f.top[perio",
  "d],b=f.bottom[period];s.append(el('rect',{x:x0,y:y,width:plot*a/max,height:barH,rx:3,fill:colors.mint}));s.append(el('rect',{x:x0,y:y+21,width:plot*b/max,height:barH,rx:3,fill:colors.sky}));text(s,x0+plot*a/max+7,y+14,a.toFixed(1)+'×',{fill:'#edf5f2','font-size':13});text(s,x0+plot*b/max+7,y+35,b.toFixed(2).replace(/0$/,'' )+'×',{fill:'#edf5f2','font-size':13})});root.append(s);root.setAttribute('aria-label','Historical precursor lift in '+(period?'2024 to 2026':'2021 to 2023')+'. Top decile: '+features.map(f=>f.name+' '+f.top[period]+' times baseline').join('; ')+'. Bottom decile: '+features.map(f=>f.name+' '+f.bottom[period]+' times baseline').join('; ')+'.')}\n    function renderModels(){const root=document.getElementById('model-chart'),s=svg(550,280),data=[['Typical coin',8.6,colors.muted],['Highest volatility',26.9,colors.sky],['Logistic model',29.2,colors.amber],['Boosted watch',29.9,colors.mint]];data.forEach((r,i)=>{const y=14+i*66;text(s,0,y+14,r[0],{fill:'#edf5f2','font-size':",
  "15});s.append(el('rect',{x:0,y:y+21,width:480,height:25,rx:4,fill:'#223541'}));s.append(el('rect',{x:0,y:y+21,width:480*r[1]/35,height:25,rx:4,fill:r[2]}));text(s,Math.min(480*r[1]/35+9,492),y+40,r[1].toFixed(1)+'%',{fill:'#edf5f2','font-size':15,'font-weight':'700'})});root.append(s)}\n    function renderDirection(){const root=document.getElementById('direction-chart'),s=svg(550,275);text(s,0,26,'Flagged coins that moved 12%+',{fill:'#edf5f2','font-size':16});s.append(el('rect',{x:0,y:48,width:520*.52,height:56,rx:5,fill:colors.mint}));s.append(el('rect',{x:520*.52,y:48,width:520*.48,height:56,rx:5,fill:colors.coral}));text(s,112,83,'52% rose',{fill:'#082018','font-size':18,'font-weight':'700'});text(s,360,83,'48% fell',{fill:'#28120f','font-size':18,'font-weight':'700'});text(s,0,150,'Direction-model AUC by half-year',{fill:'#edf5f2','font-size':16});line(s,0,218,520,218);for(let v=.3;v<=.8;v+=.1){const x=(v-.3)/.5*520;line(s,x,211,x,225);text(s,x,247,v.toFixed(1),{'text-anchor':'midd",
  "le'})}const x1=(.41-.3)/.5*520,x2=(.68-.3)/.5*520;line(s,x1,191,x2,191,colors.sky,9);s.append(el('circle',{cx:x1,cy:191,r:6,fill:colors.sky}));s.append(el('circle',{cx:x2,cy:191,r:6,fill:colors.sky}));const chance=(.5-.3)/.5*520;line(s,chance,175,chance,229,colors.amber,2,'4 3');text(s,chance+7,175,'0.5 chance',{fill:colors.amber,'font-size':12});root.append(s)}\n    function renderEras(){const root=document.getElementById('era-chart'),s=svg(1000,300),left=235,mid=575,scale=155;[1,2,3].forEach(v=>{const x=mid+(v-1)*scale;line(s,x,15,x,263,colors.line,1,v===1?'5 5':'');text(s,x,290,v+'×',{'text-anchor':'middle'})});features.forEach((f,i)=>{const y=35+i*58,textY=y+7; text(s,5,textY,f.name,{fill:'#edf5f2','font-size':15});const a=mid+(f.top[0]-1)*scale,b=mid+(f.top[1]-1)*scale;line(s,a,y,b,y,colors.sky,4);s.append(el('circle',{cx:a,cy:y,r:7,fill:colors.sky}));s.append(el('circle',{cx:b,cy:y,r:7,fill:colors.mint}));text(s,a-12,y-12,f.top[0].toFixed(1)+'×',{fill:colors.sky,'text-anchor':'end",
  "','font-size':13});text(s,b+12,y-12,f.top[1].toFixed(1)+'×',{fill:colors.mint,'font-size':13})});text(s,left,286,'2021–23', {fill:colors.sky,'font-size':12});text(s,left+90,286,'→ 2024–26',{fill:colors.mint,'font-size':12});root.append(s)}\n    document.getElementById('early').addEventListener('click',()=>setPeriod(0));document.getElementById('late').addEventListener('click',()=>setPeriod(1));function setPeriod(p){document.getElementById('early').setAttribute('aria-pressed',String(p===0));document.getElementById('late').setAttribute('aria-pressed',String(p===1));renderFeatures(p)}setPeriod(0);renderModels();renderDirection();renderEras();\n  </script>\n</body>\n</html>\n",
].join('');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin'
};

// Best-effort per-IP rate limiter for /api/asset/:symbol specifically —
// scoped to only this route (never /api/signals or /api/prices, which
// real visitor traffic depends on: the dashboard polls /api/prices every
// 20s and /api/signals every 10min — confirmed live in this file's own
// client JS, REFETCH_MS/LIVE_MS below). This route runs 3 real D1 queries
// per call with no caching layer of its own, unlike those two.
//
// CONFIRMED LIVE this does NOT reliably work: 30 truly concurrent requests
// against the deployed Worker all returned 200, none blocked — Cloudflare
// spreads concurrent (and even rapid sequential) requests across multiple
// isolates/data centers, and this in-memory Map only ever sees whatever
// fraction landed on one isolate. Left in as harmless, marginal defense-in-
// depth (it does catch a slow, sustained single-isolate sequence), NOT as
// the real protection. The actual fix is a zone-level Cloudflare Rate
// Limiting rule (Security > WAF > Rate limiting rules), scoped to
// /signals/api/asset/* specifically so it can never touch the two routes
// live traffic actually needs — that's the one that correctly coordinates
// counts across Cloudflare's whole network instead of per-isolate.
// Threshold kept generous (well above the ~10-20/session a human clicking
// through several assets would ever generate, since nothing in the
// dashboard even calls this route yet) so future features that use it
// more have headroom without needing a re-tune.
const RATE_LIMIT_MAX = 40;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_TRACKED_IPS = 5000; // opportunistic cap so a distributed flood can't grow this unboundedly within one long-lived isolate
let assetRouteHits = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  if (assetRouteHits.size > RATE_LIMIT_MAX_TRACKED_IPS) assetRouteHits = new Map(); // cheap reset rather than per-entry pruning
  const rec = assetRouteHits.get(ip);
  if (!rec || now - rec.windowStart > RATE_LIMIT_WINDOW_MS) {
    assetRouteHits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  rec.count++;
  return rec.count > RATE_LIMIT_MAX;
}

const PAGE_CSP = [
  "default-src 'none'",
  // static.cloudflareinsights.com / cloudflareinsights.com: Cloudflare injects its
  // Web Analytics beacon into this page; without them every visit logged a CSP error.
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: https://www.google-analytics.com",
  "connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'none'"
].join('; ');

// XML 1.0's five predefined entities — everything the RSS feed route
// (/api/feed) needs to escape in title/description/link text pulled
// straight from notification_log, which can contain any of these
// (a description like `SYMBOL: "Some & Co." hacked -- $1.2M`).
function xmlEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function json(obj, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=300',
      ...SECURITY_HEADERS,
      ...(extraHeaders || {})
    }
  });
}

// Live price/24h-change tick for whatever the current payload displays,
// extracted from the /api/prices route so the Cloudflare cron can keep this
// layer warm on its OWN schedule instead of only refreshing when a request
// happens to arrive.
//
// This is the half of the dashboard that has to be timely. The heavy engine
// (~130 fetches, ~260 assets, 32 techniques, ~10 minutes) runs in GitHub
// Actions, whose scheduler drops firings under load — measured on this repo,
// a 5-minute cron delivered 2 of 288 requested runs in a day and the worst
// observed gap between refreshes was 686 minutes. Cloudflare's cron does not
// have that problem, so prices, changes and range positions are refreshed here
// on a trigger that actually fires, and only the slow-moving learned layer
// (technique weights, calibration, reliability) waits on the heavy build.
//
// `previous` is the last price layer. A quote in it that is still recent by its
// own clock is better than the hourly build's price, so one refused read no
// longer turns the whole board back an hour (health check failures of
// 2026-12-22 12:05 and 12-23 00:50 UTC).
export async function buildLivePrices(env, cached, { previous = null, retryUntil = 0 } = {}) {
  if (!cached) return null;
  const cryptoSection = (cached && cached.crypto) || {};
  // Every crypto section the dashboard actually renders, not just the two
  // ranked boards. A pinned favorite is displayed whether or not it cracks a
  // top 10, and the quiet ones usually do not — so BTC could sit on the
  // favorites board showing an hour-old build price while every ranked row
  // beside it ticked. Worse than cosmetic: updateSessionExtremes accumulates
  // today's high/low from exactly this body, so a symbol absent here never
  // builds the session extremes attachDayRange needs, and its day-range read
  // never forms at all — which is why dayRange covered 3 symbols out of a
  // 7-favorite day-trading universe.
  //
  // Free in subrequest terms, which is the constraint this route is written
  // against: both crypto providers take the whole symbol list in ONE batched
  // call (coingeckoSimplePrice, binanceGlobalTicker24hr), so this adds rows, not
  // fetches. Equities deliberately stay on the two boards — yahooQuote is one
  // call per symbol, and the route's 50-subrequest headroom is reasoned
  // against that 20-symbol ceiling.
  const cryptoRows = [
    ...(cryptoSection.breakout || []),
    ...(cryptoSection.breakdown || []),
    ...(cryptoSection.favorites || []),
    ...(cryptoSection.longTermPotential || [])
  ];
  const stockRows = [...((cached.stocks && cached.stocks.breakout) || []), ...((cached.stocks && cached.stocks.breakdown) || [])];
  const cryptoIdToSymbol = new Map(cryptoRows.filter(r => r.id).map(r => [r.id, r.symbol]));
  const stockSymbols = [...new Set(stockRows.map(r => r.symbol))];

  // Binance's global book first, for coins the build matched to their Binance
  // series. CoinGecko by id serves the rest and anything Binance missed.
  // Until 2026-12-20 the first source was Binance.US, whose thin books showed
  // last trades up to 11% off (EIGEN) and one price of zero (ORCA).
  const buildPrice = new Map(cryptoRows.map(r => [r.symbol, r.price]));
  // Prices travel by ticker. Two coins that share one (two AERO listings,
  // 2026-12-20) cannot both be served, so each keeps its own hourly price.
  const idsOf = new Map();
  for (const r of cryptoRows) if (r.id) idsOf.set(r.symbol, (idsOf.get(r.symbol) || new Set()).add(r.id));
  const shared = new Set([...idsOf].filter(([, ids]) => ids.size > 1).map(([s]) => s));
  for (const [id, s] of [...cryptoIdToSymbol]) if (shared.has(s)) cryptoIdToSymbol.delete(id);

  // A quote is used if it is a price, is recent by its source's own clock, and
  // is within 1.5x of what the build saw under an hour ago.
  // No time, or one in the future, is not a recent quote.
  const recent = (t) => {
    const age = Date.now() - (t ? t.at : NaN);
    return Number.isFinite(age) && Number.isFinite(t.price) && t.price > 0 && age <= LIVE_QUOTE_MAX_AGE_MS && age >= -LIVE_QUOTE_MAX_AHEAD_MS;
  };
  const apart = (x, y) => (x > 0 && y > 0 ? Math.abs(Math.log(x / y)) : 0);
  const accepted = (t, symbol) => recent(t) && apart(t.price, buildPrice.get(symbol)) <= LIVE_PRICE_MAX_LOG_GAP;
  const spotSet = new Set(cached.binanceSpotSymbols || []);
  const wanted = [...cryptoIdToSymbol.values()].filter(s => spotSet.has(s));
  const relay = wanted.length ? (await relayed(env, 'spot-quotes', Date.now(), RELAY_MAX_AGE_MS, retryUntil))?.quotes : null;
  const spot = relay ? Object.fromEntries(wanted.filter(s => Array.isArray(relay[s])).map(s => [s, { price: relay[s][0], chg24h: relay[s][1], at: relay[s][2] }]))
    : await binanceGlobalTicker24hr(wanted).catch((error) => { console.error('Binance live prices failed, asking CoinGecko:', error.message); return {}; });
  const geckoIds = [...cryptoIdToSymbol.entries()].filter(([, s]) => !accepted(spot[s], s)).map(([id]) => id);
  // CoinGecko answers 429 to Cloudflare's shared addresses, so the host asks for
  // the ids listed in feed.gecko and this tick reads its last answer.
  const geckoRelay = geckoIds.length ? (await relayed(env, 'coingecko-quotes', Date.now(), 2 * RELAY_MAX_AGE_MS, retryUntil))?.quotes || {} : {};
  const [geckoDirect, stockResults] = await Promise.all([
    coingeckoSimplePrice(geckoIds.filter(id => !geckoRelay[id])).catch((error) => { console.error('CoinGecko live prices failed, keeping the hourly ones:', error.message); return {}; }),
    pool(stockSymbols, 10, (s) => yahooQuote(s))
  ]);

  const gecko = { ...geckoDirect, ...Object.fromEntries(geckoIds.filter(id => geckoRelay[id]).map(id => [id, { price: geckoRelay[id][0], chg24h: geckoRelay[id][1], at: geckoRelay[id][2] }])) };

  const crypto = {};
  let fromBinance = 0;
  for (const [id, symbol] of cryptoIdToSymbol) {
    const b = spot[symbol], g = gecko[id];
    if (accepted(b, symbol)) { crypto[symbol] = { price: b.price, chg24h: b.chg24h, at: b.at, id }; fromBinance++; }
    // Past 1.5x it may be a real jump: both sources must then say the same.
    else if (accepted(g, symbol) || (recent(g) && recent(b) && apart(g.price, b.price) <= Math.log(1.05))) crypto[symbol] = { price: g.price, chg24h: g.chg24h, at: g.at, id };
  }
  // Its own time stays with a kept quote, so it ages out like any other. The
  // coin id must match: a ticker can pass to another coin between two builds.
  const kept = [];
  for (const [id, symbol] of cryptoIdToSymbol) {
    const t = previous?.crypto?.[symbol];
    if (t && t.copied_from === undefined && t.id === id && accepted(t, symbol)
        && (!crypto[symbol] || t.at > crypto[symbol].at)) {
      if (crypto[symbol] && accepted(spot[symbol], symbol)) fromBinance--;
      crypto[symbol] = { price: t.price, chg24h: t.chg24h, at: t.at, id };
      kept.push(symbol);
    }
  }
  const stocks = {};
  for (const r of stockResults) {
    if (r && !r._error && r.price > 0) stocks[r.symbol] = { price: r.price, chg24h: r.chg24h, ...(r.traded_at ? { traded_at: r.traded_at } : {}) };
  }
  const live = Object.keys(crypto).length, builtAt = sectionBuiltAt(cached, 'crypto'), stocksBuiltAt = sectionBuiltAt(cached, 'stocks');
  // Anything no source answered keeps the hourly build's price, marked as a
  // copy with the time it was true, so nothing downstream takes it for a tick.
  for (const r of cryptoRows) if (!crypto[r.symbol] && r.price != null && !shared.has(r.symbol)) crypto[r.symbol] = { price: r.price, chg24h: r.chg24h, copied_from: builtAt };
  for (const r of stockRows) if (!stocks[r.symbol] && r.price != null) stocks[r.symbol] = { price: r.price, chg24h: r.chg24h, copied_from: stocksBuiltAt };

  const now = new Date().toISOString(), total = Object.keys(crypto).length;
  const copied = Object.keys(crypto).filter((s) => crypto[s].copied_from !== undefined);
  // generated_at is what the page, the scalp view and the health check read as
  // "how old are these prices". When most of them are copies the honest answer
  // is the build's time: before this, a full outage of both sources still said
  // "just now" (measured 2026-12-20 17:52 UTC, all 37 prices an hour old).
  // Mostly kept quotes are as old as the oldest of them.
  const asOf = total && live < total / 2 && builtAt ? builtAt
    : total && live - kept.length < total / 2 && kept.length ? new Date(Math.min(Date.now(), ...kept.map((s) => crypto[s].at))).toISOString() : now;
  return { crypto, stocks, generated_at: asOf, fetched_at: now,
    feed: { live, total, binance: fromBinance, copied, gecko: geckoIds, ...(kept.length ? { kept } : {}) } };
}

// ----------------------------- SCALPING VIEW --------------------------------
// A single read for day trading, assembled from the inputs the Worker itself
// keeps current on Cloudflare's cron: live price, session extremes, the asset's
// own median daily range, and its proven hour windows.
//
// Deliberately narrower than the old GitHub intraday pipeline this replaces.
// That pipeline had been running at ~2 of 288 requested firings a day, so
// /api/intraday was serving 3.5-hour-old data to a scalping audience — and its
// central output, intradaySignal's direction call, had already been backtested
// at no usable edge (~54-56% reversal tilt conditional on movement, which is
// not a basis for scalping). Reviving that wholesale would have been effort
// spent on something already measured as worthless.
//
// So this carries only what has been measured: range exhaustion (how much of a
// normal day is spent, and where price sits in it) and proven hour windows.
// No direction call is invented. Where the engine has nothing measured to say,
// it says nothing.
export function buildScalpView(payload, live, session, nowIso) {
  if (!payload) return null;
  const withRange = attachDayRange(mergeLivePrices(payload, live), live, session);
  const withHours = attachBestHours(withRange, nowIso);
  const dayRange = withHours.dayRange || {};
  const bestHours = withHours.bestHours || {};
  const keys = new Set([...Object.keys(dayRange), ...Object.keys(bestHours)]);
  if (!keys.size) return null;

  const rows = indexBoardRows(withHours);
  const assets = [];
  for (const key of keys) {
    const dr = dayRange[key];
    const bh = bestHours[key];
    const [assetClass, symbol] = key.split('|');
    // An asset earns a place here only if something measured applies to it
    // right now — a live range read, or an hour window opening soon.
    const hourSoon = bh && ((bh.buy && bh.buy.minutesUntil <= 60) || (bh.sell && bh.sell.minutesUntil <= 60));
    if (!dr && !hourSoon) continue;
    const row = rows[key];
    assets.push({
      symbol, asset_class: assetClass,
      price: row && row.price != null ? row.price : null,
      price_at: (row && row.price_at) || sectionBuiltAt(payload, assetClass === 'crypto' ? 'crypto' : 'stocks'),
      range: dr ? {
        state: dr.state, movePct: dr.movePct, moveInMedians: dr.moveInMedians,
        usedPct: dr.usedPct, posInDayRange: dr.posInDayRange,
        medianPct: dr.medianPct, medianAbs: dr.medianAbs,
        confirmations: dr.watch ? dr.watch.reasons : []
      } : null,
      hours: bh ? { buy: bh.buy, sell: bh.sell } : null
    });
  }
  if (!assets.length) return null;
  // Most informative first: independently observed confirmations, then the
  // most stretched measurement. Neither ordering is a trade direction.
  assets.sort((a, b) => {
    const ae = a.range && a.range.confirmations && a.range.confirmations.length ? 1 : 0;
    const be = b.range && b.range.confirmations && b.range.confirmations.length ? 1 : 0;
    if (ae !== be) return be - ae;
    return Math.abs((b.range && b.range.moveInMedians) || 0) - Math.abs((a.range && a.range.moveInMedians) || 0);
  });
  return {
    generated_at: nowIso,
    prices_generated_at: live ? live.generated_at : null,
    session_date: session ? session.date : null,
    basis: 'range-exhaustion and measured hour windows only; no unvalidated direction call',
    assets
  };
}

// ------------------------- BEST TRADING HOURS -------------------------------
// User-requested 2026-08-30, off the widely-repeated equity claim that buying
// the close and selling the open captures most of the return.
//
// The claim is real in the literature for US equities (the "overnight effect":
// broad-market ETFs earn their return overnight while the intraday session
// contributes little or negative). It could NOT be tested directly on this
// engine's own equity data, for two concrete reasons: asset_daily_bars carries
// no `open` column, and asset_hourly_bars holds crypto only. So what is
// published here is the crypto analogue, measured on this archive's own deep
// hourly history rather than asserted from the equity literature.
//
// What that measurement found, at 20:00 UTC = 16:00 ET, the US equity close:
// every tracked coin positive, six of seven holding sign across both
// chronological halves. That is coherent with the same underlying story — US
// close flows — arriving in a 24/7 market.
//
// The effect is ~0.05%/hour. A retail round trip costs 0.1-0.2% in fees and
// spread, so for most traders this is real but not tradeable on its own, and
// the UI says exactly that rather than implying an edge that survives costs.
const TOD_TYPICAL_ROUND_TRIP_COST_PCT = 0.12;

// The session boundaries worth naming, so a slot reads as "the US close"
// rather than a bare hour the reader has to decode. Anchored to
// exchange-local time, which is why the underlying slots must be DST-aware:
// 16:00 in New York is a fixed thing, 20:00 UTC is not.
const SESSION_LABELS = {
  hour_et_00: 'midnight ET',
  hour_et_09: 'NYSE open',
  hour_et_16: 'NYSE close',
  hour_ldn_08: 'LSE open',
  hour_ldn_16: 'LSE close',
  hour_tyo_09: 'TSE open',
  hour_tyo_15: 'TSE close',
  hour_utc_00: 'midnight UTC'
};

const ZONE_NAMES = { utc: 'UTC', et: 'ET', ldn: 'London', tyo: 'Tokyo' };

export function slotLabel(slot) {
  if (SESSION_LABELS[slot]) {
    const m = /^hour_([a-z]+)_(\d{2})$/.exec(slot);
    return `${SESSION_LABELS[slot]} (${m[2]}:00 ${ZONE_NAMES[m[1]] || m[1].toUpperCase()})`;
  }
  const m = /^hour_([a-z]+)_(\d{2})$/.exec(slot);
  if (!m) return slot;
  return `${m[2]}:00 ${ZONE_NAMES[m[1]] || m[1].toUpperCase()}`;
}

// Minutes from `nowIso` until the next occurrence of a slot, resolved in that
// slot's OWN timezone. Computed by walking forward rather than by arithmetic on
// a fixed offset, because the offset is not fixed — a DST boundary between now
// and the target would make a subtraction silently wrong by an hour.
export function minutesUntilSlot(slot, nowIso) {
  const m = /^hour_([a-z]+)_(\d{2})$/.exec(slot);
  if (!m) return null;
  const zone = { utc: 'UTC', et: 'America/New_York', ldn: 'Europe/London', tyo: 'Asia/Tokyo' }[m[1]];
  if (!zone) return null;
  const target = Number(m[2]);
  const now = new Date(nowIso);
  if (hourInZone(now, zone) === target) return 0;
  for (let mins = 1; mins <= 24 * 60; mins++) {
    const probe = new Date(now.getTime() + mins * 60000);
    if (hourInZone(probe, zone) === target && probe.getUTCMinutes() === 0) return mins;
  }
  return null;
}

// Attaches the best/worst-hour read for the covered universe, plus how long
// until each window opens, so the dashboard can say "in 40 minutes" rather
// than making the reader do UTC arithmetic.
export function attachBestHours(payload, nowIso) {
  const edge = payload && payload.todEdge;
  if (!edge) return payload;
  const universe = dayTradingUniverse(payload);
  const out = {};
  for (const key of universe) {
    const [assetClass, symbol] = key.split('|');
    const e = edge[symbol];
    if (!e || (!e.buyHour && !e.sellHour)) continue;
    const decorate = (h) => (h ? {
      ...h,
      label: slotLabel(h.slot),
      minutesUntil: minutesUntilSlot(h.slot, nowIso),
      // Honest about costs: an edge smaller than a round trip is reported, but
      // never as something to act on by itself.
      beatsCosts: Math.abs(h.meanPct) > TOD_TYPICAL_ROUND_TRIP_COST_PCT
    } : null);
    out[key] = {
      symbol, asset_class: assetClass,
      buy: decorate(e.buyHour),
      sell: decorate(e.sellHour),
      assumedRoundTripCostPct: TOD_TYPICAL_ROUND_TRIP_COST_PCT
    };
  }
  if (!Object.keys(out).length) return payload;
  return { ...payload, bestHours: out };
}

// --------------------- DAY-TRADING RANGE EXHAUSTION -------------------------
// User-requested 2026-08-30: "tell me the asset has gone up or down enough for
// the day so I can short or long it."
//
// The yardstick is the asset's own median daily range (high - low), from
// asset_daily_range — a 3% move is noise for an asset that routinely travels
// 8% in a session and a big day for one that usually travels 1.5%, so a fixed
// percentage threshold would be meaningless across a 100-asset universe.
//
// Extension is measured against p80 of that distribution, not a multiple of the
// median: "today's move in ONE direction is already larger than 80% of this
// asset's COMPLETE daily ranges" is a statement about the asset's own realized
// behaviour, where "1.5x the median" would just be an arbitrary constant.
//
// Honesty about what this is: a mean-reversion premise. The one thing this
  // engine has actually measured nearby did not establish a usable after-cost
  // edge. These are therefore observations with confirming measurements, never
  // candidate entries. A separate versioned forecast would have to earn a
  // directional record before any long/short field could be added.
const DAY_RANGE_MIN_SAMPLES = 20;
const DAY_RANGE_POS_BAR = 0.75;      // must also be sitting near the day's extreme
const DAY_RANGE_QUIET_FRACTION = 0.4; // below 40% of a normal day = nothing to fade yet
const DAY_RANGE_MIN_MEDIAN_PCT = 0.25;  // mirrors MIN_MEANINGFUL_MEDIAN_RANGE_PCT in archive.mjs
// Above this multiple of a normal day, do not offer a fade. Two separate
// reasons, and both point the same way: a move this size is usually a data
// artifact (a bad tick, a mismatched session open, two assets sharing a
// ticker), and on the occasions it is real it is a dislocation — a hack, a
// depeg, a delisting — which is precisely the thing you must not mean-revert
// into. Real dislocations already have their own alerts (checkAndNotifyHacks /
// checkAndNotifySuddenMoves); this read deliberately stays out of their way.
const DAY_RANGE_MAX_PLAUSIBLE_MEDIANS = 8;

// Confirmation, so a stretched reading never fires alone — the same discipline
// every other technique in this engine follows. Each is independently
// meaningful at an extreme, and only their presence is claimed, not their
// weight.
export function dayRangeConfirmations(row, side) {
  const out = [];
  if (!row) return out;
  const rsi = row.rsi;
  if (side === 'short' && rsi != null && rsi >= 70) out.push(`RSI ${rsi.toFixed(0)} overbought`);
  if (side === 'long' && rsi != null && rsi <= 30) out.push(`RSI ${rsi.toFixed(0)} oversold`);
  if (row.volRatio != null && row.volRatio >= 1.5) out.push(`volume ${row.volRatio.toFixed(1)}x average`);
  const f = row.funding && Number.isFinite(row.funding.rate) ? row.funding.rate : null;
  if (side === 'short' && f != null && f > 0.0005) out.push(`funding ${(f * 100).toFixed(3)}% — longs crowded`);
  if (side === 'long' && f != null && f < -0.0005) out.push(`funding ${(f * 100).toFixed(3)}% — shorts crowded`);
  if (side === 'short' && row.rangePos != null && row.rangePos >= 0.95) out.push('at the top of its 1-year range');
  if (side === 'long' && row.rangePos != null && row.rangePos <= 0.05) out.push('at the bottom of its 1-year range');
  return out;
}

// session: { open, high, low } tracked live by the Worker's own cron (see
// updateSessionExtremes) — deliberately NOT from asset_hourly_bars, which only
// has current data for 2 of the 7 favorites, nor from intraday_price_ticks,
// which the dropped GitHub cron left at ~8 samples/day.
export function dayRangeSignal(symbol, price, session, rangeStats, row) {
  const stats = rangeStats && rangeStats[symbol];
  if (!stats || !Number.isFinite(stats.medianPct) || stats.samples < DAY_RANGE_MIN_SAMPLES) return null;
  // A near-zero median is never a usable denominator: it makes every move look
  // infinitely extended and every division produce null or Infinity.
  // computeDailyRangeStats already filters these out at the source (stablecoins
  // and sub-cent precision artifacts); this is the second line of defence so a
  // stale or hand-edited row cannot turn into a stream of false entry alerts.
  if (stats.medianPct < DAY_RANGE_MIN_MEDIAN_PCT) return null;
  if (!session || !Number.isFinite(session.open) || !session.open) return null;
  if (!Number.isFinite(price) || price <= 0) return null;

  const high = Math.max(session.high ?? price, price);
  const low = Math.min(session.low ?? price, price);
  const rangePct = ((high - low) / session.open) * 100;
  const movePct = ((price - session.open) / session.open) * 100;
  const usedPct = stats.medianPct > 0 ? (rangePct / stats.medianPct) * 100 : null;
  const moveInMedians = stats.medianPct > 0 ? movePct / stats.medianPct : null;
  const posInDayRange = high > low ? clamp((price - low) / (high - low), 0, 1) : 0.5;

  const bar = Number.isFinite(stats.p80Pct) && stats.p80Pct > 0 ? stats.p80Pct : stats.medianPct;
  let state = 'normal';
  if (movePct >= bar) state = 'extended-up';
  else if (movePct <= -bar) state = 'extended-down';
  else if (usedPct != null && usedPct < DAY_RANGE_QUIET_FRACTION * 100) state = 'quiet';

  // Implausible or dislocation-sized: report the numbers, offer no inference.
  const beyondPlausible = moveInMedians != null && Math.abs(moveInMedians) > DAY_RANGE_MAX_PLAUSIBLE_MEDIANS;
  if (beyondPlausible) state = 'dislocated';

  let watch = null;
  if (beyondPlausible) watch = null;
  else if (state === 'extended-up' && posInDayRange >= DAY_RANGE_POS_BAR) {
    const reasons = dayRangeConfirmations(row, 'short');
    watch = reasons.length ? { reasons } : null;
  } else if (state === 'extended-down' && posInDayRange <= 1 - DAY_RANGE_POS_BAR) {
    const reasons = dayRangeConfirmations(row, 'long');
    watch = reasons.length ? { reasons } : null;
  }

  return {
    medianPct: stats.medianPct,
    p80Pct: stats.p80Pct,
    samples: stats.samples,
    // What a normal day is worth in price terms at the CURRENT price — the
    // form that is actually usable for sizing a stop or a target.
    medianAbs: price * stats.medianPct / 100,
    open: session.open, high, low,
    rangePct, usedPct, movePct, moveInMedians, posInDayRange,
    state, watch
  };
}

// Running session high/low/open per symbol, accumulated from the Worker's own
// 5-minute price ticks and kept in KV. Self-sufficient by design: this is the
// one part of the day-trading read that has to be continuously sampled, and
// every GitHub-driven source for it is unreliable here.
//
// Rolls at UTC midnight. A symbol first seen mid-session gets that first tick
// as its open, which is honest (we genuinely do not know where it opened) and
// self-corrects at the next roll.
export function updateSessionExtremes(prev, prices, nowIso) {
  const date = nowIso.slice(0, 10);
  const base = prev && prev.date === date && prev.bySymbol ? prev.bySymbol : {};
  // Carry every symbol already tracked today forward, THEN merge this tick in.
  // Rebuilding from only the current tick would drop any symbol the live fetch
  // happened to miss — and it does miss them routinely (CoinGecko rate limits,
  // a thin/renamed id, a Yahoo hiccup; see buildLivePrices' own fallback). That
  // would silently reset the day's accumulated high/low, which is the one piece
  // of state here that cannot be recovered after the fact.
  const next = { ...base };
  // Keyed "assetClass|symbol", never the bare ticker. A ticker is not unique
  // across asset classes — DASH is Dash the crypto AND DoorDash the equity, and
  // both arrive in the same tick. Keying by symbol alone merged them into one
  // synthetic asset whose session ran from $237 down to $41, produced a -82%
  // "move", and fired a candidate LONG on a stock that had not moved.
  const merge = (table, assetClass) => {
    for (const [symbol, tick] of Object.entries(table || {})) {
      const price = tick && tick.price;
      if (!Number.isFinite(price) || price <= 0 || tick.copied_from !== undefined) continue; // an old price is not a new tick
      // Nor is yesterday's: a quote from 23:59, or Friday's close on a Saturday.
      const seen = tick.at ?? tick.traded_at;
      if (Number.isFinite(seen) && new Date(seen).toISOString().slice(0, 10) !== date) continue;
      const key = `${assetClass}|${symbol}`;
      // Another coin under the same ticker starts its own day.
      const cur = otherCoin(tick, next[key]) ? null : next[key];
      const id = tick.id ? { id: tick.id } : cur?.id ? { id: cur.id } : {};
      next[key] = cur
        ? { ...id,  open: cur.open, high: Math.max(cur.high, price), low: Math.min(cur.low, price), last: price }
        : { ...id, open: price, high: price, low: price, last: price };
    }
  };
  merge(prices && prices.crypto, 'crypto');
  merge(prices && prices.stocks, 'stock');
  return { date, updated_at: nowIso, bySymbol: next };
}

// ----------------------------- WORKER ENTRY ---------------------------------

export default {
  // Cloudflare's cron is the one scheduler in this system that actually fires
  // on time, so it now owns the freshness that users see, rather than only
  // forwarding a request to GitHub Actions and hoping.
  //
  // Two independent jobs, deliberately not chained: refreshing the live price
  // layer must not be skipped just because a GitHub dispatch failed (which it
  // did, silently, with HTTP 403 for as long as the token stayed unscoped).
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(refreshLivePriceLayer(env));
    ctx.waitUntil(dispatchTradeJournalAlerts(env).catch((error) => {
      console.error('Account journal alert dispatch failed:', error.message);
    }));
    // Before the refresh dispatch, not after: the existing tests capture the
    // LAST waitUntil promise as "the refresh result", and these must not
    // displace it. Each cadence lane is independent -- one failing token or
    // one GitHub outage must not stop the others or the price layer.
    for (const spec of CADENCE_DISPATCHES) {
      ctx.waitUntil(dispatchWorkflowOnCadence(env, spec).catch((error) => {
        console.error(`Cadence dispatch failed for ${spec.workflow}:`, error.message);
      }));
    }
    ctx.waitUntil(dispatchRefreshIfStale(env).catch((error) => {
      console.error('Stale signals payload refresh dispatch failed:', error.message);
    }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = url.pathname;

    // The zone has no "Always Use HTTPS" rule, so plain-HTTP requests reached
    // this route and were served in the clear (HSTS only helps after a first
    // secure visit; the domain is not preloaded). Production host only, so
    // local wrangler dev on http://localhost keeps working.
    if (url.protocol === 'http:' && url.hostname.endsWith('frontiercapitalsignals.com')) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    // Normalize the mount so it works whether bound at /signals* or served
    // at the zone root during local testing.
    if (path === MOUNT) {
      return Response.redirect(url.origin + MOUNT + '/', 301);
    }
    if (path.startsWith(MOUNT)) path = path.slice(MOUNT.length) || '/';

    const watchRoute = /^\/(near|xlm|btc|eth)\/?$/.exec(path);
    if (watchRoute) {
      return new Response(await watchPage(env.FCS_DB,watchRoute[1].toUpperCase()), { headers: {
        ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': PAGE_CSP, 'X-Frame-Options': 'DENY'
      } });
    }

    if (path === '/research/large-moves') {
      return Response.redirect(url.origin + MOUNT + '/research/large-moves/', 301);
    }
    if (path === '/research/large-moves/') {
      return new Response(LARGE_MOVES_PAGE_HTML, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=600',
          'Content-Security-Policy': PAGE_CSP,
          'X-Frame-Options': 'DENY',
          ...SECURITY_HEADERS
        }
      });
    }

    // Private account journal. Authentication is checked before any D1 read;
    // these responses never use the public API's CORS or cache headers.
    if (path === '/trades' || path === 'trades') {
      return handleTradeJournalRequest(request, env, url, 'html');
    }
    if (path === '/api/trades' || path === 'api/trades') {
      return handleTradeJournalRequest(request, env, url, 'json');
    }
    if (path === '/api/trades.csv' || path === 'api/trades.csv') {
      return handleTradeJournalRequest(request, env, url, 'csv');
    }

    // Public signals API — this route only reads KV. The authenticated trade
    // journal above is the deliberately separate D1-backed exception. The
    // engine (buildPayload, ~130
    // outbound fetches + indicator math across ~260 assets) runs in a
    // scheduled GitHub Actions job instead, which writes the result straight
    // into this namespace. Keeping fetch() to a single KV read means this
    // stays well inside Workers Free plan's 50-subrequest / 10ms-CPU caps
    // even though the engine itself does not.
    if (path === '/api/signals' || path === 'api/signals') {
      const cached = await getCached(env);
      if (cached) {
        const fresh = isFresh(cached);
        if (!fresh) queueStaleCacheRefresh(env, ctx);
        // Overlay the cron-refreshed price layer. The learned layer (weights,
        // calibration, technique votes) is only as current as the last heavy
        // build, but there is no reason to also show a stale PRICE next to it
        // when a 5-minutes-old one is sitting in KV. Both timestamps travel
        // with the payload so the dashboard can say which half is which
        // instead of flattening it to one "STALE" badge.
        const live = await getCachedLivePrices(env);
        const session = await getSessionExtremes(env);
        const merged = attachBestHours(attachDayRange(mergeLivePrices(cached, live), live, session), new Date().toISOString());
        return json(merged, {
          'X-FCS-Cache': fresh ? 'hit' : 'stale',
          'X-FCS-Prices': live ? 'live' : 'build'
        });
      }
      return json({ error: 'signals not yet built — waiting on the first scheduled build to populate the cache' }, { 'X-FCS-Cache': 'empty' });
    }

    if (path === '/api/refresh-status' || path === 'api/refresh-status') {
      const status = await getRefreshDispatchStatus(env);
      return json(status || { result: 'unknown', message: 'No stale-cache dispatch has been recorded in the last 24 hours.' }, { 'Cache-Control': 'no-store' });
    }

    // Day-trading intraday read: single KV read, same "Worker only ever
    // serves a pre-computed payload" shape as /api/signals above, just a
    // separate pipeline/key (scripts/intraday-tick.mjs, its own 5-minute
    // cron) with a much shorter expected freshness window. Deliberately
    // no leverage, liquidation price, or position-size figures in this
    // payload — see scripts/intraday.mjs's paper-trading section for why.
    // Day-trading read, assembled live by this Worker. Replaces the GitHub
    // intraday pipeline, which was delivering ~2 of 288 requested runs a day.
    if (path === '/api/scalp' || path === 'api/scalp') {
      const cached = await getCached(env);
      if (!cached) return json({ error: 'signals not yet built' }, { 'Cache-Control': 'no-store' });
      const live = await getCachedLivePrices(env);
      const session = await getSessionExtremes(env);
      const view = buildScalpView(cached, live, session, new Date().toISOString());
      if (!view) return json({ error: 'no measured day-trading read available yet — needs a session of price ticks and a median daily range' }, { 'Cache-Control': 'no-store' });
      return json(view, { 'Cache-Control': 'no-store', 'X-FCS-Prices': live ? 'live' : 'build' });
    }

    if (path === '/api/intraday' || path === 'api/intraday') {
      return json({
        deprecated: true,
        direction: null,
        horizon: null,
        target: null,
        superseded_by: '/signals/api/scalp',
        warning: 'The former directional intraday model did not demonstrate a usable edge and is no longer published. The scalp endpoint contains fresh measurements only.'
      }, { 'Cache-Control': 'no-store', 'X-FCS-Cache': 'disabled' });
    }

    // Live price ticks between hourly rebuilds — deliberately the one
    // exception to the "single KV read" rule above. Symbols come from the
    // cached payload itself (whatever's currently displayed), never from
    // the request, so a caller can't make this fan out to an arbitrary
    // number of upstream calls. Worst case is one CoinGecko call plus one
    // Yahoo call per displayed equity (at most 20, deduped) — comfortably
    // inside the 50-subrequest cap, and cheap on CPU since there's no
    // indicator math here, just passthrough JSON. Scores, ranges, and
    // every technique call still only change on the hourly rebuild — this
    // route only ever touches price and 24h change.
    if (path === '/api/prices' || path === 'api/prices') {
      const cached = await getCached(env);
      if (!cached) return json({ error: 'signals not yet built' }, { 'Cache-Control': 'no-store' });

      // See LIVE_PRICE_CACHE_KEY's docs: this is what actually keeps
      // CoinGecko's free-tier rate limit from biting under real traffic,
      // not a retry. Response is identical to a fresh fetch either way —
      // X-FCS-Live-Cache just says which path served it.
      const cachedLive = await getCachedLivePrices(env);
      // Age-based, not expiry-based: the value deliberately outlives its
      // freshness window so /api/signals always has something to merge.
      if (cachedLive && isLivePriceFresh(cachedLive)) {
        return json(cachedLive, { 'Cache-Control': 'no-store', 'X-FCS-Live-Cache': 'hit' });
      }

      const body = await buildLivePrices(env, cached, { previous: cachedLive });
      ctx.waitUntil(putCachedLivePrices(env, body));
      return json(body, { 'Cache-Control': 'no-store', 'X-FCS-Live-Cache': 'miss' });
    }

    // Per-asset accuracy drill-down: every technique's measured accuracy
    // for one symbol (not just the single best one the main payload shows
    // via topIndicator), plus its range-prediction hit rate and score
    // history. A deliberate, narrow exception to "the Worker only ever
    // reads KV" (see buildPayload's docs) — that rule exists to keep the
    // *heavy engine* (~130 fetches + indicator math across ~260 assets)
    // off the Worker, not to ban D1 outright. An occasional single-symbol
    // read is trivial by comparison and stays well inside Workers Free
    // plan's per-request limits regardless of which plan is active.
    // RSS feed of every notification actually sent (reversal/peak-bottom,
    // confident-move, hack, sudden-move, consolidation — see scripts/notify.mjs) — user-requested
    // 2026-08-24, "a sort of rss feed on the side for the news and
    // notifications," a persistent, browsable/subscribable complement to
    // the ntfy push channel (which is momentary — nothing to look back
    // through once a notification's gone). Same narrow D1-read exception
    // as /api/asset/ above, same rate limiting.
    if (path === '/api/feed' || path === 'api/feed' || path === '/api/feed.xml' || path === 'api/feed.xml') {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (isRateLimited(ip)) {
        return new Response('rate limited, try again shortly', { status: 429, headers: { 'Retry-After': '60', ...SECURITY_HEADERS } });
      }
      if (!env.FCS_DB) return new Response('feed not available (D1 not bound)', { status: 503, headers: SECURITY_HEADERS });
      // The last good feed is kept in KV and served when D1 refuses the read.
      // On 2026-11-04 D1 answered "7429 DB is overloaded" while the hourly build
      // ran its reliability scans, and readers (and the health probe) got a 500
      // for an alert list that had not changed. It is rewritten only when the
      // newest alert changes, so this costs one KV read per request.
      const FEED_KEY = 'feed:last-good';
      const feedHeaders = { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS };
      try {
        const rows = await env.FCS_DB.prepare('SELECT kind, symbol, title, message, click_url, sent_at FROM notification_log ORDER BY sent_at DESC LIMIT 100').all();
        const items = (rows.results || []).map((r) => {
          const link = r.click_url || 'https://frontiercapitalsignals.com/signals/';
          return `<item>
      <title>${xmlEscape(r.title)}</title>
      <link>${xmlEscape(link)}</link>
      <description>${xmlEscape(r.message)}</description>
      <category>${xmlEscape(r.kind)}</category>
      <pubDate>${new Date(r.sent_at).toUTCString()}</pubDate>
      <guid isPermaLink="false">fcs-${xmlEscape(r.kind)}-${xmlEscape(r.symbol)}-${xmlEscape(r.sent_at)}</guid>
    </item>`;
        }).join('\n    ');
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Frontier Capital Signals — Alerts</title>
    <link>https://frontiercapitalsignals.com/signals/</link>
    <description>Peak/bottom signals, confident move alerts, hack alerts, sudden-move alerts, and consolidation alerts from the FCS confluence engine.</description>
    <language>en-us</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    ${items}
  </channel>
</rss>`;
        if (env.FCS_CACHE) {
          const newest = String(((rows.results || [])[0] || {}).sent_at || '');
          try {
            const kept = await env.FCS_CACHE.get(FEED_KEY, 'json');
            if (!kept || kept.newest !== newest) await env.FCS_CACHE.put(FEED_KEY, JSON.stringify({ newest, xml }));
          } catch { /* a missed copy only matters if D1 also fails later */ }
        }
        return new Response(xml, { headers: feedHeaders });
      } catch (e) {
        try {
          const kept = env.FCS_CACHE && await env.FCS_CACHE.get(FEED_KEY, 'json');
          if (kept && kept.xml) return new Response(kept.xml, { headers: { ...feedHeaders, 'Cache-Control': 'public, max-age=60', 'X-FCS-Feed': 'last-good' } });
        } catch { /* fall through to the error below */ }
        return new Response('feed query failed: ' + String((e && e.message) || e), { status: 500, headers: SECURITY_HEADERS });
      }
    }

    if (path.startsWith('/api/asset/') || path.startsWith('api/asset/')) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (isRateLimited(ip)) {
        return new Response(JSON.stringify({ error: 'rate limited, try again shortly' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60', ...SECURITY_HEADERS }
        });
      }
      const raw = path.slice(path.indexOf('asset/') + 'asset/'.length);
      const symbol = decodeURIComponent(raw).toUpperCase();
      if (!symbol) return json({ error: 'symbol required' });
      if (!env.FCS_DB) return json({ error: 'per-asset detail not available (D1 not bound)' });
      try {
        const [techRows, rangeRows, snapRows] = await Promise.all([
          env.FCS_DB.prepare('SELECT technique_id, horizon_hours, correct, total, accuracy FROM technique_reliability WHERE symbol = ?').bind(symbol).all(),
          env.FCS_DB.prepare('SELECT horizon_hours, hits, total, accuracy FROM range_reliability WHERE symbol = ?').bind(symbol).all(),
          env.FCS_DB.prepare('SELECT snapshot_date, score, samples FROM asset_score_snapshots WHERE symbol = ? ORDER BY snapshot_date DESC LIMIT 90').bind(symbol).all()
        ]);
        const techniques = (techRows.results || []).map((r) => ({
          id: r.technique_id, horizonHours: r.horizon_hours, correct: r.correct, total: r.total, accuracy: r.accuracy,
          leading: TECHNIQUE_META[r.technique_id] ? TECHNIQUE_META[r.technique_id].leading : null
        }));
        const range = (rangeRows.results || []).map((r) => ({ horizonHours: r.horizon_hours, hits: r.hits, total: r.total, accuracy: r.accuracy }));
        const scoreHistory = (snapRows.results || []).map((r) => ({ date: r.snapshot_date, score: r.score, samples: r.samples }));
        // Simple drift flag: trailing-30-snapshot score vs. all-time —
        // enough of a trend line to notice a regime change, not a
        // full statistical test.
        let drift = null;
        if (scoreHistory.length >= 2) {
          const recent = scoreHistory.slice(0, Math.min(30, scoreHistory.length));
          const recentAvg = recent.reduce((a, r) => a + r.score, 0) / recent.length;
          const allTimeAvg = scoreHistory.reduce((a, r) => a + r.score, 0) / scoreHistory.length;
          drift = Math.round(recentAvg - allTimeAvg);
        }
        return json({ symbol, techniques, range, scoreHistory, drift }, { 'Cache-Control': 'public, max-age=300' });
      } catch (e) {
        return json({ error: 'per-asset query failed', detail: String((e && e.message) || e) });
      }
    }

    // Dashboard (any other path under the mount)
    return new Response(PAGE_HTML, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=600',
        'Content-Security-Policy': PAGE_CSP,
        'X-Frame-Options': 'DENY',
        ...SECURITY_HEADERS
      }
    });
  }
};
