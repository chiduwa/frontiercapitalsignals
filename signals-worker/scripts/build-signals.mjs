import { buildMarketExplanations,persistLiquidations } from './market-explanations.mjs';
import { loadSessionHealth } from './session-health.mjs';
// Runs the Frontier Capital Signals engine (the same buildPayload() the
// Worker used to run inline) in a normal Node process — no 10ms-CPU or
// 50-subrequest ceiling here, unlike Workers Free plan — then writes the
// result straight into the Worker's KV namespace over the Cloudflare API.
// Also drives the reliability-learning loop (scripts/reliability.mjs):
// loads each technique's measured per-asset accuracy from D1, feeds it into
// this run's scoring as a weight adjustment, then logs this run's votes and
// scores whichever past forecasts have now matured.
// Invoked hourly by .github/workflows/signals-refresh.yml.
//
// Required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_KV_NAMESPACE_ID
// Optional env: TREFIS_OVERRIDES
// Optional (enables reliability weighting when set): FCS_D1_DATABASE_ID
import { TECHNIQUE_META, buildPayload, sanitizePayloadForPublication, carryForwardCollapsedClasses, CACHE_KEY, coingeckoSimplePrice, yahooQuote, getCryptoMarkets, getFundingMap, CRYPTO_BLOCKLIST, CRYPTO_MIN_MCAP, CRYPTO_MIN_VOLUME, STOCK_WATCHLIST, hasCrossClassTickerCollision } from '../worker.js';
import { ledgerCacheStatus } from './ledger-cache.mjs';
import { loadReliability, loadTechniquePriors, loadComboReliability, loadMoveStats, loadRangeReliability, loadCalibration, loadDetailedCalibration, loadDirectionBaselines, loadDailyRangeStats, loadTimeOfDayEdge, loadTimeOfDayStats, loadFundingHistory, loadSentimentMap, loadLeadLagSignals, loadSwingTimeStats, loadRecentEvents, loadIvHistory, loadRegimeReliability, loadSrLevels, loadSrBreakStats, loadQualityData, loadRotationStatus, loadCallFlipData, loadLongTermBottomStatus, loadRetrospective, loadQuantResearch, loadExcursionEvidence, EXCURSION_MIN_SAMPLES, buildPublicationSnapshots, logRun, evaluateMatured, evaluateTimeOfDay, snapshotAssetScores, detectAndLogCallFlips, evaluateCallFlips } from './reliability.mjs';
import { checkAndNotifyReversals, checkAndNotifySuddenMoves, checkAndNotifyConsolidations, checkAndNotifyConfidentMoves } from './notify.mjs';
import { upsertMarketSentiment, loadRecentBars, loadTvlSeries, loadMarketReturn, loadYieldSpreadChange } from './archive.mjs';
import { selectIntradayWatchlist } from './intraday.mjs';
import { collectRangeContext, kvRangeStore } from './range-context-io.mjs';
import { collectCloses } from "./closing-times.mjs";
import { loadLatestMarketContext } from './market-context.mjs';
import { loadXsCoefficients, writeXsForecasts, loadDecileEvidence, xsDecileIsPublishable } from './cross-sectional.mjs';
import { loadLatestFundamentals } from './fundamentals-panel.mjs';
import { d1 } from './d1-client.mjs';
import { loadAdaptiveHealth } from './adaptive-research.mjs';
import { loadHierarchicalHealth } from './hierarchical-research.mjs';
import { loadTournamentHealth } from './model-tournament-io.mjs';
import { loadBigMoveWatch } from './big-move-watch-io.mjs';
import { buildDayZones } from './day-zones.mjs';
import { buildExpectedMove } from './expected-move.mjs';
import { buildSetups } from './setups.mjs';
import { buildMarketTrend } from './market-trend.mjs';
import { loadDecouplingWatch } from './decoupling-watch-io.mjs';
import { loadCoinRotation } from './coin-rotation-io.mjs';
import { loadLowcapWatch } from './lowcap-watch-io.mjs';
import { loadExhaustion } from './exhaustion-io.mjs';
import { loadDataHealth } from './data-watch.mjs';
import { loadProfitGrowth, loadCompanyProfitMetrics } from './profit-growth.mjs';
import { FOLLOWED, phoneOn } from '../push-policy.js';

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_KV_NAMESPACE_ID, FCS_D1_DATABASE_ID, TREFIS_OVERRIDES, GITHUB_EVENT_NAME, FORCE_REFRESH, NTFY_TOPIC } = process.env;
for (const [name, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_KV_NAMESPACE_ID })) {
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
}

// FCS_KV_NAMESPACE_ID switches the learning loaders to ledger-cache.mjs.
const env = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, FCS_KV_NAMESPACE_ID, NTFY_TOPIC, CMC_API_KEY: process.env.CMC_API_KEY };

// GitHub Actions' `schedule` trigger is only a request, not a guarantee —
// confirmed live over 97 scheduled runs: average gap 142min against the
// intended 60min cadence, worst observed 281min, never once early. The
// Worker therefore has an independent Cloudflare cron that dispatches this
// workflow when KV is stale. Both native schedule events and the dispatcher's
// explicit force=false runs preserve this check: skip the ~130-fetch rebuild
// and its D1 writes when the last build is still fresh, so recovery retries
// cannot double-log votes/prices or turn into a queued rebuild backlog. A
// manual workflow_dispatch defaults to force=true and still always rebuilds.
const FRESH_ENOUGH_MINUTES = Number(process.env.SIGNALS_FRESH_ENOUGH_MINUTES || 50);

