// Daily-cadence companion to the hourly build (scripts/build-signals.mjs):
// owns whatever genuinely only needs to run once a day, either because the
// upstream data itself only changes daily (sentiment) or because it's
// expensive enough (per-symbol fetches, or an O(n^2)-pairs computation)
// that doing it hourly would add real cost for no real benefit. Currently:
// per-asset sentiment (CoinGecko community votes, CryptoPanic news
// balance, both optional), CoinMarketCap's Fear & Greed cross-check
// (optional), the sector-taxonomy + composite recompute, the 2s10s
// Treasury yield spread recompute, the DeFiLlama TVL fetch, the Deribit
// DVOL (implied vol) fetch, the stock ATM IV fetch (Yahoo options chain),
// and the cross-asset lead/lag recompute.
// Invoked once/day by .github/workflows/signals-daily.yml, after
// backfill-history.mjs in the same job (lead/lag needs that step's
// archive data to already be there).
//
// Required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID
// Optional env: CMC_API_KEY, CRYPTOPANIC_API_TOKEN, NTFY_TOPIC — all three
//   simply produce/send nothing (not an error) when unset, same pattern
//   as TREFIS_OVERRIDES elsewhere in this pipeline.
import { getCryptoMarkets, getGlobal, CRYPTO_BLOCKLIST, CRYPTO_MIN_MCAP, CRYPTO_MIN_VOLUME, mapCategoriesToSectors, STOCK_WATCHLIST, getCrumb, hasCrossClassTickerCollision, treasuryYields } from '../worker.js';
import {
  coingeckoSentiment, cryptoPanicSentiment, cmcFearGreed,
  upsertAssetSentiment, upsertMarketSentiment,
  computeLeadLag, replaceLeadLagSignals,
  fetchDefiLlamaHacks, matchHacksToUniverse, upsertAssetEvents,
  replaceAssetSectors, computeSectorComposites, upsertDailyBars,
  computeYieldSpread, treasuryBars, sessionTimestamps,
  fetchDefiLlamaProtocols, matchProtocolsToUniverse, defiLlamaProtocolTvlHistory,
  fetchDeribitDvolHistory, upsertIvDaily, fetchStockAtmIv,
  computeSrLevelsAndBreaks, replaceSrLevels, replaceSrBreakStats, computeDailyRangeStats, computeTimeOfDayEdge,
  computeMarketComposite, upsertMarketCapTotal,
  computeOutperformanceRotations, replaceRotationStatus,
  computeLongTermBottomCandidates, replaceLongTermBottomCandidates
} from './archive.mjs';
import { heartbeat } from './outcome-audit.mjs';
import { d1, readAllDailyBars } from './d1-client.mjs';
import { evaluateYesterdaySwingTimes } from './reliability.mjs';
import { notifyOnNewHacks } from './notify.mjs';
import { refreshMarketContext } from './market-context.mjs';
import { checkModelInputs } from './model-inputs.mjs';

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, CMC_API_KEY, CRYPTOPANIC_API_TOKEN, NTFY_TOPIC } = process.env;
for (const [name, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID })) {
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
}
const env = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, NTFY_TOPIC };

// Per-run row/request budget, not a D1-write concern this time (a few
// thousand sentiment rows/day is trivial) but a politeness-to-upstream one
// — CoinGecko's per-coin detail call is heavier than the bulk /markets
// endpoint already used elsewhere, and CryptoPanic is rate-limited per IP.
const MAX_SYMBOLS = Number(process.env.DAILY_REFRESH_MAX_SYMBOLS || 100);

// Parts computed from our own tables that threw this run. One failing part must
// not stop the rest, but it must not pass unseen either: the data watch on the
// host reads this list and tells the phone (scripts/data-watch.mjs).
const failed = [];

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log(`daily-refresh starting for ${today}`);

  // Every stage below is guarded so one failure costs only its own output.
  // These two were not: on 2026-09-23 a D1 write that hung past the client's
  // 30s timeout threw an uncaught AbortError out of main() and took every
  // later stage -- lows, lead/lag, daily ranges, hack alerts -- down with it.
  let cryptoRaw = [];
  try {
    cryptoRaw = await getCryptoMarkets();
  } catch (e) {
    console.error('crypto markets fetch failed -- sentiment and hack matching run on an empty universe:', e.message);
  }
  const fullUniverse = cryptoRaw
    .filter((c) => !CRYPTO_BLOCKLIST.has((c.symbol || '').toLowerCase()))
    .filter((c) => !hasCrossClassTickerCollision(c.symbol))
    .filter((c) => (c.market_cap || 0) >= CRYPTO_MIN_MCAP && (c.total_volume || 0) >= CRYPTO_MIN_VOLUME)
    .map((c) => ({ symbol: (c.symbol || '').toUpperCase(), id: c.id, name: c.name || '' }));
  // Sentiment specifically stays capped at MAX_SYMBOLS (per-coin fetches
  // are the expensive part there); hack-matching below uses the full
  // universe since a hack can hit any tracked asset, not just the first N.
  const universe = fullUniverse.slice(0, MAX_SYMBOLS);
  console.log(`universe: ${fullUniverse.length} crypto assets (${universe.length} in the sentiment pass)`);

  let cgOk = 0, cgFailed = 0, cpOk = 0, cpFailed = 0;
  const rows = [];
  const sectorRows = [];
  for (const a of universe) {
    let coingeckoUpPct = null, cryptopanicScore = null, quality = null;
    try {
      const cg = await coingeckoSentiment(a.id);
      coingeckoUpPct = cg.up;
      quality = cg;
      if (coingeckoUpPct != null) cgOk++;
      for (const sector of mapCategoriesToSectors(cg.categories)) sectorRows.push({ symbol: a.symbol, sector });
    } catch (e) {
      cgFailed++;
      console.error(`coingeckoSentiment failed for ${a.symbol}:`, e.message);
    }
    try {
      cryptopanicScore = await cryptoPanicSentiment(a.symbol, CRYPTOPANIC_API_TOKEN);
      if (cryptopanicScore != null) cpOk++;
    } catch (e) {
      cpFailed++;
      console.error(`cryptoPanicSentiment failed for ${a.symbol}:`, e.message);
    }
    if (coingeckoUpPct != null || cryptopanicScore != null || quality) {
      rows.push({
        symbol: a.symbol, coingeckoUpPct, cryptopanicScore,
        githubCommits4w: quality ? quality.githubCommits4w : null,
        githubPrContributors: quality ? quality.githubPrContributors : null,
        communityReach: quality ? quality.communityReach : null,
        watchlistUsers: quality ? quality.watchlistUsers : null
      });
    }
    // 4500ms: even 3000ms (CRYPTO_HISTORY_DELAY_MS's own already-proven-
    // safe value for the *other* per-coin CoinGecko endpoint) still showed
    // real 429s on a live run against this specific one (35/73 succeeded,
    // not a crash — errors are caught and logged per-symbol, never fatal).
    // This endpoint is evidently rate-limited tighter than that one. Not
    // chasing a fully-429-free run further than this: whatever still fails
    // today is retried tomorrow (no "already have data" skip on this
    // path), so partial success now is expected to self-heal over a few
    // days rather than needing a perfectly-tuned delay up front.
    await new Promise((r) => setTimeout(r, 4500));
  }
  console.log(`CoinGecko votes: ${cgOk} ok, ${cgFailed} failed${CRYPTOPANIC_API_TOKEN ? '' : ' (CryptoPanic: CRYPTOPANIC_API_TOKEN not set, skipped)'}`);
  if (CRYPTOPANIC_API_TOKEN) console.log(`CryptoPanic: ${cpOk} ok, ${cpFailed} failed`);

  if (rows.length) {
    try {
      const written = await upsertAssetSentiment(env, today, rows);
      console.log(`wrote per-asset sentiment for ${rows.length} symbols (${written} rows attempted)`);
    } catch (e) {
      console.error('per-asset sentiment write failed:', e.message); failed.push('sentiment');
    }
  }

  if (CMC_API_KEY) {
    try {
      const cmcValue = await cmcFearGreed(CMC_API_KEY);
      if (cmcValue != null) {
        await upsertMarketSentiment(env, today, { fearGreedCmc: cmcValue });
        console.log(`CMC Fear & Greed: ${cmcValue}`);
      } else {
        console.log('CMC Fear & Greed: unexpected response shape, skipped (see error above)');
      }
    } catch (e) {
      console.error('cmcFearGreed failed:', e.message);
    }
  } else {
    console.log('CMC_API_KEY not set — CoinMarketCap Fear & Greed cross-check skipped');
  }

  try {
    const sectorsWritten = await replaceAssetSectors(env, sectorRows);
    const distinctSectors = new Set(sectorRows.map((r) => r.sector));
    console.log(`sector taxonomy: ${distinctSectors.size} sectors, ${sectorsWritten} (symbol, sector) memberships`);
    const composites = await computeSectorComposites(env, sectorRows);
    if (composites.length) {
      const written = await upsertDailyBars(env, composites);
      console.log(`sector composites: ${new Set(composites.map((c) => c.symbol)).size} sector series, ${written} rows attempted (full history on a sector's first run, a 1-2-row append after that)`);
    } else {
      console.log('sector composites: no sector cleared the minimum-constituent bar yet');
    }
  } catch (e) {
    console.error('sector taxonomy/composite computation failed:', e.message); failed.push('sectors');
  }

  // MCAP:BROAD (retrospective proxy, deep history via the existing sector-
  // composite machinery) and MCAP:TOTAL (the real dollar figure, short
  // history by construction) — see their own docs in archive.mjs for why
  // both exist rather than just one.
  try {
    const marketComposite = await computeMarketComposite(env);
    if (marketComposite.length) {
      const written = await upsertDailyBars(env, marketComposite);
      console.log(`broad market composite (MCAP:BROAD): ${written} rows attempted (full history on the first run, a 1-2-row append after that)`);
    } else {
      console.log('broad market composite: not enough constituent history yet');
    }
  } catch (e) {
    console.error('broad market composite computation failed:', e.message); failed.push('broad market index');
  }

  // Depends on MCAP:BROAD already being written (the step just above) —
  // needs it as the benchmark to compare every crypto asset against.
  try {
    const rotations = await computeOutperformanceRotations(env);
    const written = await replaceRotationStatus(env, rotations);
    console.log(`outperformer rotation: ${written} symbol(s) currently in a sustained multi-month outperformance streak${rotations.length ? ' -- ' + rotations.map((r) => `${r.symbol} (+${r.peakRel.toFixed(0)}pts)`).join(', ') : ''}`);
  } catch (e) {
    console.error('outperformer rotation computation failed:', e.message); failed.push('outperformers');
  }

  let latestGlobal = null;
  try {
    latestGlobal = await getGlobal();
    if (latestGlobal && latestGlobal.total_mcap != null) {
      const written = await upsertMarketCapTotal(env, today, latestGlobal.total_mcap);
      console.log(`real total market cap (MCAP:TOTAL): $${(latestGlobal.total_mcap / 1e9).toFixed(1)}B, ${written} row attempted`);
    } else {
      console.log('real total market cap: getGlobal() returned nothing usable this run');
    }
  } catch (e) {
    console.error('real total market cap fetch failed:', e.message);
  }

  // Archive cycle/rotation context, but do not turn it into another live
  // technique. discovery.mjs owns promotion and requires purged walk-forward,
  // after-cost, and genuinely post-discovery evidence first.
  try {
    const context = await refreshMarketContext(env, {
      btcDominance: latestGlobal && latestGlobal.btc_dominance,
      dominanceTimestamp: new Date().toISOString()
    });
    console.log(`market-cycle context: ${context.attempted} immutable row(s) attempted; ${JSON.stringify(context.status)}`);
  } catch (e) {
    console.error('market-cycle context refresh failed (no value fabricated; remaining legs continue):', e.message);
  }

  // Before the spread: the 2-year yield, and the spread taken from one source.
  try {
    const rows = treasuryBars(await treasuryYields());
    console.log(`Treasury yields: ${await upsertDailyBars(env, rows)} rows attempted, through ${rows.at(-1)?.date}`);
  } catch (e) {
    console.error('Treasury yields failed:', e.message);
  }

  try {
    const spread = await computeYieldSpread(env, 'UST10Y', 'UST2Y', 'SPREAD:2s10s');
    if (spread.length) {
      const written = await upsertDailyBars(env, spread);
      console.log(`2s10s yield spread: ${written} rows attempted (cheap full recompute each run, INSERT OR IGNORE so only new dates land)`);
    } else {
      console.log('2s10s yield spread: not enough overlapping UST2Y/UST10Y history yet');
    }
  } catch (e) {
    console.error('2s10s yield spread computation failed:', e.message);
  }

  try {
    const protocols = await fetchDefiLlamaProtocols();
    const matched = matchProtocolsToUniverse(protocols, fullUniverse);
    console.log(`TVL: ${protocols.length} DeFiLlama protocols fetched, ${matched.length} matched to a tracked symbol by gecko_id`);
    let tvlOk = 0, tvlFailed = 0;
    const tvlRows = [];
    for (const p of matched) {
      try {
        const history = await defiLlamaProtocolTvlHistory(p.slug);
        for (const point of history) tvlRows.push({ symbol: `TVL:${p.symbol}`, assetClass: 'tvl', date: point.date, close: point.close, high: null, low: null, volume: null, source: 'defillama' });
        tvlOk++;
      } catch (e) {
        tvlFailed++;
        console.error(`defiLlamaProtocolTvlHistory failed for ${p.symbol} (${p.slug}):`, e.message);
      }
      // 500ms: no rate-limit issues observed against this host so far this
      // session (unlike Yahoo's crumb endpoint or CoinGecko's per-coin
      // detail call), but matched is typically small (a fraction of the
      // universe — TVL is a DeFi-specific concept, not every asset has a
      // protocol) so a moderate pace here is cheap insurance, not a real
      // time cost.
      await new Promise((r) => setTimeout(r, 500));
    }
    if (tvlRows.length) {
      const written = await upsertDailyBars(env, tvlRows);
      console.log(`TVL history: ${tvlOk} protocols ok, ${tvlFailed} failed, ${written} rows attempted (full history on a symbol's first run, INSERT OR IGNORE means only new dates land after that)`);
    }
  } catch (e) {
    console.error('TVL fetch/match failed:', e.message);
  }

  // Shared read for lead/lag AND support/resistance below: both run back-
  // to-back here, both after sector-composite/MCAP/yield-spread/TVL are
  // already written (so SECTOR:<name>/MCAP:BROAD/SPREAD:2s10s/TVL:<symbol>
  // rows are all in asset_daily_bars by now — computeLeadLag treats them
  // as just more symbols, so those relationships are discovered in its
  // same O(n^2) pass, no separate lead-lag engine needed for any of them),
  // and both were independently pulling the ENTIRE table — confirmed live,
  // ~660-700K rows_read each. One read instead of two, same data either
  // function would have fetched on its own (see their own docs,
  // computeLeadLag/computeSrLevelsAndBreaks in archive.mjs, for why this
  // is safe: each already accepts a preloadedRows override with identical
  // behavior to fetching it itself).
  let sharedDailyBarsRows = null;
  try {
    // `source` is what lets lead/lag date each row by the close it ends at
    // (alignRowsByTrueClose); without it every midnight sample stays a day late.
    sharedDailyBarsRows = await readAllDailyBars(env, 'symbol, asset_class, date, close, high, low, source');
    console.log(`shared archive read for lead/lag + support/resistance: ${sharedDailyBarsRows.length} rows`);
  } catch (e) {
    console.error('shared archive read failed — lead/lag and support/resistance will each fall back to their own read:', e.message); failed.push('archive read');
  }

  // Reuses the shared read; before that read existed it ran its own, and a
  // single whole-table SELECT is what D1's size ceiling refused (see
  // computeLongTermBottomCandidates).
  try {
    const candidates = await computeLongTermBottomCandidates(env, sharedDailyBarsRows);
    const written = await replaceLongTermBottomCandidates(env, candidates);
    console.log(`long-term potential: ${written} symbol(s) currently near a fresh multi-month/year low${candidates.length ? ' -- ' + candidates.map((c) => `${c.symbol} (${c.daysSinceLow}d since low)`).join(', ') : ''}`);
  } catch (e) {
    console.error('long-term potential computation failed:', e.message); failed.push('long-term lows');
  }


  // Median daily range per asset — the denominator for the day-trading
  // "has it moved enough today?" read. Reuses the same shared bars read as
  // lead/lag and support/resistance above, so it costs no extra D1 rows.
  try {
    const started = Date.now();
    const written = await computeDailyRangeStats(env, sharedDailyBarsRows, new Date().toISOString());
    console.log(`daily range stats: ${written} symbols with a median/p80 daily range (${Date.now() - started}ms)`);
  } catch (e) {
    console.error('daily range stats computation failed:', e.message); failed.push('daily ranges');
  }

  // Best/worst hour of day per asset, recomputed (not accumulated) so the
  // chronological split-half check stays possible. See computeTimeOfDayEdge.
  try {
    const started = Date.now();
    const written = await computeTimeOfDayEdge(env, new Date().toISOString());
    console.log(`time-of-day edge: ${written} (symbol, hour) cells recomputed (${Date.now() - started}ms)`);
  } catch (e) {
    console.error('time-of-day edge computation failed:', e.message); failed.push('best hours');
  }

  try {
    const updated = await evaluateYesterdaySwingTimes(env, new Date().toISOString());
    console.log(`swing-time-of-day: tallied yesterday for ${updated} symbols`);
  } catch (e) {
    console.error('swing-time-of-day forward tally failed:', e.message); failed.push('swing times');
  }

  try {
    const hacks = await fetchDefiLlamaHacks();
    const matched = matchHacksToUniverse(hacks, fullUniverse);
    const written = await upsertAssetEvents(env, matched);
    const linked = matched.filter((h) => h.symbol).length;
    console.log(`hack/exploit events: ${hacks.length} fetched, ${linked} matched to a tracked symbol, ${written} rows attempted (INSERT OR IGNORE, so re-runs are cheap)`);
    const alerted = await notifyOnNewHacks(env, matched, new Date().toISOString());
    console.log(`hack alerts: ${alerted} sent${env.NTFY_TOPIC ? '' : ' (NTFY_TOPIC not set, skipped)'}`);
  } catch (e) {
    console.error('DeFiLlama hacks fetch failed:', e.message);
  }

  // BTC/ETH only — the only two currencies Deribit publishes DVOL for.
  // One call each; a symbol's first write bootstraps its full available
  // history (~2.75 years), every run after that adds only the latest day.
  for (const currency of ['BTC', 'ETH']) {
    try {
      const history = await fetchDeribitDvolHistory(currency);
      const written = await upsertIvDaily(env, currency, history);
      console.log(`Deribit DVOL (${currency}): ${history.length} daily points fetched, ${written} rows attempted`);
    } catch (e) {
      console.error(`Deribit DVOL fetch failed for ${currency}:`, e.message);
    }
  }

  // Front-month ATM-ish IV for the stock half of the impliedvol technique
  // (Phase 3c built the crypto half via Deribit DVOL above; this extends
  // the same technique/table to equities rather than creating a parallel
  // one). One crumb handshake shared across the whole loop — same 6h
  // in-memory cache getValuation's own calls already rely on, just reused
  // here via the freshly exported getCrumb. Paced like the TVL loop above:
  // no observed rate-limiting against this host in production (unlike this
  // same host's crumb endpoint against a residential/testing IP earlier
  // this session), but 61 stocks is cheap enough that a moderate pace
  // costs nothing real.
  try {
    const auth = await getCrumb();
    let ivOk = 0, ivFailed = 0;
    for (const symbol of STOCK_WATCHLIST) {
      try {
        const iv = await fetchStockAtmIv(symbol, auth);
        if (iv != null) {
          await upsertIvDaily(env, symbol, [{ date: today, dvol: iv }], 'yahoo');
          ivOk++;
        }
      } catch (e) {
        ivFailed++;
        console.error(`fetchStockAtmIv failed for ${symbol}:`, e.message);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    console.log(`stock ATM IV: ${ivOk} ok, ${ivFailed} failed (of ${STOCK_WATCHLIST.length})`);
  } catch (e) {
    console.error('stock ATM IV pass failed (crumb handshake):', e.message);
  }

  // THE TWO FULL-ARCHIVE PASSES RUN LAST. From about 2026-09-08 the shared
  // read reached 2.8M rows and computeLeadLag stopped finishing inside the
  // job's 120-minute limit: the log shows the read at 08:26 and nothing more
  // until the runner was cancelled at 09:55, every day. Because it ran first,
  // every stage below it -- daily ranges (frozen at 2026-09-08), time-of-day
  // edges, swing times, hack alerts, DVOL, stock IV -- silently stopped too.
  // computeLeadLag now runs on dense day-indexed arrays (~30s on the full
  // archive, measured 2026-09-23); it stays last so that if it ever grows
  // slow again, it is the only thing that waits.
  // Independent of everything else in this file besides the shared read
  // above -- writes its own two tables, so a failure here can't take down
  // sentiment/sectors/lead-lag or vice versa.
  try {
    const started = Date.now();
    const { levelsBySymbol, breaks } = await computeSrLevelsAndBreaks(env, sharedDailyBarsRows);
    const levelsWritten = await replaceSrLevels(env, levelsBySymbol);
    const statsWritten = await replaceSrBreakStats(env, breaks);
    console.log(`support/resistance: ${Object.keys(levelsBySymbol).length} symbols with a key level, ${levelsWritten} levels, ${breaks.length} historical break events -> ${statsWritten} calibration buckets (${Date.now() - started}ms)`);
  } catch (e) {
    console.error('support/resistance computation failed:', e.message); failed.push('support and resistance');
  }

  try {
    const started = Date.now();
    const signals = await computeLeadLag(env, sharedDailyBarsRows);
    const written = await replaceLeadLagSignals(env, signals, new Date().toISOString());
    console.log(`lead/lag: ${written} significant relationships registered (recomputed in ${Date.now() - started}ms)`);
  } catch (e) {
    console.error('lead/lag recompute failed:', e.message); failed.push('leaders and followers');
  }

  // Last, when every feed above has had its turn.
  let inputs = null;
  try {
    inputs = await checkModelInputs(env, { symbols: STOCK_WATCHLIST, sessions: sessionTimestamps });
    failed.push(...inputs.problems);
    console.log(`model inputs: ${inputs.problems.length ? inputs.problems.join('; ') : 'all current'} ${JSON.stringify(inputs.stocks)}`);
  } catch (e) {
    console.error('model input check failed:', e.message); failed.push('the check of the model inputs');
  }

  await heartbeat('daily-refresh', failed.length ? 'failed' : 'ok', { failed, started_at: process.env.JOB_STARTED_AT || undefined, newest: inputs?.newest, stocks: inputs?.stocks }, { env });
  console.log(`daily-refresh complete${failed.length ? `, WITHOUT: ${failed.join(', ')}` : ''}`);
}

main().catch((e) => { console.error('daily-refresh failed:', e); process.exit(1); });