// Phase 7 (event-driven refresh): a fresh-by-the-clock cache can still be
// stale in the sense that actually matters if the market just moved hard.
// Deliberately NOT built on /api/prices (the Worker's own live-price
// route) — that route only runs while a dashboard tab is actively polling
// it, so detection would go silent exactly when an unattended move is most
// likely (overnight/weekend), the opposite of what this needs. Instead
// this runs right here, inside the already-unconditionally-firing 5-minute
// cron, using the same two cheap no-auth calls /api/prices itself uses
// (coingeckoSimplePrice, yahooQuote) — a handful of requests, not the full
// ~130-fetch engine — against a small, liquid, already-tracked watchlist
// (BTC/ETH/SPY/QQQ, all already present in every cached payload's
// `overview`, so there's a "last known price" to compare against with no
// extra storage). Any single leg failing (a bad quote, a rate limit) just
// skips that one symbol, never blocks the real freshness decision.
const BIG_MOVE_PCT = { crypto: 3, equity: 1.5 };
async function checkForBigMove(cachedOverview) {
  if (!cachedOverview) return null;
  const watchlist = [
    { kind: 'crypto', id: 'bitcoin', label: 'BTC', cached: cachedOverview.btc },
    { kind: 'crypto', id: 'ethereum', label: 'ETH', cached: cachedOverview.eth },
    { kind: 'equity', symbol: 'SPY', label: 'SPY', cached: cachedOverview.spy },
    { kind: 'equity', symbol: 'QQQ', label: 'QQQ', cached: cachedOverview.qqq }
  ].filter((w) => w.cached && w.cached.price);
  if (!watchlist.length) return null;

  const cryptoIds = watchlist.filter((w) => w.kind === 'crypto').map((w) => w.id);
  const equitySymbols = watchlist.filter((w) => w.kind === 'equity').map((w) => w.symbol);
  const [cryptoLive, equityLive] = await Promise.all([
    cryptoIds.length
      ? coingeckoSimplePrice(cryptoIds).catch((e) => { console.error('big-move check: coingeckoSimplePrice failed:', e.message); return {}; })
      : Promise.resolve({}),
    Promise.all(equitySymbols.map((s) => yahooQuote(s).catch((e) => { console.error(`big-move check: yahooQuote failed for ${s}:`, e.message); return null; })))
  ]);
  const equityBySymbol = Object.fromEntries(equitySymbols.map((s, i) => [s, equityLive[i]]));

  for (const w of watchlist) {
    const live = w.kind === 'crypto' ? (cryptoLive[w.id] && cryptoLive[w.id].price) : (equityBySymbol[w.symbol] && equityBySymbol[w.symbol].price);
    if (live == null) continue;
    const movePct = Math.abs((live / w.cached.price - 1) * 100);
    const threshold = BIG_MOVE_PCT[w.kind];
    if (movePct >= threshold) return `${w.label} moved ${movePct.toFixed(1)}% since the last build (>= ${threshold}% threshold)`;
  }
  return null;
}

// The payload currently being served. Read once and used twice: by the
// freshness gate below, and after the build by carryForwardCollapsedClasses,
// which keeps a class's last good boards when this build's feed for it
// collapsed. Null when unreadable; both callers treat that as "no previous".
const cacheUrl = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces/${FCS_KV_NAMESPACE_ID}/values/${encodeURIComponent(CACHE_KEY)}`;
let previousPayload = null;
let previousReadStatus = null;
try {
  const existingRes = await fetch(cacheUrl, { headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` } });
  previousReadStatus = existingRes.status;
  if (existingRes.ok) previousPayload = await existingRes.json().catch(() => null);
} catch (e) {
  console.error('could not read the payload currently served (carry-forward and freshness gate both fall back to "no previous"):', e.message);
}

const obeyFreshnessGate = GITHUB_EVENT_NAME === 'schedule'
  || (GITHUB_EVENT_NAME === 'workflow_dispatch' && String(FORCE_REFRESH).toLowerCase() === 'false');
if (obeyFreshnessGate) {
  try {
    if (previousReadStatus === 200) {
      const existing = previousPayload;
      const ageMinutes = existing && existing.generated_at ? (Date.now() - new Date(existing.generated_at).getTime()) / 60000 : Infinity;
      if (ageMinutes < FRESH_ENOUGH_MINUTES) {
        const bigMove = await checkForBigMove(existing && existing.overview).catch((e) => {
          console.error('big-move check failed unexpectedly, falling back to the normal time-based skip:', e.message);
          return null;
        });
        if (bigMove) {
          console.log(`proceeding despite a fresh cache (${ageMinutes.toFixed(1)}min old): ${bigMove} — a real gap to fill, not just insurance`);
        } else {
          console.log(`skip: last build is only ${ageMinutes.toFixed(1)}min old (< ${FRESH_ENOUGH_MINUTES}min) and no watchlist symbol has moved enough to force an early rebuild — this scheduled slot is just extra insurance against a delayed/dropped firing, not a real gap to fill`);
          process.exit(0);
        }
      } else {
        console.log(`proceeding: last build is ${ageMinutes === Infinity ? 'unknown age' : ageMinutes.toFixed(1) + 'min old'} (>= ${FRESH_ENOUGH_MINUTES}min)`);
      }
    } else {
      console.log(`proceeding: could not read existing KV value (HTTP ${previousReadStatus ?? 'no response'}), building fresh`);
    }
  } catch (e) {
    console.error('staleness pre-check failed, proceeding with a full build anyway (safer than skipping on an unknown state):', e.message);
  }
}

// The data refresh is not load-bearing on D1, but directional publication is:
// if reliability evidence is unavailable the page still refreshes prices and
// descriptive screens while calls fail closed. Unknown evidence is never
// treated as a full-weight heuristic vote.
const YIELD_CURVE_VOTES = !TECHNIQUE_META.yieldcurve.paused;
let reliability, techniquePriors, comboReliability, reliabilityByHorizon, moveStats, rangeReliability, todStats, fundingHistory, sentimentMap, leadLagSignals, leaderReturns, swingTimeStats, recentEvents, tvlSeries, ivHistory, reliabilityByRegime, srLevels, srBreakStats, marketReturn, yieldSpreadChange, qualityData, rotationStatus, callFlipData, longTermBottomStatus, directionBaselines, detailedCalibration, scoreCalibration, dailyRangeStats, todEdge;
// Cross-sectional lane coefficients. Defaults to {} so a D1 outage makes the
// lane abstain silently rather than throwing inside the build.
let xsCoefficients = {};
let decileEvidence = {};
let liveFundamentals = new Map();
if (FCS_D1_DATABASE_ID) {
  try {
    const rel = await loadReliability(env);
    reliability = rel.blended;
    reliabilityByHorizon = rel.byHorizon;
    console.log(`loaded reliability stats for ${Object.keys(reliability).length} (symbol, technique) pairs`);
    techniquePriors = await loadTechniquePriors(env);
    console.log(`loaded technique priors for ${Object.keys(techniquePriors.byAssetClass.crypto || {}).length} crypto and ${Object.keys(techniquePriors.byAssetClass.stock || {}).length} stock techniques`);
    comboReliability = await loadComboReliability(env);
    console.log(`loaded combo reliability for ${Object.keys(comboReliability).length} (symbol, technique-pair) records`);
    moveStats = await loadMoveStats(env);
    console.log(`loaded realized-move stats for ${Object.keys(moveStats).length} (symbol, horizon) pairs`);
    rangeReliability = await loadRangeReliability(env);
    console.log(`loaded range-prediction stats for ${Object.keys(rangeReliability).length} symbols`);
    todStats = await loadTimeOfDayStats(env);
    console.log(`loaded time-of-day stats for ${Object.keys(todStats).length} (symbol, slot, horizon) triples`);
    fundingHistory = await loadFundingHistory(env);
    console.log(`loaded funding/OI percentile history for ${Object.keys(fundingHistory).length} symbols`);
    sentimentMap = await loadSentimentMap(env);
    console.log(`loaded per-asset sentiment for ${Object.keys(sentimentMap).length} symbols`);
    leadLagSignals = await loadLeadLagSignals(env);
    const leaderSymbols = [...new Set(Object.values(leadLagSignals).flat().map((r) => r.leaderSymbol))];
    console.log(`loaded lead/lag signals for ${Object.keys(leadLagSignals).length} followers, ${leaderSymbols.length} distinct leaders`);
    // Only the specific leader symbols actually registered — not the whole
    // archive — kept small and cheap regardless of how deep the archive
    // itself grows.
    leaderReturns = await loadRecentBars(env, leaderSymbols, 15);
    swingTimeStats = await loadSwingTimeStats(env);
    console.log(`loaded swing-time-of-day stats for ${Object.keys(swingTimeStats).length} (symbol, slot, extreme) triples`);
    recentEvents = await loadRecentEvents(env, new Date().toISOString());
    console.log(`loaded recent hack/exploit events for ${Object.keys(recentEvents).length} symbols`);
    tvlSeries = await loadTvlSeries(env);
    console.log(`loaded TVL trend series for ${Object.keys(tvlSeries).length} symbols`);
    ivHistory = await loadIvHistory(env);
    console.log(`loaded implied-vol history for ${Object.keys(ivHistory).length} symbols`);
    reliabilityByRegime = await loadRegimeReliability(env);
    console.log(`loaded regime-conditioned reliability: ${Object.keys(reliabilityByRegime.trending).length} trending pairs, ${Object.keys(reliabilityByRegime.choppy).length} choppy pairs`);
    srLevels = await loadSrLevels(env);
    console.log(`loaded support/resistance levels for ${Object.keys(srLevels).length} symbols`);
    srBreakStats = await loadSrBreakStats(env);
    console.log(`loaded support/resistance break-magnitude calibration for ${Object.keys(srBreakStats).length} (bucket, horizon) pairs`);
    marketReturn = await loadMarketReturn(env);
    console.log(`loaded broad-market return: ${marketReturn ? `chg24h=${marketReturn.chg24h?.toFixed(2)}% chg7d=${marketReturn.chg7d?.toFixed(2)}% (as of ${marketReturn.asOf})` : 'not enough history yet'}`);
    // Loaded and logged, but it does not vote (Claude and Codex, 2026-12-23).
    // `yieldcurve` was accepted on the 2YY=F future, which often did not move
    // for weeks. On official yields (FRED, 8 coins, 2017-2026) it showed no
    // edge: coins fell over the next day 47.9% of the time with the signal and
    // 49.3% without in 2017-21, 51.2% and 50.5% in 2022-26, and the difference
    // in 20% drops within a week was within chance in both halves.
    const spreadChange = await loadYieldSpreadChange(env);
    yieldSpreadChange = YIELD_CURVE_VOTES ? spreadChange : null;
    console.log(`loaded 2s10s yield spread change: ${spreadChange ? `${spreadChange.chg5d.toFixed(3)} over 5d (as of ${spreadChange.asOf})` : 'no current series'}${YIELD_CURVE_VOTES ? '' : ', not voting'}`);
    qualityData = await loadQualityData(env);
    console.log(`loaded utility/community fundamentals for ${Object.keys(qualityData).length} symbols`);
    rotationStatus = await loadRotationStatus(env);
    console.log(`loaded outperformer-rotation status: ${Object.keys(rotationStatus).length} symbol(s) currently rotating`);
    callFlipData = await loadCallFlipData(env, new Date().toISOString());
    console.log(`loaded call-flip history: ${Object.keys(callFlipData.recentFlips).length} symbol(s) recently flipped, ${Object.keys(callFlipData.stability).length} with enough evaluated flips to show a held/reverted rate`);
    longTermBottomStatus = await loadLongTermBottomStatus(env);
    console.log(`loaded long-term potential status: ${Object.keys(longTermBottomStatus).length} symbol(s) currently near a fresh multi-month/year low`);
    directionBaselines = await loadDirectionBaselines(env);
    const baselineSummary = Object.entries(directionBaselines)
      .filter(([k]) => k.endsWith('|all'))
      .map(([k, v]) => {
        const n = v.n_up + v.n_flat + v.n_down;
        return `${k.split('|')[0]} up=${(100 * v.n_up / n).toFixed(1)}% flat=${(100 * v.n_flat / n).toFixed(1)}% down=${(100 * v.n_down / n).toFixed(1)}% (n=${n})`;
      }).join('; ');
    console.log(`loaded no-skill direction baselines: ${baselineSummary || 'none measured yet, falling back to 0.5'}`);
    detailedCalibration = await loadDetailedCalibration(env);
    console.log(`loaded detailed calibration cells: ${Object.keys(detailedCalibration).length}`);
    scoreCalibration = await loadCalibration(env);
    console.log(`loaded pooled calibration buckets: ${Object.keys(scoreCalibration).length}`);
    dailyRangeStats = await loadDailyRangeStats(env);
    console.log(`loaded median daily ranges for ${Object.keys(dailyRangeStats).length} symbols`);
    xsCoefficients = await loadXsCoefficients(env);
    // The gate for the excess-return read on each board row. Loaded alongside
    // the coefficients because the two are useless apart: coefficients produce a
    // decile, evidence decides whether that decile may be shown.
    decileEvidence = await loadDecileEvidence(env);
    const publishable = Object.keys(decileEvidence).filter((k) => {
      const [cls, h, d] = k.split('|');
      return xsDecileIsPublishable(decileEvidence, cls, Number(h), Number(d));
    });
    liveFundamentals = await loadLatestFundamentals(d1, env);
    console.log(`[xs] live fundamentals: ${liveFundamentals.size} symbols carry non-price features`);
    console.log(`[xs] decile evidence: ${Object.keys(decileEvidence).length} cells, ${publishable.length} publishable${publishable.length ? ' — ' + publishable.join(', ') : ''}`);
    const xsSummary = Object.entries(xsCoefficients).flatMap(([cls, byHorizon]) =>
      Object.entries(byHorizon).map(([h, feats]) => {
        const sel = Object.keys(feats).filter((k) => feats[k].selected);
        return `${cls}/${h}d: ${sel.length ? sel.join(',') : 'none selected'}`;
      })).join('; ');
    console.log(`loaded cross-sectional coefficients — ${xsSummary || 'no fit yet, lane abstains'}`);
    todEdge = await loadTimeOfDayEdge(env);
    // Edge rows carry a slot name ('hour_et_16'), not a bare hour; this line
    // used to read a field that does not exist and printed "buy@undefined:00".
    const slotLabel = (slot) => String(slot || '?').replace(/^hour_/, '').replace(/_(\d+)$/, ' $1:00').toUpperCase();
    const edgeSummary = Object.entries(todEdge).map(([sym, e]) =>
      `${sym}${e.buyHour ? ` buy@${slotLabel(e.buyHour.slot)}(${e.buyHour.meanPct.toFixed(3)}%,t=${e.buyHour.t.toFixed(1)})` : ''}${e.sellHour ? ` sell@${slotLabel(e.sellHour.slot)}(${e.sellHour.meanPct.toFixed(3)}%)` : ''}`).join('; ');
    console.log(`loaded time-of-day edge for ${Object.keys(todEdge).length} symbols clearing both bars: ${edgeSummary || 'none'}`);
  } catch (e) {
    console.error('learning/context load failed; refreshing descriptive data but withholding any call whose evidence is unavailable:', e.message || e);
  }
} else {
  console.log('FCS_D1_DATABASE_ID not set — reliability evidence unavailable, directional calls will be withheld');
}

const started = Date.now();
const { payload, log } = await buildPayload({ TREFIS_OVERRIDES }, reliability, reliabilityByHorizon, moveStats, rangeReliability, todStats, fundingHistory, sentimentMap, leadLagSignals, leaderReturns, swingTimeStats, recentEvents, tvlSeries, ivHistory, reliabilityByRegime, srLevels, srBreakStats, marketReturn, yieldSpreadChange, qualityData, rotationStatus, callFlipData, longTermBottomStatus, techniquePriors, comboReliability, directionBaselines, detailedCalibration, dailyRangeStats, todEdge, scoreCalibration, xsCoefficients, decileEvidence, liveFundamentals);
console.log(`built payload in ${Date.now() - started}ms — crypto ${payload.crypto.universe} assets, stocks ${payload.stocks.universe} assets`);
console.log('health:', JSON.stringify(payload.health));
if (FCS_D1_DATABASE_ID) {
  try {
    payload.adaptiveResearch = await loadAdaptiveHealth(env);
  } catch (error) {
    payload.adaptiveResearch = { status: 'unavailable', actionable: false };
    console.error('adaptive research health unavailable:', error.message);
  }
  // Aggregate diagnostics only, and `actionable: false` like the adaptive lane.
  // Individual per-asset forecasts stay in the snapshot tables until this model
  // clears the same evidence gate every published call has to clear.
  try {
    payload.hierarchicalResearch = await loadHierarchicalHealth(env);
  } catch (error) {
    payload.hierarchicalResearch = { status: 'unavailable', actionable: false };
    console.error('hierarchical research health unavailable:', error.message);
  }
  // Per-asset forward-tested models. A slot is actionable only once its
  // incumbent was promoted on forecasts logged before their outcomes.
  try {
    payload.modelTournament = await loadTournamentHealth(env);
  } catch (error) {
    payload.modelTournament = { status: 'unavailable', actionable: false };
    console.error('model tournament unavailable:', error.message);
  }
  // The coins most likely to move >= 12% either way in two days; direction
  // unknown, and the panel says so.
  try {
    payload.bigMoveWatch = await loadBigMoveWatch(env);
  } catch (error) {
    payload.bigMoveWatch = { status: 'unavailable' };
    console.error('big-move watch unavailable:', error.message);
  }
  // Today's forecast top and bottom for each always-tracked coin, which the
  // Worker checks against the live price every 5 minutes (dueDayZoneAlerts).
  // Two public, keyless requests per coin; a failure leaves the field out and
  // the Worker simply has nothing to check.
  try {
    payload.dayZones = await buildDayZones();
    if (payload.dayZones.missing.length) console.warn(`day zones: no zone for ${payload.dayZones.missing.join(', ')}`);
  } catch (error) {
    console.error('day zones unavailable:', error.message);
  }
  // How far each of 14 coins is likely to trade in the next 4 and 24 hours, and
  // the curves the page uses to answer "what is the chance it reaches $X?"
  // (scripts/expected-move.mjs, lab E064). Size only, never a direction.
  try {
    payload.expectedMove = await buildExpectedMove(Date.now(), { previous: previousPayload && previousPayload.expectedMove });
    if (payload.expectedMove.missing.length) console.warn(`expected move: no reading for ${payload.expectedMove.missing.join(', ')}`);
  } catch (error) {
    console.error('expected move unavailable:', error.message);
  }
  // The bullish setups in progress on those coins, one stage and next step each
  // (scripts/setups.mjs, lab E063): the site's half of the daily phone message.
  // Stages move only at the 00:00 UTC close, so one read a day per coin.
  try {
    payload.setups = await buildSetups(Date.now(), { previous: previousPayload && previousPayload.setups });
    if (payload.setups.missing.length) console.warn(`setups: no reading for ${payload.setups.missing.join(', ')}`);
  } catch (error) {
    console.error('setups unavailable:', error.message);
  }
  // What the trading host's data watch last found (scripts/data-watch.mjs). Read
  // here so the health check can page when the watch itself goes quiet.
  try {
    payload.dataHealth = await loadDataHealth((sql) => d1(env, sql));
  } catch (error) {
    payload.dataHealth = { status: 'unavailable' };
    console.error('data health unavailable:', error.message);
  }
  // Moving averages for BTC and the total crypto market cap, where each is
  // heading, and what they have and have not predicted (scripts/market-trend.mjs).
  // Four public, keyless requests; a source that fails keeps last hour's block.
  try {
    payload.marketTrend = await buildMarketTrend({ previous: previousPayload && previousPayload.marketTrend });
  } catch (error) {
    console.error('market trend unavailable:', error.message);
  }
  // Large coins pulling away from the market on unusual volume, from the
  // hourly live scan; direction unknown, and the panel says so.
  try {
    payload.decouplingWatch = await loadDecouplingWatch(env);
  } catch (error) {
    payload.decouplingWatch = { status: 'unavailable' };
    console.error('decoupling watch unavailable:', error.message);
  }
  // Coin rotation on paper (scripts/coin-rotation.mjs), logged by the hourly
  // live scan: its live record per horizon, against the 2021-26 replay.
  try {
    payload.coinRotation = await loadCoinRotation(env);
  } catch (error) {
    payload.coinRotation = { status: 'unavailable' };
    console.error('coin rotation unavailable:', error.message);
  }
  // Binance low caps whose trading is likely to surge, the coins to avoid, and
  // the private spike ranking's live record (scripts/lowcap-watch.py, daily).
  // The spike list itself travels only once its gate is live.
  try {
    payload.lowcapWatch = await loadLowcapWatch(env);
  } catch (error) {
    payload.lowcapWatch = { status: 'unavailable' };
    console.error('low-cap watch unavailable:', error.message);
  }
  try {
    payload.sessionResearch = await loadSessionHealth(env);
  } catch (error) {
    payload.sessionResearch = { status: 'unavailable', actionable: false };
    console.error('session research unavailable:', error.message);
  }
  // Sell pressure: the live scanner's newest market-wide exhaustion reading,
  // recent prints and the coins you hold (scripts/exhaustion-io.mjs).
  try {
    payload.exhaustion = await loadExhaustion(env);
    console.log(`exhaustion: ${payload.exhaustion.status}${payload.exhaustion.gauge ? `, ${payload.exhaustion.gauge.state}, ${payload.exhaustion.prints.length} recent print(s)` : ''}`);
  } catch (error) {
    payload.exhaustion = { status: 'unavailable' };
    console.error('exhaustion view unavailable:', error.message);
  }
  // Profit growers: the daily small and mid-cap lists (scripts/profit-growth.mjs),
  // and the same profit facts on every equity row the screens already show.
  try {
    payload.profitGrowth = await loadProfitGrowth(env);
    const stockRows = ['breakout', 'breakdown', 'favorites', 'longTermPotential']
      .flatMap((k) => (Array.isArray(payload.stocks?.[k]) ? payload.stocks[k] : []));
    const facts = await loadCompanyProfitMetrics(env, stockRows.map((r) => r.symbol).filter(Boolean));
    let attached = 0;
    for (const row of stockRows) {
      const f = facts[row.symbol];
      if (!f) continue;
      row.profit = { asOf: f.as_of, ttmNi: f.ttm_ni, prevNi: f.prev_ni, niGrowth: f.ni_growth, revGrowth: f.rev_growth, oiGrowth: f.oi_growth,
        yoyUp: f.yoy_up, profitableQuarters: f.profitable_quarters, netMargin: f.net_margin, latestQuarterEnd: f.latest_quarter_end,
        grower: !!f.qualifies };
      attached++;
    }
    console.log(`profit growers: ${payload.profitGrowth.status}${payload.profitGrowth.asOf ? ` (${payload.profitGrowth.asOf})` : ''}; profit facts on ${attached} of ${stockRows.length} equity rows`);
  } catch (error) {
    payload.profitGrowth = { status: 'unavailable' };
    console.error('profit growers unavailable:', error.message);
  }
}

// Independent explanatory layer: measured facts, explicit uncertainty and levels.
// A data/source failure cannot manufacture a market cause or a live trade vote.
if (FCS_D1_DATABASE_ID) {
  try {
    const explanation = await buildMarketExplanations(env);
    log.liquidationObservations = explanation.liquidationObservations;
    delete explanation.liquidationObservations;
    payload.marketExplanations = explanation;
  } catch (error) {
    payload.marketExplanations = { status: 'unavailable', actionable: false, assets: {} };
    console.error('market explanations unavailable:', error.message);
  }
}

// Display-only, so attached here rather than threaded through
// buildPayload as a 29th positional argument: nothing in the engine
// scores against it, and the retrospective job that fills these tables
// runs on its own daily schedule (see signals-retrospective.yml). Absent
// is a normal state — loadRetrospective returns null rather than throwing
// — and a null section simply doesn't render.
if (FCS_D1_DATABASE_ID) {
  const retro = await loadRetrospective(env);
  if (retro) {
    payload.retrospective = retro;
    console.log(`retrospective: ${retro.recent.length} recent episode(s), ${retro.patterns.length} cause pattern(s)`);
  } else {
    console.log('retrospective: no rows yet (the daily job has not run, or found nothing to explain)');
  }
}

// Measured path shape of matured calls: when the favorable extreme actually
// arrived inside the declared horizon, and how much of it was still there at
// maturity. Display-only for the same reason the retrospective is — it is a
// backward-looking track record of independent, matured forecasts, and
// nothing in the engine scores against it. Empty until enough non-overlapping
// outcomes carry path columns, which is the correct cold-start state.
if (FCS_D1_DATABASE_ID) {
  try {
    const excursions = await loadExcursionEvidence(env);
    if (excursions.length) {
      payload.holdingEvidence = { minSamples: EXCURSION_MIN_SAMPLES, rows: excursions.slice(0, 24) };
      console.log(`holding evidence: ${excursions.length} asset/side/horizon record(s) over the sample floor`);
    } else {
      console.log('holding evidence: no asset/side/horizon has enough independent matured paths yet');
    }
  } catch (error) {
    console.error('holding-evidence load failed (ignored):', error.message || error);
  }
}

// Research state is visible but never threaded into buildPayload: display
// cannot accidentally become a score input. Missing tables/data are a normal
// cold-start state and both loaders fail closed.
if (FCS_D1_DATABASE_ID) {
  const [quantResearch, marketContext] = await Promise.all([
    loadQuantResearch(env),
    loadLatestMarketContext(env, payload.generated_at).catch((error) => {
      console.error('market-context display load failed (ignored):', error.message || error);
      return null;
    })
  ]);
  if (quantResearch) payload.quantResearch = quantResearch;
  if (marketContext) payload.marketContext = marketContext;
}

// Defense in depth: buildPayload already gates every board row, but the object
// written to KV is the public contract. Sanitize that exact object so a future
// auxiliary section cannot accidentally bypass the evidence requirements.
try {
  payload.rangeContext = await collectRangeContext({
    asOf: payload.generated_at, liveInputs: log.trackedRangeInputs, votes: log.votes,
    cg: payload.overview.global, previous: previousPayload?.rangeContext, store: kvRangeStore(env),
    artifactPath: process.env.RANGE_CONTEXT_ARTIFACT
  });
} catch (e) {
  console.error('range context unavailable:', e.message);
  payload.rangeContext = {version:1, asOf:payload.generated_at, assets:[], markets:[], weekday:null};
}
try {
  payload.closeStudy = await collectCloses({asOf:payload.generated_at, previous:previousPayload?.closeStudy});
  console.log("daily close coverage", payload.closeStudy.assets.filter(a=>a.complete).length, "/", payload.closeStudy.assets.length);
} catch (e) {
  console.error("daily closes unavailable:", e.message);
}
payload.ledgerCache = ledgerCacheStatus();
console.log('ledger cache:', JSON.stringify(payload.ledgerCache));
const sanitizedPayload = sanitizePayloadForPublication(payload);
// Freeze the exact post-sanitizer boards and the exact scored universe. The
// retrospective must never infer what was published from lossy composite
// votes after the fact. Taken BEFORE any carry-forward: a carried section was
// already snapshotted when it was built, and recording it again under this
// run's time would credit the engine with calls it did not make this hour.
log.publicationSnapshots = buildPublicationSnapshots(
  sanitizedPayload, log.prices || [], payload.generated_at
);
const publicPayload = carryForwardCollapsedClasses(sanitizedPayload, previousPayload);
for (const c of publicPayload.health?.carried_forward || []) {
  console.error(`CARRIED FORWARD: ${c.class} feed returned ${c.fresh_universe} asset(s) against ${c.carried_universe} last build; serving the ${c.class} boards built at ${c.from}`);
}

const res = await fetch(cacheUrl, {
  method: 'PUT',
  headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(publicPayload)
});
const resBody = await res.json().catch(() => null);
if (!res.ok || !resBody || resBody.success !== true) {
  console.error(`KV write failed: HTTP ${res.status}`, JSON.stringify(resBody));
  process.exit(1);
}
console.log(`wrote ${CACHE_KEY} to KV namespace ${FCS_KV_NAMESPACE_ID}`);

if (FCS_D1_DATABASE_ID) {
  try {
    await logRun(env, payload.generated_at, log);
    try { await persistLiquidations(env, log.liquidationObservations || []); }
    catch (error) { console.error('liquidation archive unavailable:', error.message); }
    const evaluatedCount = await evaluateMatured(env, payload.generated_at);
    console.log(`logged ${log.votes.length} votes + ${log.prices.length} prices + ${log.ranges.length} range predictions; scored ${evaluatedCount} matured outcomes`);
    // Cross-sectional shadow lane, in its own try: this lane is research, and
    // failing to record it must never cost the run its direction-model logging.
    try {
      const xs = await writeXsForecasts(env, log.xsForecasts || []);
      // SELECTED BUT SILENT is the failure mode this line exists to name.
      //
      // The fit runs on archiveMetrics, which reads the fundamentals panel; the
      // live build runs on buildCryptoMetrics, which historically read none of
      // it. So the fit could select a feature the live path cannot compute,
      // xsForecast would find no usable rank and return null for every asset,
      // and the lane went quiet with healthy-looking coefficients and no error.
      // It happened: when oi_px_divergence became the only selected feature on
      // 2026-09-12T14:21, live casts went from 150 in one build to zero, and
      // nothing said so for hours.
      //
      // Coefficients selected AND zero casts written is now always worth
      // shouting about, because the two should never coexist.
      const selectedIds = Object.entries(xsCoefficients).flatMap(([cls, byHorizon]) =>
        Object.entries(byHorizon).flatMap(([h, feats]) =>
          Object.keys(feats).filter((k) => feats[k].selected).map((k) => `${cls}/${h}d:${k}`)));
      // The guard keys on whether forecasts were PRODUCED, which is what
      // `offered` measures — zero produced while features are selected is the
      // silent failure. Zero INSERTED is normal and says nothing.
      if (!xs.offered && selectedIds.length) {
        console.error(`[xs] SELECTED BUT SILENT: ${selectedIds.length} feature(s) selected (${selectedIds.join(', ')}) `
          + `yet zero casts were logged. The live build almost certainly cannot compute one of them — `
          + `check that loadLatestFundamentals supplies its input.`);
      } else {
        console.log(`cross-sectional lane: ${xs.offered} cast(s) offered${xs.offered ? ' (duplicates for a target date already cast are skipped)' : ' — no fitted coefficients yet, or universe too small to rank'}`);
      }
    } catch (e) {
      console.error('cross-sectional forecast logging failed (shadow lane only, nothing published depends on it):', e.message || e);
    }
  } catch (e) {
    console.error('reliability logging/evaluation failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    // Reads this run's own just-logged composite call (above) plus
    // whatever's still in technique_votes' retention window — no new log,
    // just a new read of data already being recorded every run. See
    // detectAndLogCallFlips/evaluateCallFlips (reliability.mjs) for why
    // this is safe to call unconditionally every run.
    const flipsLogged = await detectAndLogCallFlips(env, payload.generated_at);
    const flipsEvaluated = await evaluateCallFlips(env, payload.generated_at);
    console.log(`call-flip tracking: ${flipsLogged} new flip(s) logged, ${flipsEvaluated} matured flip(s) evaluated`);
  } catch (e) {
    console.error('call-flip tracking failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  // Reversal/confident alerts and the score snapshot share one version-matched
  // post-evaluation baseline scan. None of these steps writes outcomes.
  // Failed reads are not cached, so each independent consumer can still retry.
  let postEvaluationBaselines;
  const loadPostEvaluationBaselines = async () => (postEvaluationBaselines ??= await loadDirectionBaselines(env));
  try {
    // Reads this run's own just-logged 'reversal' composite votes (above)
    // plus the last couple of hours already in technique_votes — no new
    // fetch, just a new read of data already flowing every run.
    const reversalAlerts = await checkAndNotifyReversals(env, payload.generated_at, 6,
      { loadBaselines: loadPostEvaluationBaselines });
    console.log(`reversal (peak/bottom) alerts: ${reversalAlerts} sent${env.NTFY_TOPIC ? '' : ' (NTFY_TOPIC not set, skipped)'}`);
  } catch (e) {
    console.error('reversal alert check failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    // Same already-flowing asset_price_log this run's own logRun call
    // (above) just wrote to -- no new fetch.
    const suddenMoveAlerts = await checkAndNotifySuddenMoves(env, payload.generated_at, undefined, undefined, undefined, undefined, { phoneFor: (s) => FOLLOWED.has(s) });
    console.log(`sudden-move (disruptive/major) alerts: ${suddenMoveAlerts} sent${env.NTFY_TOPIC ? '' : ' (NTFY_TOPIC not set, skipped)'}`);
  } catch (e) {
    console.error('sudden-move alert check failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    const consolidationAlerts = phoneOn('consolidation') ? await checkAndNotifyConsolidations(env, payload.generated_at) : 0;
    console.log(`consolidation alerts: ${consolidationAlerts} sent${env.NTFY_TOPIC ? '' : ' (NTFY_TOPIC not set, skipped)'}`);
  } catch (e) {
    console.error('consolidation alert check failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    let confidentMoveAlerts = 0;
    if (env.NTFY_TOPIC) {
      // Reload after evaluateMatured above. These come from ledger-cache.mjs, so
      // they can be up to a few hours behind this cycle's newest outcomes, which
      // is a handful of rows against the thousands behind each calibration cell.
      const alertCalibration = {
        pooled: await loadCalibration(env),
        detailed: await loadDetailedCalibration(env)
      };
      confidentMoveAlerts = await checkAndNotifyConfidentMoves(env, payload.generated_at, log.signals || [], alertCalibration, await loadPostEvaluationBaselines());
    }
    console.log(`confident-move alerts: ${confidentMoveAlerts} sent${env.NTFY_TOPIC ? '' : ' (NTFY_TOPIC not set, skipped)'}`);
  } catch (e) {
    console.error('confident-move alert check failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    // Reuses this run's own just-logged prices (no re-query) — see
    // evaluateTimeOfDay's docs for why this needs nothing to mature.
    const priceMap = Object.fromEntries(log.prices.map((p) => [p.symbol, { price: p.price, assetClass: p.asset_class }]));
    const todUpdates = await evaluateTimeOfDay(env, payload.generated_at, priceMap);
    console.log(`updated time-of-day stats for ${todUpdates} (symbol, slot) pairs`);
  } catch (e) {
    console.error('time-of-day evaluation failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    // Reuses Fear & Greed / VIX already fetched for this run's own
    // payload.overview — no new call. Per-asset sentiment (CoinGecko
    // votes, CryptoPanic) is a daily-cadence job (scripts/daily-refresh.mjs)
    // since it needs one fetch per symbol; this is just today's market-
    // wide reading, cheap enough to log every hour it changes.
    const today = payload.generated_at.slice(0, 10);
    await upsertMarketSentiment(env, today, {
      fearGreedAltme: payload.overview.fear_greed ? payload.overview.fear_greed.value : null,
      vixRangePos: payload.overview.vix ? payload.overview.vix.rangePos : null
    });
  } catch (e) {
    console.error('market-wide sentiment logging failed (KV already updated, dashboard unaffected):', e.message || e);
  }
  try {
    // Reuses this run's own already-loaded reliability/rangeReliability
    // (no re-query) — upserts, so "today" reflects this run's numbers
    // every hour until the date rolls over, then freezes as history.
    const today = payload.generated_at.slice(0, 10);
    // Post-evaluateMatured baselines: this run's outcomes are folded in, so the
    // snapshot's skill figures are measured against the freshest baseline
    // rather than the one loaded before the build started. Not a trivial read
    // any more -- see loadPostEvaluationBaselines above.
    const snapshotBaselines = await loadPostEvaluationBaselines();
    const snapshotted = await snapshotAssetScores(env, today, reliability, rangeReliability, snapshotBaselines);
    console.log(`snapshotted prediction scores for ${snapshotted} assets`);
  } catch (e) {
    console.error('score snapshotting failed (KV already updated, dashboard unaffected):', e.message || e);
  }
}

// Recomputes the curated day-trading watchlist and hands it to
// scripts/intraday-tick.mjs (a separate, much-higher-frequency job) via a
// small KV key — see scripts/intraday.mjs for why this pipeline is
// decoupled from the engine above. Two fresh, cheap bulk calls (not
// per-coin) rather than threading the values out of buildPayload's
// internals, keeping this genuinely independent of the core engine's
// return shape. KV-only (no D1 dependency), so this runs unconditionally,
// not gated behind FCS_D1_DATABASE_ID like the reliability-loop block
// above. Not fatal on failure — the tick job just skips ticking until the
// next successful write.
try {
  const cryptoRaw = await getCryptoMarkets();
  const funding = await getFundingMap();
  const qualifying = cryptoRaw
    .filter((c) => !CRYPTO_BLOCKLIST.has((c.symbol || '').toLowerCase()))
    .filter((c) => !hasCrossClassTickerCollision(c.symbol))
    .filter((c) => (c.market_cap || 0) >= CRYPTO_MIN_MCAP && (c.total_volume || 0) >= CRYPTO_MIN_VOLUME)
    .map((c) => ({ symbol: (c.symbol || '').toUpperCase(), id: c.id }));
  const watchlist = selectIntradayWatchlist(qualifying, funding, STOCK_WATCHLIST);
  const watchlistUrl = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces/${FCS_KV_NAMESPACE_ID}/values/${encodeURIComponent('signals:intraday-watchlist')}`;
  const wlRes = await fetch(watchlistUrl, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(watchlist)
  });
  const wlBody = await wlRes.json().catch(() => null);
  if (!wlRes.ok || !wlBody || wlBody.success !== true) {
    console.error(`intraday watchlist KV write failed: HTTP ${wlRes.status}`, JSON.stringify(wlBody));
  } else {
    console.log(`wrote intraday watchlist: ${watchlist.filter((w) => w.assetClass === 'crypto').length} crypto, ${watchlist.filter((w) => w.assetClass === 'stock').length} stock`);
  }
} catch (e) {
  console.error('intraday watchlist computation/write failed (dashboard unaffected, next tick just reuses the last written watchlist):', e.message || e);
}
