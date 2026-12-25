// Integration test for the assembled Worker + engine. No real network.
//
// Architecture: the Worker reads the KV cache at request time (fits Workers
// Free plan's 50-subrequest/10ms-CPU caps). Its cron may dispatch the
// external build only when that cache is stale; the engine itself
// (buildPayload, ~130 outbound fetches + indicator math) runs in
// scripts/build-signals.mjs via GitHub Actions and is imported here directly
// to verify it still produces a sane payload.
//
// Run: node test-worker.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { computeSwingTimeTallies, barsRowsToReturnsBySymbol, matchProtocolsToUniverse, findPivots, walkSrLevels, isYahooCryptoDataTrustworthy, fundingSnapshotToRows } from './scripts/archive.mjs';
import { selectIntradayWatchlist, CRYPTO_WATCHLIST_SIZE, firstTickAtOrAfter } from './scripts/intraday.mjs';
import { parseBinanceKlines } from './scripts/archive.mjs';
import { EXCURSION_MIN_SAMPLES, buildPublicationSnapshots, insertForecastOutcomes, loadReliability, publishableOosZ, QUANT_OOS_MIN_SAMPLE, OUTCOME_LABEL_VERSION, OUTCOME_MODEL_VERSION, pathExcursionStats, selectMaturityPrice, selectNonOverlappingForecasts, summarizeExcursionEvidence } from './scripts/reliability.mjs';
import { forEachConcurrent } from './scripts/d1-client.mjs';
import { utilityTagsFor, CRYPTO_UTILITY, STOCK_UTILITY, UTILITY_LABELS, STOCK_LABELS } from './utility-tags.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const reliabilitySource = readFileSync(join(__dirname, 'scripts', 'reliability.mjs'), 'utf8');
const workerSource = readFileSync(join(__dirname, 'worker.js'), 'utf8');
const independentOutcomeMigration = readFileSync(join(__dirname, 'migrations', '0009_independent_retry_safe_outcomes.sql'), 'utf8');
const outcomeProvenanceMigration = readFileSync(join(__dirname, 'migrations', '0013_outcome_provenance_and_versions.sql'), 'utf8');
const currentSchemaBaseline = readFileSync(join(__dirname, 'scripts', 'current-schema-baseline.sql'), 'utf8');

let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name} ${detail}`); }
};

console.log('\n== fresh-D1 snapshot migration baseline ==');
const migrationNames = readdirSync(join(__dirname, 'migrations'))
  .filter((name) => name.endsWith('.sql')).sort();
const baselineNames = [...currentSchemaBaseline.matchAll(/\('([^']+\.sql)'\)/g)]
  .map((match) => match[1]).sort();
// EVERY TABLE A MIGRATION CREATES MUST ALSO BE DECLARED IN schema.sql.
//
// The two files serve different masters and nothing connected them: migrations
// run against the LIVE database and schema.sql builds a FRESH one. A table added
// by migration and never mirrored here applies cleanly forever and only bites a
// rebuild — which is why the entire cross-sectional lane (xs_forecast_log,
// xs_feature_coefficients, xs_coefficient_history, xs_decile_evidence, all from
// migration 0020) sat missing from the snapshot for weeks without a single
// failure. That lane holds the only feature this project has ever selected on
// evidence, so a fresh database would have come up without it.
//
// Deliberately one-directional: schema.sql may legitimately declare a table no
// migration creates (an original table predating the migration series), but a
// migration creating one the snapshot lacks is always a gap.
{
  // Comments stripped first: both files explain themselves at length, and the
  // phrase "CREATE TABLE" appears in that prose. Scanning raw text reports
  // English words as missing tables.
  const stripSqlComments = (sql) => sql.replace(/--[^\n]*/g, '');
  const schemaSql = stripSqlComments(readFileSync(join(__dirname, 'scripts', 'schema.sql'), 'utf8'));
  const declared = new Set([...schemaSql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()));
  const created = new Set();
  for (const file of migrationNames) {
    const sql = stripSqlComments(readFileSync(join(__dirname, 'migrations', file), 'utf8'));
    for (const m of sql.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/gi)) created.add(m[1].toLowerCase());
  }
  const undeclared = [...created].filter((t) => !declared.has(t)).sort();
  check('every table created by a migration is also in the fresh-snapshot schema', undeclared.length === 0, `missing from schema.sql: ${undeclared.join(', ')}`);
}

// This guard blocked three consecutive deploys on 2026-09-12 between 15:24 and
// 15:38 UTC, correctly: migration 0037 had been added without being listed in
// the baseline. It cost fourteen minutes mostly because the message said only
// "baseline=36, migrations=37" — a count difference, with no indication of
// WHICH file or what to do about it. Adding a migration is routine and this is
// its standing trip hazard, so the failure now names the drift and the fix.
{
  const inMigrationsOnly = migrationNames.filter((n) => !baselineNames.includes(n));
  const inBaselineOnly = baselineNames.filter((n) => !migrationNames.includes(n));
  const detail = [
    inMigrationsOnly.length ? `MISSING from scripts/current-schema-baseline.sql: ${inMigrationsOnly.join(', ')} — add each as ('<filename>') to its VALUES list` : '',
    inBaselineOnly.length ? `listed in the baseline but no such migration file: ${inBaselineOnly.join(', ')}` : '',
    (!inMigrationsOnly.length && !inBaselineOnly.length) ? `same ${migrationNames.length} names, different order — the baseline must be sorted` : ''
  ].filter(Boolean).join('; ');
  check('the fresh-snapshot baseline exactly covers every current Wrangler migration',
    JSON.stringify(baselineNames) === JSON.stringify(migrationNames), detail);
}

console.log('\n== forEachConcurrent: bounded D1 bulk-write queue ==');
const processedBatches = [];
let concurrentBatches = 0;
let peakConcurrentBatches = 0;
await forEachConcurrent([1, 2, 3, 4, 5], 2, async (batch) => {
  concurrentBatches++;
  peakConcurrentBatches = Math.max(peakConcurrentBatches, concurrentBatches);
  await new Promise((resolve) => setTimeout(resolve, 2));
  processedBatches.push(batch);
  concurrentBatches--;
});
check('processes every independent batch exactly once', processedBatches.length === 5 && new Set(processedBatches).size === 5, JSON.stringify(processedBatches));
check('never exceeds the configured bulk-write concurrency', peakConcurrentBatches <= 2, `peak=${peakConcurrentBatches}`);
await forEachConcurrent([], 4, async () => { throw new Error('empty queue must not invoke a worker'); });
check('empty bulk-write queue resolves without invoking a worker', true);

console.log('\n== independent outcome ledger: migration replay + transactional claim shape ==');
const normalizedMigration = independentOutcomeMigration.replace(/\s+/g, ' ').trim();
const normalizedReliabilitySource = reliabilitySource.replace(/\s+/g, ' ').trim();
const aggregateDeletePositions = [
  'DELETE FROM technique_reliability',
  'DELETE FROM technique_regime_reliability',
  'DELETE FROM technique_combo_reliability',
  'DELETE FROM range_reliability',
  'DELETE FROM asset_move_stats',
  'DELETE FROM score_calibration',
  'DELETE FROM score_calibration_detail',
  'DELETE FROM direction_baseline',
  'DELETE FROM intraday_reliability'
].map((sql) => normalizedMigration.indexOf(sql));
const ledgerReplayPosition = normalizedMigration.indexOf('UPDATE forecast_outcomes SET aggregated = 0');
const rawReplayPosition = normalizedMigration.indexOf('UPDATE technique_votes SET evaluated_24 = 0, evaluated_168 = 0');
check('migration 0009 retains the ledger but resets every committed row for aggregate reconstruction',
  ledgerReplayPosition > Math.max(...aggregateDeletePositions) && ledgerReplayPosition < rawReplayPosition && aggregateDeletePositions.every((p) => p >= 0));
check('the reconstruction consumer selects exactly the migration-reset pending state',
  normalizedReliabilitySource.includes('FROM forecast_outcomes WHERE aggregated = 0 ORDER BY id'));
check('aggregate transaction first claims 0 -> -1 and only the claimant can feed increment SELECTs',
  normalizedReliabilitySource.includes('UPDATE forecast_outcomes SET aggregated = -1 WHERE id = ? AND aggregated = 0')
    && normalizedReliabilitySource.includes('FROM forecast_outcomes WHERE id = ? AND aggregated = -1'));
check('the same transaction commits only a successfully claimed row and is sent through D1 batch',
  normalizedReliabilitySource.includes('UPDATE forecast_outcomes SET aggregated = 1 WHERE id = ? AND aggregated = -1')
    && normalizedReliabilitySource.includes('await d1Batch(env, statements)'));
check('outcome provenance migration records target, observation, prices, path extrema/timing, model, and label versions',
  ['target_at', 'observed_at', 'entry_price', 'exit_price', 'path_high_pct', 'path_low_pct', 'minutes_to_high', 'minutes_to_low', 'model_version', 'label_version'].every((column) => outcomeProvenanceMigration.includes(column)));

console.log('\n== versioned outcome ledger: exact evidence and auditable inserts ==');
const priorFetchForLedger = globalThis.fetch;
const ledgerBodies = [];
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(options.body);
  ledgerBodies.push(body);
  const sql = body.sql || '';
  const results = sql.includes('GROUP BY asset_class, symbol, series_key, dir')
    ? [{ asset_class: 'crypto', symbol: 'BTC', technique_id: 'composite', dir: 1, horizon_hours: 24, accuracy: 0.8, total: 30, effective_samples: 30 }]
    : sql.includes('FROM forecast_outcomes')
      ? [{ asset_class: 'crypto', symbol: 'BTC', technique_id: 'composite', horizon_hours: 24, correct: 24, total: 30, votes_up: 30, votes_down: 0 }]
      : [];
  return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const versionedReliability = await loadReliability({ CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd', CLOUDFLARE_API_TOKEN: 't' });
check('reliability loader exposes an exact class/asset/side/horizon cell', versionedReliability.byHorizon[24]['crypto|BTC|composite|1'].total === 30);
check('every reliability ledger read is pinned to the active model and label versions', ledgerBodies.every((body) => body.params.includes(OUTCOME_MODEL_VERSION) && body.params.includes(OUTCOME_LABEL_VERSION)), JSON.stringify(ledgerBodies.map((body) => body.params)));

ledgerBodies.length = 0;
const auditOutcome = {
  run_at: '2026-09-01T00:00:00.000Z', asset_class: 'crypto', symbol: 'BTC',
  horizon_minutes: 1440, series_kind: 'technique', series_key: 'composite',
  dir: 1, actual_dir: 1, correct: 1, score: 91, regime: 'trending', return_pct: 2.5,
  target_at: '2026-09-02T00:00:00.000Z', observed_at: '2026-09-02T00:13:00.000Z',
  entry_price: 100, exit_price: 102.5, model_version: OUTCOME_MODEL_VERSION,
  label_version: OUTCOME_LABEL_VERSION, evaluated_at: '2026-09-02T00:14:00.000Z'
};
await insertForecastOutcomes({ CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd', CLOUDFLARE_API_TOKEN: 't' }, [auditOutcome]);
// Inserts go through d1Batch now (one request carries many statements — D1's
// REST latency is per request, not per statement), so the audited shape lives
// one level down in `batch` rather than at the body root.
const ledgerStatement = ledgerBodies[0].batch[0];
check('ledger insert carries all 25 audit/version/provenance/aggregation values', ledgerStatement.params.length === 25, JSON.stringify(ledgerStatement));
check('ledger insert defaults provenance to live for every existing caller', ledgerStatement.params[23] === 'live', JSON.stringify(ledgerStatement.params));
// 0 = pending, so the incremental three-phase aggregator still claims every
// live row exactly as before. Only a caller that has already folded its rows
// into the rollups in bulk (the replay) may pass 1.
check('ledger insert leaves a live row PENDING for the incremental aggregator', ledgerStatement.params[24] === 0, JSON.stringify(ledgerStatement.params));
check('ledger insert ignores only its declared unique conflict, not arbitrary constraint failures', !ledgerStatement.sql.includes('INSERT OR IGNORE') && ledgerStatement.sql.includes('ON CONFLICT(run_at, asset_class, symbol, horizon_minutes, series_kind, series_key) DO NOTHING'));
let invalidOutcomeRejected = false;
try {
  await insertForecastOutcomes({ CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd', CLOUDFLARE_API_TOKEN: 't' }, [{ ...auditOutcome, observed_at: '2026-09-01T23:59:00.000Z' }]);
} catch { invalidOutcomeRejected = true; }
check('an observation before its declared target is rejected before persistence', invalidOutcomeRejected);
globalThis.fetch = priorFetchForLedger;

const pathStart = Date.parse('2026-09-01T00:00:00.000Z');
const realizedPath = pathExcursionStats([
  { run_at: new Date(pathStart + 30 * 60000).toISOString(), price: 110 },
  { run_at: new Date(pathStart + 120 * 60000).toISOString(), price: 90 },
  { run_at: new Date(pathStart + 180 * 60000).toISOString(), price: 95 },
  { run_at: new Date(pathStart + 240 * 60000).toISOString(), price: 999 }
], 100, new Date(pathStart).toISOString(), new Date(pathStart + 180 * 60000).toISOString());
check('path labels preserve the realized high/low and time-to-extreme inside the horizon', Math.abs(realizedPath.path_high_pct - 10) < 1e-9 && Math.abs(realizedPath.path_low_pct + 10) < 1e-9 && realizedPath.minutes_to_high === 30 && realizedPath.minutes_to_low === 120, JSON.stringify(realizedPath));
check('path labels ignore observations after the scored horizon', realizedPath.path_high_pct < 100);

console.log('\n== selectNonOverlappingForecasts: one independent trial per horizon and series ==');
const independentBaseMs = Date.parse('2026-01-01T00:00:00.000Z');
const outcomeAtHour = (hour, overrides = {}) => ({
  run_at: new Date(independentBaseMs + hour * 3600 * 1000).toISOString(),
  asset_class: 'crypto', symbol: 'BTC', horizon_minutes: 24 * 60,
  series_kind: 'technique', series_key: 'rsi',
  ...overrides
});
const hourlyCandidates = Array.from({ length: 49 }, (_, hour) => outcomeAtHour(hour)).reverse();
const independent24h = selectNonOverlappingForecasts(hourlyCandidates, 24 * 60);
check('49 hourly repeats become only three non-overlapping 24h trials',
  independent24h.accepted.length === 3 && independent24h.skipped.length === 46,
  JSON.stringify(independent24h.accepted.map((r) => r.run_at)));
check('the exact horizon boundary is admissible and selection is chronological even for reversed input',
  independent24h.accepted.map((r) => r.run_at).join('|') === [0, 24, 48].map((h) => outcomeAtHour(h).run_at).join('|'));
const simultaneousIndependentSeries = selectNonOverlappingForecasts([
  outcomeAtHour(0),
  outcomeAtHour(0, { series_key: 'macd' }),
  outcomeAtHour(0, { symbol: 'ETH' }),
  outcomeAtHour(0, { asset_class: 'stock' })
], 24 * 60);
check('symbol, asset class, and series key form separate independence streams', simultaneousIndependentSeries.accepted.length === 4);
const priorAcceptance = { 'crypto|BTC|1440|technique|rsi': outcomeAtHour(0).run_at };
const afterRestart = selectNonOverlappingForecasts([
  outcomeAtHour(1), outcomeAtHour(23), outcomeAtHour(24), outcomeAtHour(25)
], 24 * 60, priorAcceptance);
check('persisted ledger state survives a restart: only the next full-window boundary is accepted',
  afterRestart.accepted.length === 1 && afterRestart.accepted[0].run_at === outcomeAtHour(24).run_at);
check('selection never mutates the caller\'s persisted-state object',
  Object.keys(priorAcceptance).length === 1 && priorAcceptance['crypto|BTC|1440|technique|rsi'] === outcomeAtHour(0).run_at);

// ---- deterministic fake upstreams -----------------------------------------
const spark = Array.from({ length: 168 }, (_, i) => 100 + i * 0.05 + Math.sin(i / 6));
const dailyTs = Array.from({ length: 260 }, (_, i) => 1600000000 + i * 86400);
const dailyClose = Array.from({ length: 260 }, (_, i) => 100 + i * 0.2 + 3 * Math.sin(i / 9));
// getCryptoDailyHistory fixture: 210 daily bars, distinct curve from the
// stock one above. 'solana' deliberately has no stub below (falls through
// to the 404 catch-all) to exercise the sparkline-fallback path.
const cryptoDailyClose = Array.from({ length: 210 }, (_, i) => 50 + i * 0.15 + 2 * Math.sin(i / 11));
const cryptoDailyVol = cryptoDailyClose.map(() => 5e7);
const CRYPTO_DAILY_HISTORY_COINS = new Set(['bitcoin', 'ethereum', 'chainlink']);

function mkCoin(id, sym, name, price, mcap) {
  // Real feeds report current_price consistent with the sparkline tail; mirror
  // that so range math reflects production rather than a synthetic mismatch.
  price = spark[spark.length - 1];
  return {
    id, symbol: sym, name, current_price: price, market_cap: mcap,
    total_volume: mcap * 0.1, market_cap_rank: 1,
    price_change_percentage_1h_in_currency: 0.2,
    price_change_percentage_24h_in_currency: 2.0,
    price_change_percentage_24h: 2.0,
    price_change_percentage_7d_in_currency: 6.0,
    price_change_percentage_30d_in_currency: -12,
    sparkline_in_7d: { price: spark }
  };
}
const coins = [
  mkCoin('bitcoin', 'btc', 'Bitcoin', 63000, 1.2e12),
  mkCoin('ethereum', 'eth', 'Ethereum', 1800, 2.2e11),
  mkCoin('solana', 'sol', 'Solana', 75, 3.5e10),
  mkCoin('chainlink', 'link', 'Chainlink', 14, 9e9),
  mkCoin('tether', 'usdt', 'Tether', 1, 1e11), // must be filtered out
  // Below CRYPTO_MIN_MCAP/CRYPTO_MIN_VOLUME on purpose — a favorite must
  // still qualify (see FAVORITE_SYMBOLS' bypass in buildPayload), a
  // non-favorite at the same size must not.
  mkCoin('stellar', 'xlm', 'Stellar', 0.11, 10_000_000),
  mkCoin('some-microcap', 'micro', 'MicroCap', 0.01, 5_000_000)
];

function stubbedFetch(url) {
  const u = String(url);
  const ok = (body, isText) => Promise.resolve({
    ok: true, status: 200,
    json: async () => body,
    text: async () => (isText ? body : JSON.stringify(body)),
    headers: { get: () => null, getSetCookie: () => ['A=1; Path=/'] }
  });
  if (u.includes('/coins/markets')) return ok(coins);
  // /api/prices live-tick fixture. 'solana' deliberately omitted, mirroring
  // the daily-history fixture above, to exercise "id has no live quote ->
  // silently omitted, not an error" the same way a thin/renamed coin would.
  if (u.includes('/simple/price')) {
    return ok({
      // a live quote sits near the price the same feed gave the build
      bitcoin: { usd: coins.find(c => c.id === 'bitcoin').current_price * 1.002, usd_24h_change: 1.25, last_updated_at: Math.floor(Date.now() / 1000) },
      ethereum: { usd: coins.find(c => c.id === 'ethereum').current_price * 0.998, usd_24h_change: -0.6, last_updated_at: Math.floor(Date.now() / 1000) },
      chainlink: { usd: coins.find(c => c.id === 'chainlink').current_price * 1.001, usd_24h_change: 2.4, last_updated_at: Math.floor(Date.now() / 1000) }
    });
  }
  if (u.includes('/market_chart')) {
    const id = u.split('/coins/')[1].split('/market_chart')[0];
    if (!CRYPTO_DAILY_HISTORY_COINS.has(decodeURIComponent(id))) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
    }
    return ok({
      prices: cryptoDailyClose.map((c, i) => [Math.floor(Date.now()/86400000)*86400000 - (209-i)*86400000, c]),
      total_volumes: cryptoDailyVol.map((v, i) => [Math.floor(Date.now()/86400000)*86400000 - (209-i)*86400000, v])
    });
  }
  // Binance global ticks for /api/prices: BTC/ETH resolve here. Chainlink is
  // left off on purpose so one displayed symbol still exercises CoinGecko.
  if (u.includes('/exchangeInfo')) {
    return ok({ symbols: [
      { symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT' },
      { symbol: 'ETHUSDT', status: 'TRADING', baseAsset: 'ETH', quoteAsset: 'USDT' },
      { symbol: 'LINKBUSD', status: 'TRADING', baseAsset: 'LINK', quoteAsset: 'BUSD' } // non-USDT quote, must NOT count
    ] });
  }
  if (u.includes('/ticker/24hr')) {
    return ok([
      { symbol: 'BTCUSDT', lastPrice: '64000.50', openPrice: '62000.00', closeTime: Date.now() },
      { symbol: 'ETHUSDT', lastPrice: '1900.10', openPrice: '1920.00', closeTime: Date.now() }
    ]);
  }
  if (u.includes('/global')) return ok({ data: { total_market_cap: { usd: 2.3e12 }, market_cap_change_percentage_24h_usd: 1.5, market_cap_percentage: { btc: 52.1 } } });
  if (u.includes('alternative.me/fng')) return ok({ data: [{ value: '38', value_classification: 'Fear' }] });
  if (u.includes('search/trending')) return ok({ coins: [{ item: { symbol: 'SOL' } }] });
  // CoinGecko's aggregated derivatives listing (replaced Bybit's tickers
  // call after that endpoint started 403-ing from GitHub Actions — see
  // getFundingMap's docs). BTC deliberately listed on two markets with
  // different open_interest to exercise "keeps the highest-OI market" --
  // and different price/index pairs on those two, to also exercise "the
  // basis carried through is specifically the highest-OI market's own,
  // not some other market's leaking in."
  if (u.includes('/derivatives')) return ok([
    { contract_type: 'perpetual', index_id: 'BTC', symbol: 'BTCUSDT', funding_rate: 0.00005, open_interest: 5e9, market: 'Binance (Futures)', price: '64200', index: 64000 },
    { contract_type: 'perpetual', index_id: 'BTC', symbol: 'BTCUSDT', funding_rate: 0.00009, open_interest: 1e8, market: 'OKX (Futures)', price: '70000', index: 60000 },
    { contract_type: 'perpetual', index_id: 'SOL', symbol: 'SOLUSDT', funding_rate: -0.0001, open_interest: 8e8, market: 'Binance (Futures)', price: '150', index: 150 },
    { contract_type: 'perpetual', index_id: 'LINK', symbol: 'LINKUSDT', funding_rate: 0.0002, open_interest: 2e8, market: 'Binance (Futures)' },
    { contract_type: 'futures', index_id: 'BTC', symbol: 'BTCUSD_1226', funding_rate: 0.0003, open_interest: 9e9, market: 'CME (Futures)' }
  ]);
  if (u.includes('fc.yahoo.com')) return ok('', true);
  if (u.includes('getcrumb')) return ok('testcrumb', true);
  if (u.includes('quoteSummary')) {
    const sym = u.split('quoteSummary/')[1].split('?')[0];
    return ok({ quoteSummary: { result: [{ financialData: { targetMeanPrice: { raw: 200 }, targetHighPrice: { raw: 260 }, targetLowPrice: { raw: 150 }, numberOfAnalystOpinions: { raw: 30 }, recommendationMean: { raw: 2.1 }, recommendationKey: 'buy' }, defaultKeyStatistics: { forwardPE: { raw: 22 } } }] } });
  }
  if (u.includes('daily-treasury-rates.csv')) {
    const d = (back) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10).split('-');
    const line = (back, two) => { const [y, m, day] = d(back); return `${m}/${day}/${y},4.3,${two},5.02`; };
    return ok(`Date,"1 Mo","2 Yr","10 Yr"\n${line(1, 4.85)}\n${line(2, 4.86)}`, true);
  }
  if (u.includes('finance/chart/')) {
    return ok({ chart: { result: [{
      timestamp: dailyTs,
      meta: { regularMarketPrice: dailyClose[dailyClose.length - 1], previousClose: dailyClose[dailyClose.length - 2] },
      indicators: { quote: [{ close: dailyClose, volume: dailyClose.map(() => 1e6), high: dailyClose.map(c => c + 1), low: dailyClose.map(c => c - 1) }] } }] } });
  }
  return Promise.resolve({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
}

// ---- mock KV ---------------------------------------------------------------
class MockKV {
  // TTLs are recorded, not just accepted: the cadence dispatcher encodes its
  // whole schedule in the expiry it writes, so a test that ignored the TTL
  // could not tell a 15-minute slot from a permanent lock.
  constructor() { this.store = new Map(); this.ttls = new Map(); }
  async get(k) { return this.store.has(k) ? this.store.get(k) : null; }
  async put(k, v, opts) { this.store.set(k, v); if (opts && opts.expirationTtl != null) this.ttls.set(k, opts.expirationTtl); }
  async delete(k) { this.store.delete(k); this.ttls.delete(k); }
}

// ---- mock D1 (Workers binding surface: prepare(sql).bind(...args).all()) --
// Table choice is inferred from the SQL text (same substring-matching
// style as stubbedFetch's URL matching above) since this mock only ever
// needs to serve the one route (/api/asset/:symbol) that reads D1 directly.
class MockD1 {
  constructor(seed) { this.seed = seed || { technique_reliability: [], range_reliability: [], asset_score_snapshots: [], notification_log: [] }; }
  prepare(sql) {
    const table = sql.includes('technique_reliability') ? 'technique_reliability'
      : sql.includes('range_reliability') ? 'range_reliability'
      : sql.includes('asset_score_snapshots') ? 'asset_score_snapshots'
      : sql.includes('notification_log') ? 'notification_log'
      : null;
    const rows = (table && this.seed[table]) || [];
    return {
      bind: (symbol) => ({ all: async () => ({ results: rows.filter((r) => r.symbol === symbol) }) }),
      // /api/feed's query has no bind params (a plain top-N SELECT) —
      // .all() callable directly on prepare()'s own return, distinct from
      // the .bind(symbol).all() chain every other D1-bound route here uses.
      all: async () => ({ results: rows })
    };
  }
}

// ---- load the worker module (also exports buildPayload + CACHE_KEY) -------
global.fetch = stubbedFetch;
const ctx = { waitUntil: (p) => { if (p && p.then) p.catch(() => {}); } };

const src = readFileSync(join(__dirname, 'worker.js'), 'utf8');
const deployedSrc = readFileSync(join(__dirname, 'src', 'worker.js'), 'utf8');
const mod = await import(`${pathToFileURL(join(__dirname, 'worker.js')).href}?test=${Date.now()}`);

console.log('\n== cross-class ticker collision quarantine ==');
check('known DASH/DoorDash collision is detected', mod.hasCrossClassTickerCollision('dash') === true);
check('ordinary crypto ticker is not falsely quarantined', mod.hasCrossClassTickerCollision('BTC') === false);
console.log('\n== a collapsed class keeps its last good boards ==');
// 2026-09-25 22:35 UTC: Yahoo timed out for all 290 equities and the build
// published an empty stock board over a good one while crypto was fine.
{
  const T0 = Date.parse('2026-09-25T22:49:00Z');
  const prev = {
    generated_at: '2026-09-25T21:45:00.000Z',
    crypto: { universe: 234, breakout: [{ symbol: 'BTC' }], breakdown: [] },
    stocks: { universe: 290, breakout: [{ symbol: 'NVDA' }], breakdown: [{ symbol: 'INTC' }] }
  };
  const next = {
    generated_at: '2026-09-25T22:49:00.000Z',
    health: { stocks_ok: 0, stocks_total: 290 },
    crypto: { universe: 217, breakout: [{ symbol: 'ETH' }], breakdown: [] },
    stocks: { universe: 0, breakout: [], breakdown: [] }
  };
  const out = mod.carryForwardCollapsedClasses(next, prev, T0);
  check('an empty stock build keeps the previous stock boards', out.stocks.universe === 290 && out.stocks.breakout[0].symbol === 'NVDA');
  check('the carried section is stamped with when it was really built', out.stocks.carriedForward && out.stocks.carriedForward.from === prev.generated_at);
  check('health names the carried class', (out.health.carried_forward || []).map((c) => c.class).join() === 'stock');
  check('health still reports the real feed result for this build', out.health.stocks_ok === 0);
  check('a healthy class is never replaced', out.crypto.universe === 217 && out.crypto.breakout[0].symbol === 'ETH');
  check('the input payload is not mutated', next.stocks.universe === 0 && !next.health.carried_forward);

  // Re-carrying keeps the ORIGINAL time, so the age limit is real.
  const again = mod.carryForwardCollapsedClasses({ ...next, generated_at: '2026-09-25T23:49:00.000Z' }, out, T0 + 3_600_000);
  check('a second carry keeps the original build time', again.stocks.carriedForward.from === prev.generated_at);
  const tooOld = mod.carryForwardCollapsedClasses(next, out, Date.parse(prev.generated_at) + (mod.CLASS_CARRY_FORWARD_MAX_HOURS + 0.5) * 3_600_000);
  check('past the age limit the empty board is published honestly', tooOld.stocks.universe === 0 && !tooOld.health.carried_forward);

  // A partial feed is data, not a collapse.
  const partial = mod.carryForwardCollapsedClasses({ ...next, stocks: { universe: 200, breakout: [], breakdown: [] } }, prev, T0);
  check('a partial feed above the collapse fraction publishes as built', partial.stocks.universe === 200 && !partial.health.carried_forward);
  check('no previous payload means nothing to carry', mod.carryForwardCollapsedClasses(next, null, T0).stocks.universe === 0);
}

const worker = mod.default;
check('worker exports fetch + stale-cache recovery cron', typeof worker.fetch === 'function' && typeof worker.scheduled === 'function');
check('buildPayload + CACHE_KEY exported for scripts/build-signals.mjs', typeof mod.buildPayload === 'function' && typeof mod.CACHE_KEY === 'string');
check('source-of-truth and deployed Worker copies are byte-identical', src === deployedSrc);

console.log('\n== stale-cache refresh dispatcher ==');
const originalFetch = global.fetch;
const dispatchCalls = [];
global.fetch = async (url, init) => {
  dispatchCalls.push({ url: String(url), init });
  return { ok: true, status: 204 };
};
// scheduled() drives several independent dispatch lanes now. Counting every
// outbound call would make "the refresh dispatcher fired once" depend on how
// many OTHER lanes happened to be due, so each lane is counted by its own
// workflow file instead.
const callsFor = (workflow) => dispatchCalls.filter((c) => c.url.includes(`/actions/workflows/${workflow}/dispatches`));

const freshDispatchEnv = {
  FCS_CACHE: new MockKV(),
  GITHUB_ACTIONS_TOKEN: 'test-dispatch-token'
};
await freshDispatchEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({ generated_at: new Date().toISOString() }));
let scheduledWork;
worker.scheduled({}, freshDispatchEnv, { waitUntil: (promise) => { scheduledWork = promise; } });
const freshDispatchResult = await scheduledWork;
check('fresh cache does not dispatch the refresh workflow', freshDispatchResult === false && callsFor('signals-refresh.yml').length === 0, JSON.stringify(dispatchCalls));

const staleDispatchEnv = {
  FCS_CACHE: new MockKV(),
  GITHUB_ACTIONS_TOKEN: 'test-dispatch-token'
};
await staleDispatchEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({
  generated_at: new Date(Date.now() - (mod.CACHE_SECONDS + 1) * 1000).toISOString()
}));
let staleScheduledWork;
worker.scheduled({}, staleDispatchEnv, { waitUntil: (promise) => { staleScheduledWork = promise; } });
const staleDispatchResult = await staleScheduledWork;
const dispatchRequest = callsFor('signals-refresh.yml')[0];
const dispatchBody = dispatchRequest && JSON.parse(dispatchRequest.init.body);
check('stale cache dispatches the existing refresh workflow once', staleDispatchResult === true && callsFor('signals-refresh.yml').length === 1 && dispatchRequest.url.endsWith('/actions/workflows/signals-refresh.yml/dispatches'));
check('recovery dispatch preserves the freshness gate with force=false', dispatchBody && dispatchBody.ref === 'main' && dispatchBody.inputs.force === 'false');
check('recovery dispatch authenticates with the Worker secret', dispatchRequest && dispatchRequest.init.headers.Authorization === 'Bearer test-dispatch-token');
check('recovery dispatch supplies the caller identity required by GitHub', dispatchRequest && dispatchRequest.init.headers['User-Agent'] === 'frontier-capital-signals');
const duplicateDispatchResult = await mod.dispatchRefreshIfStale(staleDispatchEnv);
check('dispatcher lock prevents a duplicate dispatch while active', duplicateDispatchResult === false && callsFor('signals-refresh.yml').length === 1);
const dispatchedStatusResponse = await worker.fetch(new Request('https://x.com/signals/api/refresh-status'), staleDispatchEnv, ctx);
const dispatchedStatus = await dispatchedStatusResponse.json();
check('refresh-status reports a successful guarded dispatch without exposing a token', dispatchedStatus.result === 'dispatched' && !JSON.stringify(dispatchedStatus).includes('test-dispatch-token'), JSON.stringify(dispatchedStatus));

const missingTokenEnv = { FCS_CACHE: new MockKV() };
await missingTokenEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({
  generated_at: new Date(Date.now() - (mod.CACHE_SECONDS + 1) * 1000).toISOString()
}));
let missingTokenError;
try {
  await mod.dispatchRefreshIfStale(missingTokenEnv);
} catch (error) {
  missingTokenError = error;
}
check('missing dispatch token fails with a clear configuration error', missingTokenError && missingTokenError.message.includes('GITHUB_ACTIONS_TOKEN Worker secret is required'));

const failedDispatchEnv = {
  FCS_CACHE: new MockKV(),
  GITHUB_ACTIONS_TOKEN: 'test-dispatch-token'
};
await failedDispatchEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({
  generated_at: new Date(Date.now() - (mod.CACHE_SECONDS + 1) * 1000).toISOString()
}));
global.fetch = async () => ({ ok: false, status: 503 });
let failedDispatchError;
try {
  await mod.dispatchRefreshIfStale(failedDispatchEnv);
} catch (error) {
  failedDispatchError = error;
}
check('failed GitHub dispatch surfaces its HTTP status', failedDispatchError && failedDispatchError.message.includes('HTTP 503'));
// Clearing the lock outright meant a persistently failing dispatch retried on
// every single request — which is what a 403 from an unscoped token actually
// did in production. A short cooldown stops the hammering while still letting
// a genuine recovery retry long before the 30-minute success lock would.
check('failed GitHub dispatch holds a cooldown rather than retrying on every request', await failedDispatchEnv.FCS_CACHE.get('signals:refresh-dispatch-lock') !== null);
let secondDispatchAttempted = false;
global.fetch = async () => { secondDispatchAttempted = true; return { ok: false, status: 503 }; };
check('a dispatch inside the cooldown window does not call GitHub again', await mod.dispatchRefreshIfStale(failedDispatchEnv) === false && secondDispatchAttempted === false);
global.fetch = async () => ({ ok: false, status: 503 });
const failedStatusResponse = await worker.fetch(new Request('https://x.com/signals/api/refresh-status'), failedDispatchEnv, ctx);
const failedStatus = await failedStatusResponse.json();
check('refresh-status reports failed dispatches with the safe HTTP error', failedStatus.result === 'failed' && failedStatus.error.includes('HTTP 503'), JSON.stringify(failedStatus));

const requestFallbackCalls = [];
global.fetch = async (url, init) => {
  requestFallbackCalls.push({ url: String(url), init });
  return { ok: true, status: 204 };
};
const staleRequestEnv = {
  FCS_CACHE: new MockKV(),
  GITHUB_ACTIONS_TOKEN: 'test-dispatch-token'
};
await staleRequestEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({
  generated_at: new Date(Date.now() - (mod.CACHE_SECONDS + 1) * 1000).toISOString()
}));
let staleRequestWork;
const staleResponse = await worker.fetch(
  new Request('https://x.com/signals/api/signals'),
  staleRequestEnv,
  { waitUntil: (promise) => { staleRequestWork = promise; } }
);
await staleRequestWork;
check('a stale signals API request returns immediately while queueing guarded recovery', staleResponse.headers.get('x-fcs-cache') === 'stale' && requestFallbackCalls.length === 1);

console.log('\n== cadence dispatch: the Worker cron drives the sub-daily workflows ==');
// GitHub delivers this repo's DAILY crons at 100% and its sub-daily crons at
// 7-26%. These two lanes exist because of that gap, so what is asserted here
// is the discipline that makes an unreliable trigger safe to replace: one
// dispatch per interval, the slot claimed before the call, and a failure that
// backs off without holding the lane shut.
// One daily exception, measured 2026-10-02: GitHub delivers daily crons, but
// hours late, and the big-move watch's value decays by the hour. It is the
// only day-aligned lane; every other lane stays sub-daily.
// A second day lane since 2026-12-07: the site's daily briefs, whose GitHub
// cron had slid 8-12 hours late and tripped the health probe every afternoon.
// And since 2026-12-23 a backstop for Signals Daily, which GitHub started as
// late as 22:01 on 12-15. It fires from noon, only if the job has not reported.
const DAY_LANES = ['signals-big-move-watch.yml', 'daily-intelligence.yml', 'signals-daily.yml'];
check('the Worker cron dispatches sub-daily workflows, plus the big-move watch and the daily briefs once a day; the daily research jobs keep their own schedules',
  mod.CADENCE_DISPATCHES.every((spec) => spec.intervalSeconds <= 3600
    || (spec.alignToDay === true && DAY_LANES.includes(spec.workflow)))
  && mod.CADENCE_DISPATCHES.filter((s2) => s2.alignToDay).length === DAY_LANES.length
  && mod.CADENCE_DISPATCHES.some((s2) => s2.workflow === 'signals-microstructure.yml')
  && mod.CADENCE_DISPATCHES.some((s2) => s2.workflow === 'signals-live-scan.yml')
  && !mod.CADENCE_DISPATCHES.some((s2) => !DAY_LANES.includes(s2.workflow) && /discovery|retrospective|daily|replay|backfill/.test(s2.workflow)),
  JSON.stringify(mod.CADENCE_DISPATCHES));
check('live-scan is dispatched no faster than the hourly bars its configurations are defined on',
  mod.CADENCE_DISPATCHES.find((s2) => s2.workflow === 'signals-live-scan.yml').intervalSeconds === 3600);

const cadenceSpec = mod.CADENCE_DISPATCHES[0];
const cadenceCalls = [];
global.fetch = async (url, init) => { cadenceCalls.push({ url: String(url), init }); return { ok: true, status: 204 }; };
const cadenceEnv = { FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 'test-dispatch-token' };
const firstCadence = await mod.dispatchWorkflowOnCadence(cadenceEnv, cadenceSpec);
check('an empty cadence slot dispatches its workflow', firstCadence === true && cadenceCalls.length === 1
  && cadenceCalls[0].url.endsWith(`/actions/workflows/${cadenceSpec.workflow}/dispatches`));
check('the cadence dispatch authenticates with the Worker secret and identifies itself',
  cadenceCalls[0].init.headers.Authorization === 'Bearer test-dispatch-token'
  && cadenceCalls[0].init.headers['User-Agent'] === 'frontier-capital-signals');
check('the cadence dispatch targets main and sends no inputs the workflow did not declare',
  JSON.stringify(JSON.parse(cadenceCalls[0].init.body)) === JSON.stringify({ ref: 'main' }));
check('a second tick inside the interval does not dispatch again',
  await mod.dispatchWorkflowOnCadence(cadenceEnv, cadenceSpec) === false && cadenceCalls.length === 1);
check('the KV slot carries the interval as its own TTL, so the key expiring IS the next slot opening',
  cadenceEnv.FCS_CACHE.ttls.get(cadenceSpec.key) === cadenceSpec.intervalSeconds,
  String(cadenceEnv.FCS_CACHE.ttls.get(cadenceSpec.key)));

// The live scan is aligned to the clock: one dispatch per UTC hour, on the
// first tick at or after its minute, so it reads a bar that just closed.
{
  const liveSpec = mod.CADENCE_DISPATCHES.find((s2) => s2.workflow === 'signals-live-scan.yml');
  const alignedCalls = [];
  global.fetch = async (url, init) => { alignedCalls.push(String(url)); return { ok: true, status: 204 }; };
  const alignedEnv = { FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 'test-dispatch-token' };
  const at = (iso) => Date.parse(iso);
  check('the live scan is clock-aligned', liveSpec.alignToHour === true && liveSpec.afterMinute >= 1);
  check('the tick on the hour itself waits for the bar to be closed and published',
    await mod.dispatchWorkflowOnCadence(alignedEnv, liveSpec, at('2026-09-26T14:00:30Z')) === false && alignedCalls.length === 0);
  check('the first tick after the close dispatches',
    await mod.dispatchWorkflowOnCadence(alignedEnv, liveSpec, at('2026-09-26T14:05:10Z')) === true && alignedCalls.length === 1);
  check('later ticks in the same hour do not dispatch again',
    await mod.dispatchWorkflowOnCadence(alignedEnv, liveSpec, at('2026-09-26T14:55:00Z')) === false && alignedCalls.length === 1);
  check('the next hour dispatches on its own first tick, however recent the last run was',
    await mod.dispatchWorkflowOnCadence(alignedEnv, liveSpec, at('2026-09-26T15:05:00Z')) === true && alignedCalls.length === 2);
}

// The big-move watch is aligned to the UTC day: once, on the first tick at or
// after 00:20, when the close it ranks is final.
{
  const watchSpec = mod.CADENCE_DISPATCHES.find((s2) => s2.workflow === 'signals-big-move-watch.yml');
  const dayCalls = [];
  global.fetch = async (url) => { dayCalls.push(String(url)); return { ok: true, status: 204 }; };
  const dayEnv = { FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 'test-dispatch-token' };
  const at = (iso) => Date.parse(iso);
  check('the big-move watch is day-aligned shortly after the 00:00 UTC close',
    watchSpec && watchSpec.alignToDay === true && watchSpec.afterHour === 0 && watchSpec.afterMinute >= 5 && watchSpec.afterMinute <= 59);
  check('a tick before 00:20 waits',
    await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-03T00:15:00Z')) === false && dayCalls.length === 0);
  check('the first tick at or after 00:20 dispatches the watch',
    await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-03T00:20:04Z')) === true && dayCalls.length === 1
    && dayCalls[0].endsWith('/actions/workflows/signals-big-move-watch.yml/dispatches'));
  check('later ticks the same day do not dispatch again',
    await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-03T00:25:00Z')) === false
    && await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-03T23:55:00Z')) === false && dayCalls.length === 1);
  check('the next day dispatches on its own first tick after 00:20',
    await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-04T00:10:00Z')) === false
    && await mod.dispatchWorkflowOnCadence(dayEnv, watchSpec, at('2026-10-04T00:21:00Z')) === true && dayCalls.length === 2);
  check('the day slot is keyed by date and outlives the day',
    dayEnv.FCS_CACHE.ttls.get(`${watchSpec.key}:2026-10-03`) === 2 * 86400);
}

// The daily briefs: once per UTC day from 07:00, and a late start (a deploy at
// 19:40, as on 2026-12-07) still runs that day rather than waiting a day.
{
  const briefSpec = mod.CADENCE_DISPATCHES.find((s2) => s2.workflow === 'daily-intelligence.yml');
  const briefCalls = [];
  global.fetch = async (url) => { briefCalls.push(String(url)); return { ok: true, status: 204 }; };
  const briefEnv = { FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 'test-dispatch-token' };
  const at = (iso) => Date.parse(iso);
  check('the daily briefs lane opens at 07:00 UTC, the time their GitHub cron asks for',
    briefSpec && briefSpec.alignToDay === true && briefSpec.afterHour === 7 && briefSpec.afterMinute === 0);
  check('a tick before 07:00 waits; the first at or after 07:00 dispatches daily-intelligence.yml once',
    await mod.dispatchWorkflowOnCadence(briefEnv, briefSpec, at('2026-12-08T06:55:00Z')) === false
    && await mod.dispatchWorkflowOnCadence(briefEnv, briefSpec, at('2026-12-08T07:00:30Z')) === true
    && await mod.dispatchWorkflowOnCadence(briefEnv, briefSpec, at('2026-12-08T07:05:00Z')) === false
    && briefCalls.length === 1 && briefCalls[0].endsWith('/actions/workflows/daily-intelligence.yml/dispatches'));
  check('a day not yet dispatched catches up on its first later tick',
    await mod.dispatchWorkflowOnCadence({ FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 't' }, briefSpec, at('2026-12-07T19:40:00Z')) === true
    && briefCalls.length === 2);
}

// The daily job's backstop: silent when the job has reported today, or when
// nobody can tell; once a day otherwise.
{
  const spec = mod.CADENCE_DISPATCHES.find((s2) => s2.workflow === 'signals-daily.yml');
  const calls = [];
  global.fetch = async (url) => { calls.push(String(url)); return { ok: true, status: 204 }; };
  const envWith = (first) => ({ FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 't', FCS_DB: { prepare: () => ({ bind: (name) => ({ first: async () => first(name) }) }) } });
  const noon = Date.parse('2026-12-23T12:00:10Z');
  const ran = envWith((name) => (name === 'daily-refresh' ? { started_at: '2026-12-23T09:26:57Z' } : null));
  check('the daily backstop stays silent once the job has reported today', await mod.dispatchWorkflowOnCadence(ran, spec, noon) === false && calls.length === 0);
  const partly = envWith(() => ({ started_at: '2026-12-23T09:26:57Z', status: 'failed' }));
  check('a run that reported a failed part is tried once more at noon',
    await mod.dispatchWorkflowOnCadence(partly, spec, noon) === true && await mod.dispatchWorkflowOnCadence(partly, spec, noon + 300_000) === false && calls.length === 1);
  calls.length = 0;
  const late = envWith(() => ({ started_at: '2026-12-22T09:53:11Z' }));
  check('the daily backstop waits for noon', await mod.dispatchWorkflowOnCadence(late, spec, noon - 600_000) === false && calls.length === 0);
  check('a day with no report by noon starts the daily job once',
    await mod.dispatchWorkflowOnCadence(late, spec, noon) === true && await mod.dispatchWorkflowOnCadence(late, spec, noon + 300_000) === false
    && calls.length === 1 && calls[0].endsWith('/actions/workflows/signals-daily.yml/dispatches'));
  let unreadable; const busy = envWith(() => { throw new Error('D1 DB is overloaded'); });
  try { await mod.dispatchWorkflowOnCadence(busy, spec, noon); } catch (e) { unreadable = e; }
  check('an unreadable report starts nothing and takes no slot, so the next tick asks again', !!unreadable && calls.length === 1 && busy.FCS_CACHE.store.size === 0);
}

const cadenceFailEnv = { FCS_CACHE: new MockKV(), GITHUB_ACTIONS_TOKEN: 'test-dispatch-token' };
global.fetch = async () => ({ ok: false, status: 503, text: async () => JSON.stringify({ message: 'upstream unavailable' }) });
let cadenceError;
try { await mod.dispatchWorkflowOnCadence(cadenceFailEnv, cadenceSpec); } catch (e) { cadenceError = e; }
check('a failed cadence dispatch surfaces GitHub\'s own explanation, not just the status',
  cadenceError && cadenceError.message.includes('HTTP 503') && cadenceError.message.includes('upstream unavailable'), cadenceError && cadenceError.message);
check('a failed cadence dispatch backs off for the short cooldown, not the full interval',
  cadenceFailEnv.FCS_CACHE.ttls.get(cadenceSpec.key) === 5 * 60,
  String(cadenceFailEnv.FCS_CACHE.ttls.get(cadenceSpec.key)));

const cadenceNoTokenEnv = { FCS_CACHE: new MockKV() };
let cadenceTokenError;
let cadenceTokenCalled = false;
global.fetch = async () => { cadenceTokenCalled = true; return { ok: true, status: 204 }; };
try { await mod.dispatchWorkflowOnCadence(cadenceNoTokenEnv, cadenceSpec); } catch (e) { cadenceTokenError = e; }
check('a missing token fails with a named configuration error and never calls GitHub',
  cadenceTokenError && cadenceTokenError.message.includes('GITHUB_ACTIONS_TOKEN') && cadenceTokenError.message.includes(cadenceSpec.workflow) && cadenceTokenCalled === false);
check('a missing token still takes the cooldown, so it cannot retry on every cron tick',
  cadenceNoTokenEnv.FCS_CACHE.ttls.get(cadenceSpec.key) === 5 * 60);

global.fetch = originalFetch;

console.log('\n== routing ==');
const emptyEnv = { FCS_CACHE: new MockKV() };
const redir = await worker.fetch(new Request('https://x.com/signals'), emptyEnv, ctx);
check('/signals -> 301', redir.status === 301, `got ${redir.status}`);
check('301 targets /signals/', (redir.headers.get('location') || '').endsWith('/signals/'));

// Plain HTTP on the production host is sent to HTTPS (the zone has no
// Always-Use-HTTPS rule); local http://localhost development is left alone.
const plain = await worker.fetch(new Request('http://frontiercapitalsignals.com/signals/?view=crypto'), emptyEnv, ctx);
check('http:// on the production host -> 301 to the same https:// URL', plain.status === 301 &&
  plain.headers.get('location') === 'https://frontiercapitalsignals.com/signals/?view=crypto', `${plain.status} ${plain.headers.get('location')}`);
const localDev = await worker.fetch(new Request('http://localhost:8787/signals/'), emptyEnv, ctx);
check('http://localhost is not redirected', localDev.status === 200, `got ${localDev.status}`);

const page = await worker.fetch(new Request('https://x.com/signals/'), emptyEnv, ctx);
const pageText = await page.text();
check('dashboard served', page.headers.get('content-type').includes('text/html') && pageText.includes('Frontier Capital'));
check('large moves study linked from signals page', pageText.includes('href="/signals/research/large-moves/"'));
const studyRedirect = await worker.fetch(new Request('https://x.com/signals/research/large-moves'), emptyEnv, ctx);
check('large moves study canonical slash redirect', studyRedirect.status === 301 &&
  studyRedirect.headers.get('location') === 'https://x.com/signals/research/large-moves/');
const study = await worker.fetch(new Request('https://x.com/signals/research/large-moves/'), emptyEnv, ctx);
const studyText = await study.text();
check('large moves published page matches its checked-in source', studyText === readFileSync(join(__dirname, 'large-moves-dashboard.html'), 'utf8'));
check('large moves study served as HTML', study.status === 200 && study.headers.get('content-type').includes('text/html'));
check('large moves study includes four charts and source figures',
  ['feature-chart', 'model-chart', 'direction-chart', 'era-chart', '330,100', '29.9%', '26.9%', '52%'].every((value) => studyText.includes(value)));
check('large moves study CSP and frame protection present',
  !!study.headers.get('content-security-policy') && study.headers.get('x-frame-options') === 'DENY');
for (const script of [...studyText.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]) {
  if (!script[1].includes('application/ld+json')) new Function(script[2]);
}

// Every embedded <script> block must actually parse — added 2026-08-22
// after a real, live incident: an apostrophe inside a single-quoted
// string (r.flipStability's title text) broke the WHOLE dashboard, silent
// at every other layer. PAGE_HTML is a JS template literal (worker.js),
// so a backslash-escaped `\'` in the SOURCE gets consumed by the OUTER
// template literal's own escape processing before the string ever reaches
// the browser -- what worker.js's source shows as `\'` renders as a bare,
// unescaped `'` in the actual page, which node --check confirmed silently
// (no build-time error, no runtime error report -- the whole inline
// script just fails to parse in the browser, so NOTHING on the page
// renders). `new Function(...)` throws SyntaxError immediately on a bad
// script without ever executing it, the same fast, side-effect-free check
// used to find and confirm the fix for the real incident.
// A <script> carrying a data type (application/ld+json) holds JSON, not
// JavaScript, so `new Function` on it always throws Unexpected token ':'.
// Split the two and check each against the language it is actually written
// in -- a malformed JSON-LD block is still worth failing on, because it
// silently costs the page its rich results.
const allScripts = [...pageText.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
  .map((m) => ({ attrs: m[1], body: m[2] }))
  .filter((s) => s.body.trim());
const dataScripts = allScripts.filter((s) => /type\s*=\s*["']application\/(ld\+)?json["']/i.test(s.attrs));
const embeddedScripts = allScripts.filter((s) => !dataScripts.includes(s)).map((s) => s.body);
check('at least one inline <script> block found to check', embeddedScripts.length > 0, `found ${embeddedScripts.length}`);
for (const [i, scriptSrc] of embeddedScripts.entries()) {
  let syntaxError = null;
  try { new Function(scriptSrc); } catch (e) { syntaxError = e.message; }
  check(`inline <script> block ${i} parses with no syntax error (a broken one takes down the ENTIRE dashboard, silently)`, syntaxError === null, syntaxError);
}
for (const [i, dataScript] of dataScripts.entries()) {
  let jsonError = null;
  try { JSON.parse(dataScript.body); } catch (e) { jsonError = e.message; }
  check(`structured-data block ${i} is valid JSON (a broken one costs the page its rich results)`, jsonError === null, jsonError);
}
check('dashboard sends CSP + hardening headers', !!page.headers.get('content-security-policy') && page.headers.get('x-content-type-options') === 'nosniff' && page.headers.get('x-frame-options') === 'DENY');
check('CSP allows GTM/GA4 domains (script-src + connect-src)', page.headers.get('content-security-policy').includes('googletagmanager.com') && page.headers.get('content-security-policy').includes('google-analytics.com'));
check('GTM container + consent-mode snippet present in the page', pageText.includes('GTM-5Q7JC6JX') && pageText.includes('fcs_consent_v1') && pageText.includes("gtag('consent','default'"));
check('custom event pushes present (data-loaded, error, methodology-open)', pageText.includes('signals_data_loaded') && pageText.includes('signals_feed_error') && pageText.includes('signals_methodology_open'));
check('clickable-row + sortable-header tracking present', pageText.includes('signals_asset_click') && pageText.includes('signals_sort_change') && pageText.includes('sym-link') && pageText.includes('sortable'));
check('horizon chip markup + methodology copy present', pageText.includes('class="horizon') && pageText.includes('hz-hist') && pageText.includes('hz-meth') && pageText.includes('Leading vs. lagging'));
check('track-record section + separated-metrics methodology copy present', pageText.includes('id="trackRecord"') && pageText.includes('Prediction track record') && pageText.includes('range containment'));
check('live-price markup + polling code present', pageText.includes('live-price-cell') && pageText.includes('live-chg-cell') && pageText.includes("api/prices") && pageText.includes('updateLivePrices'));
check('dashboard polls the fresh measured scalp route, never the deprecated intraday route', pageText.includes("api/scalp") && pageText.includes('loadScalp') && !pageText.includes("api/intraday") && !pageText.includes('loadIntraday'));
const scalpRendererSource = pageText.slice(pageText.indexOf('function renderScalp(d)'), pageText.indexOf('function meter(score)'));
check('scalp renderer consumes the measurement-only assets contract, not the old directional watchlist', scalpRendererSource.includes('d.assets.map') && !scalpRendererSource.includes('d.watchlist') && !scalpRendererSource.includes('a.dir'));
check('scalp renderer never turns the unvalidated range entry candidate into a displayed trade call', !scalpRendererSource.includes('a.range.entry') && !scalpRendererSource.includes('r.entry'));
// Bounded by the day-range panel's own terminator rather than by whichever
// section happened to be emitted next: the renderer is assembled into zones
// now, so keying this slice to an unrelated section's position silently
// inverted it (start > end) and made the check pass an empty string.
const dayRangeStart = pageText.indexOf('var dr = d.dayRange');
const dayRangeRendererSource = pageText.slice(dayRangeStart, pageText.indexOf('+PANEL_END;', dayRangeStart));
check('the duplicate day-range panel also withholds its unvalidated fade direction', !dayRangeRendererSource.includes('x.entry.side') && dayRangeRendererSource.includes('direction intentionally withheld until independently validated'));
check('scalp feed fails closed on missing, stale, or errored live prices', pageText.includes('scalpPricesAreFresh') && pageText.includes('SCALP_MAX_PRICE_AGE_MS') && pageText.includes('renderScalpUnavailable') && pageText.includes('No live scalp context shown'));
check('abstained rows have an explicit neutral/withheld branch instead of falling through to long', pageText.includes("r.dir===1)?'long'") && pageText.includes("r.dir===-1)?'short':'withheld'") && pageText.includes('— WITHHELD') && pageText.includes('timeframe withheld'));
check('withheld rows explain both no-edge and insufficient-evidence cases', pageText.includes('Direction withheld: no demonstrated edge over baseline') && pageText.includes('Direction withheld: insufficient independent matured outcomes'));
check('class-level withholding is surfaced for both crypto and equities, including cold-start evidence gaps', pageText.includes("classWithheldBanner('crypto',cs.crypto)") && pageText.includes("classWithheldBanner('stock',cs.stock)") && pageText.includes('There are not yet enough independent matured outcomes'));
check('favorites board says just "FAVORITES", not a possessive "YOUR FAVORITES"', pageText.includes('>FAVORITES</b>') && !pageText.includes('YOUR FAVORITES'), pageText.includes('YOUR FAVORITES'));
check('per-row direction arrow + consolidating-badge markup present', pageText.includes('dir-arrow') && pageText.includes('class="coil') && pageText.includes('Consolidating'));
check('quality + rotation badge markup present', pageText.includes('class="quality') && pageText.includes('class="rotation') && pageText.includes('Rotating in'));
check('flip-caution badge markup present', pageText.includes('class="flip-note') && pageText.includes('Flipped') && pageText.includes('extra caution'));
check('long-term-potential badge markup + prominent not-financial-advice disclaimer present', pageText.includes('class="ltp-note') && pageText.includes('Long-term potential') && pageText.includes('Not a recommendation, not guaranteed, not financial advice'));
check('a link back to the FCS homepage is present', pageText.includes('class="home-link"') && pageText.includes('href="https://frontiercapitalsignals.com/"'));

console.log('\n== getFundingMap: CoinGecko derivatives, highest-OI perpetual market wins ==');
const fundingMap = await mod.getFundingMap();
check('BTC picks the higher-OI perpetual market (Binance, 5e9) over the lower-OI one (OKX, 1e8)', fundingMap.BTC.fundingRate === 0.00005 && fundingMap.BTC.openInterest === 5e9, JSON.stringify(fundingMap.BTC));
check('a futures (non-perpetual) contract with even higher OI is correctly excluded', fundingMap.BTC.market === 'Binance (Futures)', fundingMap.BTC.market);
check('SOL and LINK (single-market fixtures) both present', fundingMap.SOL.fundingRate === -0.0001 && fundingMap.LINK.fundingRate === 0.0002);
check('BTC\'s basisPct comes from the SAME highest-OI market\'s own price/index (64200/64000), not the lower-OI OKX market\'s (70000/60000)', Math.abs(fundingMap.BTC.basisPct - ((64200 / 64000 - 1) * 100)) < 1e-9, fundingMap.BTC.basisPct);
check('SOL: perp trading exactly at its index -> zero basis', fundingMap.SOL.basisPct === 0);
check('LINK: no price/index in this market\'s fixture -> basisPct is null, not a crash or a fabricated zero', fundingMap.LINK.basisPct === null);

console.log('\n== getFundingMap: retries on 429, gives up on persistent 429 (found live, 2026-08-21/22 -- a single un-retried 429 was silently wiping out the whole day\'s funding/OI/basis snapshot) ==');
let fundingCall429Count = 0;
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/derivatives')) {
    fundingCall429Count++;
    if (fundingCall429Count > 1) {
      return { ok: true, status: 200, json: async () => ([{ contract_type: 'perpetual', index_id: 'BTC', symbol: 'BTCUSDT', funding_rate: 0.0001, open_interest: 1e9, market: 'Binance (Futures)' }]), headers: { get: () => null } };
    }
    return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limited', headers: { get: () => null } };
  }
  return stubbedFetch(url);
};
const fundingRecovered = await mod.getFundingMap();
check('recovers after one 429 (retried, second attempt succeeded)', fundingRecovered.BTC.fundingRate === 0.0001 && fundingCall429Count === 2, `calls=${fundingCall429Count}`);

fundingCall429Count = 0;
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/derivatives')) {
    fundingCall429Count++;
    return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limited', headers: { get: () => null } };
  }
  return stubbedFetch(url);
};
let fundingThrew = false;
try { await mod.getFundingMap(); } catch { fundingThrew = true; }
check('gives up after exhausting retries on persistent 429, does not hang or silently return empty', fundingThrew && fundingCall429Count === 3, `calls=${fundingCall429Count}`);
global.fetch = stubbedFetch;

console.log('\n== api: empty KV (before first Action run) ==');
const empty = await worker.fetch(new Request('https://x.com/signals/api/signals'), emptyEnv, ctx);
const emptyBody = await empty.json();
check('empty API still 200', empty.status === 200);
check('empty marked "empty"', empty.headers.get('x-fcs-cache') === 'empty', empty.headers.get('x-fcs-cache'));
check('empty payload carries an error message', typeof emptyBody.error === 'string');
check('empty response carries hardening headers too', empty.headers.get('x-content-type-options') === 'nosniff');

console.log('\n== getCryptoDailyHistory: retries on 429, gives up on persistent 429 ==');
let call429Count = 0;
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/market_chart')) {
    call429Count++;
    if (u.includes('recovers-after-one-429') && call429Count > 1) {
      return {
        ok: true, status: 200,
        json: async () => ({
          prices: cryptoDailyClose.map((c, i) => [Math.floor(Date.now()/86400000)*86400000 - (209-i)*86400000, c]),
          total_volumes: cryptoDailyVol.map((v, i) => [Math.floor(Date.now()/86400000)*86400000 - (209-i)*86400000, v])
        }),
        headers: { get: () => null }
      };
    }
    return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limited', headers: { get: () => null } };
  }
  return stubbedFetch(url);
};
const recovered = await mod.getCryptoDailyHistory('recovers-after-one-429');
check('recovers after one 429 (retried, second attempt succeeded)', recovered.closes.length > 60 && call429Count === 2, `calls=${call429Count}`);

call429Count = 0;
let threw = false;
try { await mod.getCryptoDailyHistory('always-429'); }
catch { threw = true; }
check('gives up after exhausting retries on persistent 429', threw && call429Count === 3, `calls=${call429Count}`);
global.fetch = stubbedFetch;

console.log('\n== buildCryptoMetrics: real daily bars vs sparkline fallback ==');
const btcCoin = coins.find(c => c.id === 'bitcoin');
const solCoin = coins.find(c => c.id === 'solana');
const btcDaily = { closes: cryptoDailyClose, volumes: cryptoDailyVol };
const withDaily = mod.buildCryptoMetrics(btcCoin, { daily: btcDaily });
const withoutDaily = mod.buildCryptoMetrics(solCoin, { daily: null });
check('daily bars give a real SMA20/50/200 stack', withDaily.sma20 != null && withDaily.sma50 != null && withDaily.sma200 != null);
check('daily bars give OBV (crypto had none before)', withDaily.obv != null);
check('sparkline fallback has no SMA stack (falls back to mean7d/slope MA branch)', withoutDaily.sma20 == null && withoutDaily.sma200 == null);
check('sparkline fallback has no OBV (7d sparkline carries no per-bar volume)', withoutDaily.obv == null);
check('sparkline fallback still produces a usable rsi/macd/bollinger', withoutDaily.rsi != null && withoutDaily.bb != null);
check('daily bars (210 days, above the backtest minimum) give a real, asset-calibrated vol lookback', withDaily.volLookbackDays != null && [10, 20, 30, 60, 90].includes(withDaily.volLookbackDays));
check('sparkline fallback has no calibrated lookback (no real daily history to backtest against)', withoutDaily.volLookbackDays == null);

console.log('\n== engine: buildPayload() called directly, as build-signals.mjs will ==');
const { payload: built, log } = await mod.buildPayload({ TREFIS_OVERRIDES: '{"AAPL": 999}' });
// The payload names the model whose ledger every accuracy figure on the page is
// keyed to. The Worker never imports reliability.mjs (it only reads KV), so
// nothing but this assertion stops the displayed version drifting from
// OUTCOME_MODEL_VERSION — and a payload advertising a version its evidence is
// not filed under makes every number beside it unverifiable. Caught live: the
// v7 -> v8 bump left both this string and the dashboard footer behind.
check('the payload advertises the same model version its ledger is keyed to', String(built.model).startsWith(OUTCOME_MODEL_VERSION + ' '), `payload="${built.model}" ledger="${OUTCOME_MODEL_VERSION}"`);
// PAGE_HTML is not exported, so the footer is checked against the source the
// same way the migration baseline is.
check('the dashboard footer names that same version', workerSource.includes(`Model: ${OUTCOME_MODEL_VERSION}<`), `expected "Model: ${OUTCOME_MODEL_VERSION}<" in PAGE_HTML`);
// Narrow on purpose: only the two places that DISPLAY a version. A prose
// mention of v7 in a comment is legitimate history in this file and must not
// fail the suite.
check('no stale version survives in either place that displays one', !/model:\s*'confluence-v(?!9)/.test(workerSource) && !/Model: confluence-v(?!9)</.test(workerSource));
check('crypto boards populated', built.crypto.breakout.length > 0 && built.crypto.universe >= 3);
// Five clear the liquidity/favorite universe rule, but only the three with a
// trustworthy daily series may enter the daily signal model. Favorites bypass
// the liquidity floor, never the input-quality gate.
check('stablecoin and assets without trustworthy daily history are filtered before the daily model can call them', built.crypto.universe === 3, `universe=${built.crypto.universe}`);
check('favorite status never bypasses the trustworthy-daily-history requirement', !built.crypto.favorites.some(f => f.symbol === 'XLM' || f.symbol === 'SOL'), JSON.stringify(built.crypto.favorites.map(f => f.symbol)));
check('an equally-small NON-favorite is excluded from the universe entirely, not just from favorites', !built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites).some(r => r.symbol === 'MICRO'));
check('only the 8 named favorites ever appear in the favorites section', built.crypto.favorites.every(f => ['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB'].includes(f.symbol)), JSON.stringify(built.crypto.favorites.map(f => f.symbol)));
check('stocks never carry a favorites section (FAVORITE_SYMBOLS is crypto-only)', Array.isArray(built.stocks.favorites) && built.stocks.favorites.length === 0);
check('every favorite is a board-shaped row and is explicitly withheld during cold start', built.crypto.favorites.every(f => typeof f.score === 'number' && f.dir === 0 && typeof f.price === 'number' && f.abstained && f.horizon === null && f.range === null));
check('every crypto board row carries a consolidating field, null or a real direction, never anything else', built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites).every(r => r.consolidating === null || r.consolidating === 1 || r.consolidating === -1), JSON.stringify(built.crypto.breakout.map(r => r.consolidating)));
check('every crypto board row carries a rotation field, null or a real streak object, never anything else', built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites).every(r => r.rotation === null || typeof r.rotation.peakRel === 'number'));
check('every crypto board row carries recentFlip/flipStability fields, safely null with no callFlipData passed (never a crash)', built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites).every(r => r.recentFlip === null && r.flipStability === null));
check('every crypto board row carries a longTermPotential field, safely null with no longTermBottomStatus passed (never a crash)', built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites).every(r => r.longTermPotential === null));
check('longTermPotential board key exists and is empty when no longTermBottomStatus was passed (not undefined -- the dashboard branches on .length)', Array.isArray(built.crypto.longTermPotential) && built.crypto.longTermPotential.length === 0);
check('stocks never carry a longTermPotential section (crypto-only, same reasoning as favorites)', Array.isArray(built.stocks.longTermPotential) && built.stocks.longTermPotential.length === 0);
check('stocks boards populated', built.stocks.breakout.length > 0);
// Ceiling is 18, not 16, now that fibonacci and timeofday exist (see
// TECHNIQUE_META) — 'attention' is crypto-trending-conditional so it's
// already excluded from the max in practice, same as before; timeofday
// specifically abstains (null) in this call since no todStats was passed,
// but the bound should describe what CAN apply, not happen to match
// whatever one fixture's seasonalAnalog result coincidentally lands on.
check('confluence agreement present', built.crypto.breakout[0].conf && built.crypto.breakout[0].conf.total >= 10 && built.crypto.breakout[0].conf.total <= 18);
check('rangePos stays in [0,1]', built.crypto.breakout.every(r => r.rangePos == null || (r.rangePos >= 0 && r.rangePos <= 1)));
check('valuation flowed in', built.stocks.breakout.concat(built.stocks.breakdown).some(r => r.val));
check('trefis override applied', built.health.trefis_overrides === 1);
check('funding fed to crypto', built.crypto.breakout.concat(built.crypto.breakdown).some(r => r.funding != null));
check('open interest fed to crypto', built.crypto.breakout.concat(built.crypto.breakdown).some(r => r.openInterest != null));
check('DXY/Gold/Oil macro benchmarks reach payload.overview', built.overview.dxy && built.overview.gold && built.overview.oil, JSON.stringify(built.overview));
check('UST2Y/UST10Y Treasury yield benchmarks reach payload.overview too', built.overview.ust2y && built.overview.ust10y, JSON.stringify(built.overview));
check('the 2-year yield is the Treasury figure, newest last', built.overview.ust2y?.price === 4.85 && built.overview.ust2y.chg24h < 0, JSON.stringify(built.overview.ust2y));
check('health counts sane', built.health.stocks_ok === built.health.stocks_total && built.health.valuation_ok > 0);
check('crypto_daily health reflects all five eligible fetch attempts even though only three may enter the daily model', built.health.crypto_daily_total === 5 && built.health.crypto_daily_ok === 3, `ok=${built.health.crypto_daily_ok} total=${built.health.crypto_daily_total}`);
check('votesLog/priceLog/rangeLog/allSymbols not leaked into the public payload', built.crypto.votesLog === undefined && built.crypto.priceLog === undefined && built.crypto.rangeLog === undefined && built.crypto.allSymbols === undefined && built.stocks.votesLog === undefined && built.stocks.rangeLog === undefined && built.stocks.allSymbols === undefined);
check('internal signal candidates are logged for alerting but not leaked into the public payload', Array.isArray(log.signals) && log.signals.every(s => (s.dir === 1 || s.dir === -1) && typeof s.score === 'number') && built.signals === undefined);
check('log has directional votes for both asset classes', log.votes.some(v => v.asset_class === 'crypto') && log.votes.some(v => v.asset_class === 'stock'));
check('log votes are directional only (no 0/null dir)', log.votes.every(v => v.dir === 1 || v.dir === -1));
check('log has a price row per universe asset, both classes', log.prices.length === built.crypto.universe + built.stocks.universe);
// MEASUREMENT IS NOT PUBLICATION. Until 2026-09-12 this asserted the opposite —
// that a cold start logs no composite vote at all — and that is precisely what
// deadlocked the engine: the composite vote is the ONLY input to
// detailedCalibration, which is the only input to assetClassSkill, which is the
// gate that decides whether a class may ever publish. Refusing to record the
// vote meant the evidence needed to lift the gate could never accumulate, and
// on 2026-09-06T15:10:09.932Z composite votes and range logging stopped
// together, permanently.
//
// The correct contract is the pair below: the vote IS recorded so the class can
// earn its way out, and the published row is STILL withheld because nothing has
// been proven yet. Line 592 asserts the second half on the same payload.
check('a cold-start composite vote is recorded, so the class can accumulate the evidence its own gate demands', log.votes.some(v => v.technique_id === 'composite'), JSON.stringify(log.votes.slice(0, 4)));
check('recording that vote does NOT publish it: every board row is still withheld during cold start', built.crypto.breakout.concat(built.crypto.breakdown, built.crypto.favorites, built.stocks.breakout, built.stocks.breakdown).every(r => r.dir === 0 && r.abstained && r.horizon === null && r.range === null), JSON.stringify(built.crypto.breakout.map(r => ({ s: r.symbol, dir: r.dir, h: r.horizon }))));
check('composite votes carry their own 0-100 score, for the calibration curve', log.votes.filter(v => v.technique_id === 'composite').every(v => typeof v.score === 'number' && v.score >= 0 && v.score <= 100));
check('real (non-composite) technique votes do not carry a score — only composite rows do', log.votes.filter(v => v.technique_id !== 'composite').every(v => v.score === undefined));
// Same measurement-is-not-publication split as the composite vote above, and it
// stopped at the same instant for the same reason: rangeLog is written inside
// `if (cc)`, so a null composite call silenced range logging too. range_reliability
// needs 30 DISTINCT DAYS per symbol and horizon before a band may be shown; with
// nothing logged it was stuck at a maximum of 3 across all 271 cells.
//
// A cold-start band is sized off realized volatility (predictedRange's
// 'methodology' basis) rather than the asset's own matured move statistics. That
// is a weaker band, which is exactly why it is recorded and not displayed — the
// board row's own `range` stays null until the containment evidence exists.
check('a cold-start range forecast IS logged, on the methodology basis, so containment can be measured', log.ranges.length > 0 && log.ranges.every(r => r.low > 0 && r.high > r.low), JSON.stringify(log.ranges.slice(0, 2)));
check('both logged range horizons are the fixed 24h/168h pair maturity scoring compares like with like on', new Set(log.ranges.map(r => r.horizon_hours)).size === 2 && log.ranges.every(r => r.horizon_hours === 24 || r.horizon_hours === 168));
check('highAccuracy present as an array even with no reliability data fed in (none qualify yet)', Array.isArray(built.highAccuracy) && built.highAccuracy.length === 0);
check('crypto entries carry a CoinGecko id (for the dashboard\'s outbound link)', built.crypto.breakout.concat(built.crypto.breakdown).every(r => typeof r.id === 'string' && r.id.length > 0));
check('stock entries have no id field (not applicable, uses symbol for the Yahoo link instead)', built.stocks.breakout.every(r => r.id === undefined));
check('every cold-start ranked row withholds direction, horizon, and range rather than presenting methodology as evidence', built.crypto.breakout.concat(built.crypto.breakdown, built.stocks.breakout, built.stocks.breakdown).every(r => r.dir === 0 && r.horizon === null && r.range === null && r.abstained));

console.log('\n== engine: qualifying historical track records do not invent current trade metrics ==');
const qualifyingReliability = {
  'BTC|composite': { correct: 25, total: 25, accuracy: 1 },
  'AAPL|composite': { correct: 25, total: 25, accuracy: 1 }
};
const { payload: builtQualifying } = await mod.buildPayload({ TREFIS_OVERRIDES: '{"AAPL": 999}' }, qualifyingReliability, undefined, undefined, {});
const btcEntry = builtQualifying.highAccuracy.find(r => r.symbol === 'BTC');
const aaplEntry = builtQualifying.highAccuracy.find(r => r.symbol === 'AAPL');
check('BTC clears the 95%+ bar given a synthetic 25/25 composite record', !!btcEntry, JSON.stringify(builtQualifying.highAccuracy));
check('the qualifying entry carries a real current price, not just a bare score', btcEntry && typeof btcEntry.price === 'number' && btcEntry.price > 0);
check('a historical track-record row retains its coin id but carries no current range field', btcEntry && !Object.hasOwn(btcEntry, 'range') && typeof btcEntry.id === 'string');
check('a strong pooled track record alone carries no current timeframe field', btcEntry && !Object.hasOwn(btcEntry, 'horizon'));
check('qualifying crypto and equity rows retain their asset class so the dashboard labels and links stay correct', btcEntry && btcEntry.asset_class === 'crypto' && aaplEntry && aaplEntry.asset_class === 'stock', JSON.stringify({ btc: btcEntry && btcEntry.asset_class, aapl: aaplEntry && aaplEntry.asset_class }));

console.log('\n== reliability weighting: confluence() with a synthetic reliability map ==');
const btcMetrics = mod.buildCryptoMetrics(btcCoin, { daily: btcDaily });
const baseline = mod.confluence(btcMetrics, 'crypto');
const boosted = mod.confluence(btcMetrics, 'crypto', { [`${btcMetrics.symbol}|rsi`]: { accuracy: 1.0, correct: 50, total: 50 } });
const nerfed = mod.confluence(btcMetrics, 'crypto', { [`${btcMetrics.symbol}|rsi`]: { accuracy: 0.0, correct: 0, total: 50 } });
const belowThreshold = mod.confluence(btcMetrics, 'crypto', { [`${btcMetrics.symbol}|rsi`]: { accuracy: 1.0, correct: 3, total: 3 } });
check('reliability multiplier changes the score vs baseline (enough samples)', boosted.long !== baseline.long || boosted.short !== baseline.short || nerfed.long !== baseline.long || nerfed.short !== baseline.short);
check('below MIN_RELIABILITY_SAMPLES, weighting stays at baseline (no overfit to small samples)', belowThreshold.long === baseline.long && belowThreshold.short === baseline.short);
check('reliabilityMultiplier caps a proven positive record at 1.5 and silences a proven anti-informative one', mod.reliabilityMultiplier({ 'X|y': { accuracy: 5, correct: 50, total: 50 } }, 'X', 'y') === 1.5 && mod.reliabilityMultiplier({ 'X|y': { accuracy: -5, correct: 0, total: 50 } }, 'X', 'y') === 0);
// 0-for-50 is silenced by extremity, well short of ANTI_SIGNAL_MIN_SAMPLES.
// A mild, unproven shortfall is demoted toward 0.5 instead — graded, not binary.
check('a record below baseline but not significantly so is demoted toward 0.5, not silenced', (() => { const w = mod.reliabilityMultiplier({ 'X|y': { accuracy: 0.45, correct: 9, total: 20 } }, 'X', 'y'); return w > 0 && w < 1; })(), mod.reliabilityMultiplier({ 'X|y': { accuracy: 0.45, correct: 9, total: 20 } }, 'X', 'y'));
// Unknown is the PRIOR, not silence. Returning 0 here is what deadlocked the
// engine: with almost no (symbol, technique) cell able to clear "n >= 20 AND
// above baseline AND significant", every weight was 0, so long === short === 0,
// so compositeCall() returned null, so no composite vote was recorded, so the
// evidence that would lift the gate could never accumulate. Publication is
// gated by assetClassSkill/abstainBoards/gateBoardsBySignalConfidence and never
// by this function, so a neutral prior here costs nothing and unsticks
// measurement.
check('reliabilityMultiplier falls back to the static prior with no reliability data: unknown is neutral, not silent', mod.reliabilityMultiplier(undefined, 'X', 'y') === 1 && mod.reliabilityMultiplier({}, 'X', 'y') === 1);

console.log('\n== excess-return read: a second, independently gated answer per row ==');
{
  const ev = (over) => ({
    'crypto|1|9': { n: 1013, meanExcessPct: 0.353, tStat: 4.53 },
    'crypto|1|0': { n: 1013, meanExcessPct: -0.4, tStat: -3.1 },
    'crypto|1|5': { n: 1013, meanExcessPct: 0.02, tStat: 0.3 },
    'crypto|1|8': { n: 40, meanExcessPct: 2.0, tStat: 9.9 },
    ...over
  });
  const read = (d, pct, exp = 0.4) => mod.xsPublishedRead(ev(), 'crypto', 1, d, pct, exp);
  check('a top decile with matured evidence publishes, and says it expects to BEAT its class', (() => { const r = read(9, 94); return r.published === true && r.lean === 1 && r.expectedPct === 0.4; })());
  check('a bottom decile with matured evidence publishes as an AVOID, not a buy', (() => { const r = read(0, 3); return r.published === true && r.lean === -1; })());
  check('a middling decile with no demonstrated edge is withheld', read(5, 52).published === false);
  // 200 SECTIONS, not 200 rows — foldDecileEvidence collapses each date to one
  // observation precisely so this bar cannot be cleared by a wide decile.
  check('a huge t-stat on too few sections is still withheld', (() => { const r = read(8, 85); return r.published === false && r.reason === 'decile-has-no-demonstrated-edge'; })());
  check('a decile with no evidence at all is withheld, and says so distinctly', (() => { const r = mod.xsPublishedRead(ev(), 'crypto', 1, 3, 34, 0.1); return r.published === false && r.reason === 'no-matured-evidence' && r.measured === null; })());
  // A withheld read has to stay auditable, or the page cannot distinguish "no
  // opinion" from "an opinion we have not earned the right to state".
  check('a withheld read still reports what the gate actually saw', (() => { const r = read(5, 52); return r.measured.sections === 1013 && Math.abs(r.measured.tStat - 0.3) < 1e-9; })());
  check('a withheld read never leaks the fitted expected return', read(5, 52).expectedPct === undefined);
  // The gate refuses a significant t-stat pointing the wrong way for its
  // position: that is evidence the lane is inverted, not a licence to publish.
  check('a top decile that significantly UNDERperformed is withheld, not published as an avoid', mod.xsPublishedRead(ev({ 'crypto|1|9': { n: 1013, meanExcessPct: -0.5, tStat: -4.5 } }), 'crypto', 1, 9, 94, 0.4).published === false);
  check('with no evidence loaded at all the lane abstains rather than throwing', mod.xsPublishedRead(null, 'crypto', 1, 9, 94, 0.4).published === false);
  check('only one horizon is published, and it is the one the evidence is in', mod.XS_PUBLISHED_HORIZON_DAYS === 1 && mod.XS_LOG_HORIZONS_DAYS.includes(7));
}

// The two gates are INDEPENDENT and must stay that way. A class whose direction
// is unproven has said nothing about whether its assets can be ranked against
// each other, so suppressing the excess-return read along with the direction
// would be withholding an answer the evidence does support. Equally, the
// direction sanitizer must not become a way to smuggle one out.
{
  const withRead = {
    classSkill: { crypto: { proven: false } },
    crypto: { breakout: [{ symbol: 'T', dir: 1, horizon: { basis: 'historical', days: 1 }, range: { basis: 'historical' }, excessReturn: { decile: 9, published: true, lean: 1, expectedPct: 0.4 } }] },
    stocks: {}
  };
  const cleaned = mod.sanitizePayloadForPublication(withRead);
  const row = cleaned.crypto.breakout[0];
  check('an unproven DIRECTION is stripped by the publication invariant', row.dir === 0 && row.horizon === null && row.range === null);
  check('but the independently-gated excess-return read survives it', row.excessReturn && row.excessReturn.published === true && row.excessReturn.decile === 9);
}

console.log('\n== moveext: has the asset already done its day\'s work ==');
// The only technique in the library with a measured, out-of-sample-stable edge
// (crypto +1.77 pts, NW t=7.55, train +1.77 / test +1.75). Its whole point is
// that the threshold is RELATIVE to the asset, so these assert the scaling
// rather than any particular number.
{
  const base = { symbol: 'T', price: 100, chg24h: 0, chg7d: 1, rsi: 50, dailyMoves: { medianAbsPct: 2 } };
  const dirOf = (m) => {
    const v = mod.evaluateTechniques({ ...base, ...m }, 'crypto', {}, {}).find((t) => t.id === 'moveext');
    return v ? v.dir : undefined;
  };
  check('a day well beyond this asset\'s own median move is faded', dirOf({ chg24h: 9 }) === -1);
  check('and faded the other way when the stretch is downward', dirOf({ chg24h: -9 }) === 1);
  check('a normal day for this asset produces no call', dirOf({ chg24h: 1.5 }) === 0);
  // Same absolute move, different asset: the whole reason this is not another
  // fixed threshold like "chg7d >= 45".
  check('the SAME absolute move is stretched for a quiet asset and ordinary for a volatile one',
    dirOf({ chg24h: 9, dailyMoves: { medianAbsPct: 2 } }) === -1
    && dirOf({ chg24h: 9, dailyMoves: { medianAbsPct: 8 } }) === 0);
  check('no median daily move measured yet means it abstains rather than guessing a threshold', dirOf({ chg24h: 9, dailyMoves: null }) === null);
  // Equities: +0.29 with the sign flipping across the split, so it is gated off
  // by class. A silent regression here would ship a regime artefact.
  const stockVote = mod.evaluateTechniques({ ...base, chg24h: 9 }, 'stock', {}, {}).find((t) => t.id === 'moveext');
  check('equities never cast this vote — it did not survive its own out-of-sample split there', stockVote === undefined);
}

console.log('\n== crypto universe admission: widened to 500, gated on who can serve it ==');
// The 250 -> 500 widening is only sound because the added tail costs nothing to
// fetch. These assert the gate that makes that true, because the failure mode is
// invisible: admitting 45 CoinGecko-only names would not error, it would just
// add ~135s to every hourly build and eventually get the project throttled.
const cheapPairs = new Set(['GLM', 'IMX', 'SAND']);
const mid = { symbol: 'GLM', market_cap: 4e8, total_volume: 2e7, market_cap_rank: 251 };
check('a liquid tail coin a free venue serves IS admitted', mod.admitsCryptoCandidate(mid, { binancePairs: cheapPairs }) === true);
check('the same coin is REFUSED when no ticker-keyed venue has it — that one would join the paced CoinGecko queue', mod.admitsCryptoCandidate({ ...mid, symbol: 'NOCK' }, { binancePairs: cheapPairs }) === false);
check('inside the original 250 the rule is unchanged: floors only, venue irrelevant', mod.admitsCryptoCandidate({ ...mid, symbol: 'NOCK', market_cap_rank: 120 }, { binancePairs: cheapPairs }) === true);
check('the floors still bind in the tail — a venue listing is not a substitute for liquidity', mod.admitsCryptoCandidate({ ...mid, market_cap: 1e6, total_volume: 1e3 }, { binancePairs: cheapPairs }) === false);
check('a favorite bypasses both the floors and the tail gate, as it already bypassed the floors', mod.admitsCryptoCandidate({ symbol: 'HYPE', market_cap: 0, total_volume: 0, market_cap_rank: 480 }, { favorite: true, binancePairs: new Set() }) === true);
check('an unranked coin is judged on its floors, not silently dropped by a field it never had', mod.admitsCryptoCandidate({ symbol: 'X', market_cap: 4e8, total_volume: 2e7 }, { binancePairs: new Set() }) === true);
// Degrading to the pre-widening universe is the CORRECT response to a failed
// venue-discovery call: the tail is admitted because it is cheap, and it is only
// cheap if that venue answered.
check('venue discovery failing degrades to exactly the old 250 universe rather than admitting an expensive tail', mod.admitsCryptoCandidate(mid, { binancePairs: null }) === false && mod.admitsCryptoCandidate({ ...mid, market_cap_rank: 200 }, { binancePairs: null }) === true);
{
  // 2026-10-04 purge rule: neither a Binance spot USDT pair nor a perp -> out, at any rank.
  const spotSet = new Set(['BTC', 'ETH', 'GLM']);
  const perpSet = mod.perpBasesFromExchangeInfo({ symbols: [
    { baseAsset: 'XMR', status: 'TRADING', contractType: 'PERPETUAL' },
    { baseAsset: '1000PEPE', status: 'TRADING', contractType: 'PERPETUAL' },
    { baseAsset: '1MBABYDOGE', status: 'TRADING', contractType: 'PERPETUAL' },
    { baseAsset: 'LUNA', status: 'SETTLING', contractType: 'PERPETUAL' },
    { baseAsset: 'BTC', status: 'TRADING', contractType: 'CURRENT_QUARTER' }
  ] });
  check('perp bases are read past the 1000x / 1M contract scaling', perpSet.has('PEPE') && perpSet.has('BABYDOGE') && perpSet.has('XMR'));
  check('a settling or dated contract is not a tradable perp', !perpSet.has('LUNA') && !perpSet.has('BTC'));
  const big = { symbol: 'OKB', market_cap: 4e9, total_volume: 2e7, market_cap_rank: 40 };
  check('a top-50 coin Binance lists nowhere is NOT admitted', mod.admitsCryptoCandidate(big, { binancePairs: spotSet, binancePerps: perpSet }) === false);
  check('a perp-only coin IS admitted: it trades on Binance futures', mod.admitsCryptoCandidate({ ...big, symbol: 'XMR' }, { binancePairs: spotSet, binancePerps: perpSet }) === true);
  check('a scaled perp counts as its base coin', mod.admitsCryptoCandidate({ ...big, symbol: 'BABYDOGE' }, { binancePairs: spotSet, binancePerps: perpSet }) === true);
  check('a favorite stays whatever Binance lists', mod.admitsCryptoCandidate({ ...big, symbol: 'HYPE' }, { favorite: true, binancePairs: spotSet, binancePerps: perpSet }) === true);
  check('a failed perp lookup drops nobody for venue', mod.admitsCryptoCandidate(big, { binancePairs: spotSet, binancePerps: new Set() }) === true
    && mod.binanceGlobalTradable('OKB', { spot: spotSet, perps: null }) === null);
  check('a failed spot lookup drops nobody for venue either', mod.binanceGlobalTradable('OKB', { spot: new Set(), perps: perpSet }) === null);
  check('a coin Binance lists under another ticker is kept (Beam trades as BEAMX)', mod.binanceGlobalTradable('BEAM', { spot: new Set(['BTC', 'BEAMX']), perps: perpSet }) === true);
}
check('the widened universe and its boundary are the measured values', mod.CRYPTO_UNIVERSE === 500 && mod.CRYPTO_CHEAP_TAIL_RANK === 250);

console.log('\n== getCryptoMarkets: pages, because CoinGecko caps per_page at 250 ==');
{
  const priorFetch = globalThis.fetch;
  const seen = [];
  const page = (n, count) => Array.from({ length: count }, (_, i) => ({ id: `c${n}-${i}`, symbol: `S${n}${i}`, market_cap_rank: (n - 1) * 250 + i + 1 }));
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    const n = Number(new URL(String(url)).searchParams.get('page'));
    return new Response(JSON.stringify(page(n, 250)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const rows = await mod.getCryptoMarkets();
  check('two pages are requested for a 500-coin universe', seen.length === 2, seen.join(' | '));
  check('never asks for more than CoinGecko will return in one page', seen.every((u) => u.includes(`per_page=${mod.CRYPTO_MARKETS_PAGE_SIZE}`)));
  check('pages are concatenated into one ranked list', rows.length === 500 && rows[0].market_cap_rank === 1 && rows[499].market_cap_rank === 500);

  // A short page means the list ran out; asking for the next one is a wasted
  // call against a rate-limited host.
  seen.length = 0;
  globalThis.fetch = async (url) => { seen.push(String(url)); return new Response(JSON.stringify(page(1, 120)), { status: 200, headers: { 'content-type': 'application/json' } }); };
  check('a short page ends the walk instead of spending another request', (await mod.getCryptoMarkets()).length === 120 && seen.length === 1);

  // Page 1 carries every large-cap and every favorite. Throwing the whole build
  // away because page 2 was rate-limited would be strictly worse than running
  // on the universe we had before this change.
  seen.length = 0;
  globalThis.fetch = async (url) => {
    const n = Number(new URL(String(url)).searchParams.get('page'));
    if (n > 1) return new Response('rate limited', { status: 429 });
    return new Response(JSON.stringify(page(1, 250)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  check('a failed later page degrades coverage for that run instead of failing the build', (await mod.getCryptoMarkets()).length === 250);

  globalThis.fetch = async () => new Response('rate limited', { status: 429 });
  let firstPageThrew = false;
  try { await mod.getCryptoMarkets(); } catch { firstPageThrew = true; }
  check('losing page 1 IS fatal — that is a real outage, not degraded coverage', firstPageThrew);

  // Since 2026-09-29 CoinGecko answers both of these with a 403 unless the
  // Demo key rides along. Without a key nothing is sent, so the Worker's
  // keyless /api/prices call is unchanged.
  const priorKey = process.env.COINGECKO_API_KEY;
  const keys = [];
  globalThis.fetch = async (url, opts = {}) => {
    keys.push((opts.headers || {})['x-cg-demo-api-key'] || null);
    const body = String(url).includes('/simple/price') ? { bitcoin: { usd: 1 } } : page(1, 10);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  process.env.COINGECKO_API_KEY = 'demo-test-key';
  await mod.getCryptoMarkets();
  await mod.coingeckoSimplePrice(['bitcoin']);
  check('the markets scan and the price batch both send the Demo key when one is set', keys.length === 2 && keys.every((k) => k === 'demo-test-key'), JSON.stringify(keys));
  keys.length = 0;
  delete process.env.COINGECKO_API_KEY;
  await mod.getCryptoMarkets();
  await mod.coingeckoSimplePrice(['bitcoin']);
  check('without a key no key header is sent at all', keys.length === 2 && keys.every((k) => k === null), JSON.stringify(keys));
  if (priorKey === undefined) delete process.env.COINGECKO_API_KEY; else process.env.COINGECKO_API_KEY = priorKey;
  globalThis.fetch = priorFetch;
}

console.log('\n== isReliabilitySignificant: guards against trusting noise at small sample sizes ==');
check('14/20 (70%): NOT significant — this is exactly the kind of small-sample noise the guardrail targets', mod.isReliabilitySignificant(14, 20) === false);
check('15/20 (75%): still not significant', mod.isReliabilitySignificant(15, 20) === false);
check('16/20 (80%): significant — the bar a small sample actually needs to clear', mod.isReliabilitySignificant(16, 20) === true);
check('62/100 (62%): not significant at a larger sample too, same z-test', mod.isReliabilitySignificant(62, 100) === false);
check('63/100 (63%): significant — larger samples need a less extreme rate to clear the same bar', mod.isReliabilitySignificant(63, 100) === true);
check('exactly 50/50 (10/20): never significant, that is the null hypothesis itself', mod.isReliabilitySignificant(10, 20) === false);
check('two-sided: a rate significantly BELOW 50% also counts (4/20 = 20%)', mod.isReliabilitySignificant(4, 20) === true);
check('zero samples: false, not a division-by-zero crash', mod.isReliabilitySignificant(0, 0) === false);

console.log('\n== reliabilityMultiplier: enough samples is not enough on its own, still needs significance ==');
const notSignificantRec = { 'X|y': { accuracy: 0.7, correct: 14, total: 20 } }; // clears MIN_RELIABILITY_SAMPLES, fails isReliabilitySignificant
const significantRec = { 'X|y': { accuracy: 0.8, correct: 16, total: 20 } };
// Promotion needs significance; 14/20 does not have it, so the record cannot
// buy extra weight — but it is not evidence of harm either, so it falls back to
// the prior rather than being silenced. ~27 techniques compete for weight on
// every asset, and something will clear a naive ">baseline given 20 samples"
// bar by chance alone; that is what this guards, and it still does.
check('14/20 clears the sample-count floor but not significance: no promotion above the prior, and no silencing either', mod.reliabilityMultiplier(notSignificantRec, 'X', 'y') === 1, mod.reliabilityMultiplier(notSignificantRec, 'X', 'y'));
check('16/20 clears both bars: multiplier actually reflects the measured accuracy', mod.reliabilityMultiplier(significantRec, 'X', 'y') === mod.clamp(0.5 + 0.8, 0.5, 1.5), mod.reliabilityMultiplier(significantRec, 'X', 'y'));
const classPrior = { byAssetClass: { crypto: { y: { accuracy: 0.6, total: 100 } } }, overall: {} };
check('asset-class prior shrinks a significant asset-specific record toward the broader technique baseline instead of fully trusting the raw rate', mod.reliabilityMultiplierForAssetClass(significantRec, 'X', 'y', undefined, undefined, 'crypto', classPrior) < mod.reliabilityMultiplier(significantRec, 'X', 'y'));
// 2026-09-27: the class record carries 400 outcomes of weight (measured; see
// RELIABILITY_PRIOR_SAMPLES). An asset whose 60-outcome record looks mildly
// bad, against a deep, neutral class record, is no longer demoted on it.
{
  const deepPrior = { byAssetClass: { crypto: { y: { accuracy: 0.5, total: 5000 } } }, overall: {} };
  const mildlyBad = { 'X|y': { accuracy: 0.43, correct: 26, total: 60 } };
  const w = mod.reliabilityMultiplierForAssetClass(mildlyBad, 'X', 'y', undefined, undefined, 'crypto', deepPrior);
  check('a thin asset record barely moves the weight away from the class record (prior worth 400 outcomes)',
    mod.RELIABILITY_PRIOR_SAMPLES === 400 && w > 0.97 && w <= 1, String(w));
}

console.log('\n== regimeOf: trend/chop classification off swing structure ==');
check('structure 1 (higher-highs/higher-lows): trending', mod.regimeOf(1) === 'trending');
check('structure -1 (lower-highs/lower-lows): trending (either direction counts)', mod.regimeOf(-1) === 'trending');
check('structure 0 (neither): choppy', mod.regimeOf(0) === 'choppy');
check('null (not enough history to compute structure): null, not fabricated into a bucket', mod.regimeOf(null) === null);

console.log('\n== reliabilityMultiplier: regime-specific track record preferred over blended once it clears the same bar ==');
const blendedOnly = { 'X|y': { accuracy: 0.6, correct: 12, total: 20 } }; // clears MIN_RELIABILITY_SAMPLES but not significance on its own
const byRegimeStrong = { trending: { 'X|y': { accuracy: 0.85, correct: 17, total: 20 } }, choppy: {} };
const byRegimeThin = { trending: { 'X|y': { accuracy: 0.9, correct: 9, total: 10 } }, choppy: {} }; // regime-specific but below MIN_RELIABILITY_SAMPLES
check('no regime passed: a blended record without significant positive edge stays at the prior, not promoted', mod.reliabilityMultiplier(blendedOnly, 'X', 'y') === 1);
check('regime passed but no byRegime data: an unproven blended fallback stays at the prior', mod.reliabilityMultiplier(blendedOnly, 'X', 'y', undefined, 'trending') === 1);
check('significant regime-specific record: overrides blended with the regime-specific accuracy', mod.reliabilityMultiplier(blendedOnly, 'X', 'y', byRegimeStrong, 'trending') === mod.clamp(0.5 + 0.85, 0.5, 1.5));
check('regime-specific sample too thin: falls through to the blended record, which is itself unproven, so the prior stands', mod.reliabilityMultiplier(blendedOnly, 'X', 'y', byRegimeThin, 'trending') === 1);
// The borrowing rule is what matters here and it is unchanged: a strong
// TRENDING record must not raise the weight while the asset is CHOPPY. The
// assertion is that it does not reach 1.35, not that the technique goes silent.
check('asset currently choppy but only trending data exists: cross-regime evidence is not borrowed', mod.reliabilityMultiplier(blendedOnly, 'X', 'y', byRegimeStrong, 'choppy') === 1 && mod.reliabilityMultiplier(blendedOnly, 'X', 'y', byRegimeStrong, 'trending') > 1.3);

console.log('\n== scoreBucket: decile bucketing for the calibration curve ==');
check('0 -> bucket 0', mod.scoreBucket(0) === 0);
check('9 -> bucket 0 (still in [0,10))', mod.scoreBucket(9) === 0);
check('10 -> bucket 1 (first value in [10,20))', mod.scoreBucket(10) === 1);
check('85 -> bucket 8', mod.scoreBucket(85) === 8);
check('90 -> bucket 9', mod.scoreBucket(90) === 9);
check('99 -> bucket 9', mod.scoreBucket(99) === 9);
check('100 -> bucket 9, not 10 (clamped, not just floored)', mod.scoreBucket(100) === 9);
check('negative input clamps to bucket 0 rather than going negative (defensive, should not happen given confluence already clamps)', mod.scoreBucket(-5) === 0);

console.log('\n== selectMaturityPrice: learning only scores the exact forecast horizon ==');
const maturityTarget = '2026-01-02T00:00:00.000Z';
const maturityMatch = selectMaturityPrice([
  { run_at: '2026-01-01T23:55:00.000Z', price: 80 },
  { run_at: '2026-01-02T01:10:00.000Z', price: 130 },
  { run_at: '2026-01-02T00:20:00.000Z', price: 110 },
  { run_at: '2026-01-02T00:45:00.000Z', price: 120 }
], maturityTarget);
check('ignores an observation before the target and chooses the first valid post-target observation, not a later price', maturityMatch && maturityMatch.price === 110 && maturityMatch.run_at === '2026-01-02T00:20:00.000Z', JSON.stringify(maturityMatch));
check('rejects a price beyond the bounded target-time lag instead of treating it as a delayed 24h/168h outcome', selectMaturityPrice([{ run_at: '2026-01-02T01:31:00.000Z', price: 110 }], maturityTarget) === null);
check('malformed observations cannot fabricate a maturity match', selectMaturityPrice([{ run_at: 'bad timestamp', price: 110 }, { run_at: maturityTarget, price: 'not-a-number' }], maturityTarget) === null);

console.log('\n== rsiSeries / rsiRecentRange ==');
check('rsiSeries final value matches the scalar rsi()', mod.rsiSeries(dailyClose)[mod.rsiSeries(dailyClose).length - 1] === mod.rsi(dailyClose));
const decline = Array.from({ length: 20 }, (_, i) => 100 - i);
const dipThenRecover = [...decline, ...Array.from({ length: 10 }, (_, i) => decline[decline.length - 1] + (i + 1) * 2)]; // declines to 81, then recovers
const dipRange = mod.rsiRecentRange(dipThenRecover, 15);
check('rsiRecentRange finds a real min/max spanning the trough and the recovery, not just the tail', dipRange.min === 0 && dipRange.max > 60, `min=${dipRange.min} max=${dipRange.max}`);

console.log('\n== reversal technique: only fires with an actual trough/peak + independent confirmation ==');
const findTech = (T, id) => T.find(t => t.id === id);
const baseMetric = (overrides) => ({ symbol: 'TESTASSET', chg24h: 1, chg7d: 2, ...overrides });

const bottomNoConfirm = baseMetric({ rsi: 35, rsiPrev: 28, rsiRecentMin: 25, rsiRecentMax: 60 }); // troughed+turning, but no stoch/bb/structure/divergence/obv confirmation
const bottomWithConfirm = baseMetric({ rsi: 35, rsiPrev: 28, rsiRecentMin: 25, rsiRecentMax: 60, structure: 1 });
const stillFalling = baseMetric({ rsi: 32, rsiPrev: 34, rsiRecentMin: 20, rsiRecentMax: 60, structure: 1 }); // recovered enough off the min (32 > 20+5) but rsi < rsiPrev: still falling, hasn't turned yet
const topWithConfirm = baseMetric({ rsi: 60, rsiPrev: 66, rsiRecentMin: 40, rsiRecentMax: 75, structure: -1 });

const rNoConfirm = findTech(mod.evaluateTechniques(bottomNoConfirm, 'crypto'), 'reversal');
const rWithConfirm = findTech(mod.evaluateTechniques(bottomWithConfirm, 'crypto'), 'reversal');
const rStillFalling = findTech(mod.evaluateTechniques(stillFalling, 'crypto'), 'reversal');
const rTop = findTech(mod.evaluateTechniques(topWithConfirm, 'crypto'), 'reversal');

check('RSI troughed+turning but NO independent confirmation: stays neutral, not a bullish call', rNoConfirm.dir === 0, `dir=${rNoConfirm.dir}`);
check('RSI troughed+turning WITH structure confirmation: fires bullish', rWithConfirm.dir === 1, `dir=${rWithConfirm.dir}`);
check('RSI merely low but still falling (not turned yet): does not fire, even with a confirmation present', rStillFalling.dir !== 1, `dir=${rStillFalling.dir}`);
check('mirror case: RSI peaked+turning down WITH confirmation fires bearish', rTop.dir === -1, `dir=${rTop.dir}`);

// Context may size an already-proven signal, but it cannot rescue an unknown
// heuristic. Give reversal its own demonstrated record before testing the
// contextual modifier itself.
const reversalReliability = { 'TESTASSET|reversal': { accuracy: 1, correct: 25, total: 25 } };
const rNoSentiment = findTech(mod.evaluateTechniques(bottomWithConfirm, 'crypto', reversalReliability, { marketContext: {} }), 'reversal');
const rExtremeFear = findTech(mod.evaluateTechniques(bottomWithConfirm, 'crypto', reversalReliability, { marketContext: { fearGreed: 15 } }), 'reversal');
const rExtremeGreedIrrelevantToBottom = findTech(mod.evaluateTechniques(bottomWithConfirm, 'crypto', reversalReliability, { marketContext: { fearGreed: 90 } }), 'reversal');
check('crypto: extreme fear boosts weight on a bottom call', rExtremeFear.w > rNoSentiment.w, `boosted=${rExtremeFear.w} base=${rNoSentiment.w}`);
check('crypto: extreme greed (misaligned) leaves weight at base for a bottom call', rExtremeGreedIrrelevantToBottom.w === rNoSentiment.w);

const stockBottom = baseMetric({ rsi: 35, rsiPrev: 28, rsiRecentMin: 25, rsiRecentMax: 60, structure: 1 });
const rStockNoVix = findTech(mod.evaluateTechniques(stockBottom, 'stock', reversalReliability, { marketContext: {} }), 'reversal');
const rStockHighVix = findTech(mod.evaluateTechniques(stockBottom, 'stock', reversalReliability, { marketContext: { vixRangePos: 0.85 } }), 'reversal');
check('stock: elevated VIX boosts weight on a bottom call', rStockHighVix.w > rStockNoVix.w, `boosted=${rStockHighVix.w} base=${rStockNoVix.w}`);

console.log('\n== combo reinforcement: proven agreeing pairs get only a modest extra lift ==');
const comboMetric = baseMetric({ symbol: 'PAIR', chgShort: 2, chg24h: 3, chg7d: 5, rsi: 50, rsiPrev: 45 });
const comboTechniqueReliability = {
  'PAIR|momentum': { accuracy: 1, correct: 25, total: 25 },
  'PAIR|rsi': { accuracy: 1, correct: 25, total: 25 }
};
const comboBaseline = mod.evaluateTechniques(comboMetric, 'crypto', comboTechniqueReliability);
const comboBoosted = mod.evaluateTechniques(comboMetric, 'crypto', comboTechniqueReliability, {
  comboReliability: { 'PAIR|momentum|rsi': { correct: 18, total: 20, accuracy: 0.9 } }
});
check('a proven same-direction pair slightly boosts the participating techniques, not the whole model indiscriminately', findTech(comboBoosted, 'momentum').w > findTech(comboBaseline, 'momentum').w && findTech(comboBoosted, 'rsi').w > findTech(comboBaseline, 'rsi').w);
check('the pair boost stays modest (capped well below a full extra technique)', findTech(comboBoosted, 'momentum').w < findTech(comboBaseline, 'momentum').w * 1.2, `${findTech(comboBaseline, 'momentum').w} -> ${findTech(comboBoosted, 'momentum').w}`);

console.log('\n== expected timeframe: leading/lagging classification + horizon estimation ==');
const allTechniqueIds = new Set([
  ...mod.evaluateTechniques(baseMetric({ trending: true }), 'crypto').map(t => t.id),
  ...mod.evaluateTechniques(baseMetric({}), 'stock').map(t => t.id)
]);
const missingMeta = [...allTechniqueIds].filter(id => !mod.TECHNIQUE_META[id] || typeof mod.TECHNIQUE_META[id].leading !== 'boolean' || typeof mod.TECHNIQUE_META[id].horizonDays !== 'number');
check('every technique evaluateTechniques() can emit has a complete TECHNIQUE_META entry', missingMeta.length === 0, `missing=${JSON.stringify(missingMeta)}`);

check('horizonLabel buckets: 1 day / few days / a week / weeks', mod.horizonLabel(1) === '~1 day' && mod.horizonLabel(2.5) === '1-3 days' && mod.horizonLabel(5) === '3-6 days' && mod.horizonLabel(8) === '~1 week' && mod.horizonLabel(15) === '1-3 weeks' && mod.horizonLabel(25) === '3+ weeks');

const noHorizonData = mod.confluence(bottomWithConfirm, 'crypto');
check('no reliability-by-horizon data: withholds timeframe instead of turning methodology metadata into a prediction', noHorizonData.longHorizon === null, JSON.stringify(noHorizonData.longHorizon));

const symbol = bottomWithConfirm.symbol;
const activeBullIds = mod.evaluateTechniques(bottomWithConfirm, 'crypto').filter(t => t.dir === 1).map(t => t.id);
const provenActiveReliability = Object.fromEntries(activeBullIds.map(id => [`${symbol}|${id}`, { accuracy: 1, correct: 25, total: 25 }]));
const strongAt24h = {
  24: Object.fromEntries(activeBullIds.map(id => [`crypto|${symbol}|${id}|1`, { correct: 25, total: 25 }])),
  168: {}
};
const historicalShort = mod.confluence(bottomWithConfirm, 'crypto', provenActiveReliability, { reliabilityByHorizon: strongAt24h });
check('this asset\'s proven 24h techniques and no usable 168h data: picks the historical 1-day window', historicalShort.longHorizon && historicalShort.longHorizon.basis === 'historical' && historicalShort.longHorizon.label === mod.horizonLabel(1), JSON.stringify(historicalShort.longHorizon));

const strongAt168h = {
  24: {},
  168: Object.fromEntries(activeBullIds.map(id => [`crypto|${symbol}|${id}|1`, { correct: 25, total: 25 }]))
};
const historicalLong = mod.confluence(bottomWithConfirm, 'crypto', provenActiveReliability, { reliabilityByHorizon: strongAt168h });
check('this asset\'s proven 7d techniques and no usable 24h data: picks the historical ~1-week window', historicalLong.longHorizon && historicalLong.longHorizon.basis === 'historical' && historicalLong.longHorizon.label === mod.horizonLabel(7), JSON.stringify(historicalLong.longHorizon));

const belowSampleThreshold = {
  24: Object.fromEntries(activeBullIds.map(id => [`crypto|${symbol}|${id}|1`, { correct: 4, total: 5 }])),
  168: {}
};
const historicalTooFewSamples = mod.confluence(bottomWithConfirm, 'crypto', provenActiveReliability, { reliabilityByHorizon: belowSampleThreshold });
check('below MIN_RELIABILITY_SAMPLES at both horizons: withholds timeframe rather than overfitting or falling back', historicalTooFewSamples.longHorizon === null, JSON.stringify(historicalTooFewSamples.longHorizon));

// Regression test for a real bug found live: several techniques voting on
// the same asset in the same hour are correlated (marked right/wrong
// together, off the same underlying price move) — summing their
// individually-thin counts must NOT be allowed to masquerade as one
// confident sample. Reproduces the exact shape seen in production (3
// active techniques at 13 matured outcomes each, well under the 20
// threshold individually, summing past it).
check('at least 2 active techniques exist to make this regression test meaningful', activeBullIds.length >= 2, `activeBullIds=${JSON.stringify(activeBullIds)}`);
const correlatedThinSamples = {
  24: Object.fromEntries(activeBullIds.map(id => [`crypto|${symbol}|${id}|1`, { correct: 5, total: 13 }])), // 13 < 20 each, but sums past 20 with 2+ techniques
  168: {}
};
const notFooledByCorrelatedSamples = mod.confluence(bottomWithConfirm, 'crypto', provenActiveReliability, { reliabilityByHorizon: correlatedThinSamples });
check('several techniques each below threshold: does not sum to false confidence and withholds the timeframe', notFooledByCorrelatedSamples.longHorizon === null, JSON.stringify(notFooledByCorrelatedSamples.longHorizon));

check('horizonEstimate returns null when nothing voted that direction', mod.horizonEstimate([{ id: 'rsi', w: 1, dir: 1 }], -1, 'X', undefined) === null);

console.log('\n== realizedVolPct: real volatility from real price history ==');
check('too short a series: returns null rather than a noisy number', mod.realizedVolPct([100, 101, 99]) === null);
const flatline = Array.from({ length: 40 }, () => 100);
check('a flat (zero-volatility) series returns ~0, not null or NaN', mod.realizedVolPct(flatline) === 0);
const stepSeries = Array.from({ length: 40 }, (_, i) => i % 2 === 0 ? 100 : 102); // alternates +2%/-1.96%, a known, checkable volatility
const stepVol = mod.realizedVolPct(stepSeries);
check('an alternating series returns a real, sane volatility (not null, roughly a couple percent)', stepVol != null && stepVol > 1 && stepVol < 3, `vol=${stepVol}`);

console.log('\n== bestVolLookback: which trailing window best calibrates this asset\'s own volatility ==');
// Seeded PRNG (mulberry32) + Box-Muller, so these fixtures are reproducible
// without relying on Math.random — same discipline as every other
// synthetic-but-checkable fixture in this file, just needing a real
// distribution (not a deterministic alternating series) since calibration
// is a distributional question a deterministic step series can't test.
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussian(rand) {
  const u1 = Math.max(rand(), 1e-9), u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
function buildVolSeries(oldDays, newDays, oldVolPct, newVolPct, seed) {
  const rand = mulberry32(seed);
  const closes = [100];
  for (let i = 0; i < oldDays; i++) closes.push(closes[closes.length - 1] * (1 + gaussian(rand) * oldVolPct / 100));
  for (let i = 0; i < newDays; i++) closes.push(closes[closes.length - 1] * (1 + gaussian(rand) * newVolPct / 100));
  return closes;
}

check('too short a history: null, the fixed default lookback stays in effect', mod.bestVolLookback(Array.from({ length: 101 }, () => 100)) === null);
check('right at the sample-count boundary (138 days): still null', mod.bestVolLookback(buildVolSeries(0, 137, 1.0, 1.0, 1)) === null);
check('one day past the boundary (139 days): a real result, not null', mod.bestVolLookback(buildVolSeries(0, 138, 1.0, 1.0, 1)) !== null);
check('null closes: null, not a crash', mod.bestVolLookback(null) === null);

// A real, reproducible regime-shift fixture: 30 quiet days (0.2% daily
// vol) then 150 days at a much higher 5% — verified empirically before
// being written here (see the session notes on why mean-squared-
// standardized-residual replaced plain coverage: coverage-vs-68% was
// dominated by sampling noise at this sample size; MSSR-vs-1.0 wasn't).
const shifted = buildVolSeries(30, 150, 0.2, 5.0, 1);
const shiftedResult = mod.bestVolLookback(shifted);
check('a real regime-shift series picks one of the actual candidate lookbacks', shiftedResult && [10, 20, 30, 60, 90].includes(shiftedResult.lookback), JSON.stringify(shiftedResult));
check('the winning lookback calibrates close to the ideal (meanSqResidual near 1.0)', shiftedResult && Math.abs(shiftedResult.meanSqResidual - 1) < 0.3, JSON.stringify(shiftedResult));
check('enough samples backed the winning pick', shiftedResult && shiftedResult.samples >= 40, JSON.stringify(shiftedResult));
check('reproducible: identical input gives identical output', JSON.stringify(mod.bestVolLookback(buildVolSeries(30, 150, 0.2, 5.0, 1))) === JSON.stringify(shiftedResult));
check('this specific, checked-in-advance fixture picks the shortest candidate (fastest to adapt after the shift)', shiftedResult.lookback === 10, JSON.stringify(shiftedResult));

console.log('\n== topIndicator: which specific indicator this asset leans on ==');
check('no reliability data: null, not a guess', mod.topIndicator(undefined, 'BTC') === null);
check('a paused indicator is never named as the best one', mod.topIndicator({ 'BTC|yieldcurve': { correct: 95, total: 100 } }, 'BTC') === null && mod.topIndicator({ 'BTC|rsi': { correct: 95, total: 100 } }, 'BTC')?.id === 'rsi');
const multiTechReliability = {
  'BTC|rsi': { accuracy: 17 / 30, correct: 17, total: 30 },
  'BTC|divergence': { accuracy: 0.88, correct: 22, total: 25 },
  'BTC|macd': { accuracy: 1, correct: 5, total: 5 } // perfect but below MIN_RELIABILITY_SAMPLES — must not win
};
const best = mod.topIndicator(multiTechReliability, 'BTC');
check('picks the strongest statistically proven technique rather than a merely above-average one', best && best.id === 'divergence', JSON.stringify(best));
check('a perfect technique below the sample threshold is correctly excluded', best && best.id !== 'macd');

console.log('\n== predictedRange: a band from real volatility, never a point figure ==');
check('missing price/horizon/direction: returns null', mod.predictedRange(null, 3, 60, 1, undefined, 'X', 2) === null && mod.predictedRange(100, null, 60, 1, undefined, 'X', 2) === null && mod.predictedRange(100, 3, 60, 0, undefined, 'X', 2) === null);
check('no volatility data available at all (no learned stats, no fallback): returns null rather than fabricating a range', mod.predictedRange(100, 3, 60, 1, undefined, 'X', null) === null);

const weakScoreRange = mod.predictedRange(100, 3, 50, 1, undefined, 'BTC', 2);
check('score at/below 50 (no real conviction): band is symmetric around price, no directional assumption', weakScoreRange && Math.abs((100 - weakScoreRange.low) - (weakScoreRange.high - 100)) < 1e-9, JSON.stringify(weakScoreRange));

const strongScoreRangeUp = mod.predictedRange(100, 3, 95, 1, undefined, 'BTC', 2);
check('strong bullish score: band center shifts up, but low stays below price and high stays above (still a band, not a point)', strongScoreRangeUp.low < 100 && strongScoreRangeUp.high > 100 && (strongScoreRangeUp.high - 100) > (100 - strongScoreRangeUp.low), JSON.stringify(strongScoreRangeUp));

const strongScoreRangeDown = mod.predictedRange(100, 3, 95, -1, undefined, 'BTC', 2);
check('mirror case, strong bearish score: band center shifts down', strongScoreRangeDown.low < 100 && strongScoreRangeDown.high > 100 && (100 - strongScoreRangeDown.low) > (strongScoreRangeDown.high - 100), JSON.stringify(strongScoreRangeDown));

const methodologyRange = mod.predictedRange(100, 3, 60, 1, undefined, 'BTC', 2);
check('no learned move stats: falls back to methodology (volatility-derived) basis', methodologyRange.basis === 'methodology');

const learnedMoveStats = { 'BTC|24': { meanPct: 1, stdevPct: 5, n: 30 } };
const historicalRange = mod.predictedRange(100, 3, 60, 1, learnedMoveStats, 'BTC', 2);
check('enough of this asset\'s own realized-move history: uses the learned (historical) stdev instead of the generic fallback', historicalRange.basis === 'historical' && Math.abs((historicalRange.high - historicalRange.low) - 2 * 5) < 1e-6, JSON.stringify(historicalRange));

const thinMoveStats = { 'BTC|24': { meanPct: 1, stdevPct: 5, n: 4 } }; // below MIN_RELIABILITY_SAMPLES
const stillMethodology = mod.predictedRange(100, 3, 60, 1, thinMoveStats, 'BTC', 2);
check('learned move stats below sample threshold: still falls back to methodology, not overfit', stillMethodology.basis === 'methodology', JSON.stringify(stillMethodology));

console.log('\n== band calibration: one fixed window, one factor per class, learned only from the past ==');
// 2026-09-27 (docs/MODEL_OVERFITTING.md): the per-asset lookback choice was an
// overfit, so the band uses a fixed 90-day window times one class factor.
{
  let seed = 7;
  const rand = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return (seed + 0.5) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  const walk = (days, dailyPct) => { const c = [100]; for (let i = 1; i < days; i++) c.push(c[i - 1] * (1 + dailyPct / 100 * gauss())); return c; };
  const calm = walk(1000, 2);
  check('bandCalibrationSample: too short a history returns null rather than a factor from a handful of moves', mod.bandCalibrationSample(calm.slice(0, 60)) === null);
  const sample = mod.bandCalibrationSample(calm);
  check('one 7-day move a week over the last two years (104 of them), not every overlapping day', sample && sample.n === 104, JSON.stringify(sample));
  check('a walk whose daily volatility never changes scores about 1 (the band is as wide as the moves that followed)', sample && sample.sumZ2 / sample.n > 0.6 && sample.sumZ2 / sample.n < 1.5, JSON.stringify(sample));
  const reshuffled = calm.slice();
  for (let i = calm.length - 6; i < calm.length - 1; i++) reshuffled[i] = calm[i] * (i % 2 ? 1.8 : 0.4);
  const reshuffledSample = mod.bandCalibrationSample(reshuffled);
  check('no look-ahead: rewriting the days inside the last week (its end kept) changes nothing, so no volatility read used them', reshuffledSample && reshuffledSample.n === sample.n && Math.abs(reshuffledSample.sumZ2 - sample.sumZ2) < 1e-9, JSON.stringify({ sample, reshuffledSample }));
  const jumped = calm.slice(); jumped[jumped.length - 1] *= 11;
  const jumpedSample = mod.bandCalibrationSample(jumped);
  const added = jumpedSample.sumZ2 - sample.sumZ2;
  check('one wild week counts as at most 50 ordinary ones, so a data glitch cannot set the whole class factor', added > 40 && added <= 50, String(added));

  // 2026-09-28 (docs/CLASSIC_MODELS.md): widths are set by coverage, not
  // variance. The class factor is the 68th percentile of pooled |z|.
  const zs = (from, to, count) => Array.from({ length: count }, (_, i) => from + (to - from) * i / (count - 1));
  const thin = [{ bandVol90: 2, bandCal: { sumZ2: 400, n: 250, absZ: zs(0, 1, 250), typical: { 1: zs(0, 2, 300), 7: [] } } },
                { bandVol90: 3, bandCal: { sumZ2: 300, n: 249, absZ: zs(0, 1, 249), typical: { 1: [], 7: [] } } }];
  const thinResult = mod.applyBandCalibration(thin);
  check('applyBandCalibration: under 500 pooled moves keeps factor 1 (the plain 90-day window) and no historical multiplier, rather than guessing',
    thinResult.factor === 1 && thinResult.samples === 499 && thin[0].bandVolPct === 2 && thin[1].bandVolPct === 3
      && thinResult.historical.multiplier[24] === null && thinResult.historical.multiplier[168] === null, JSON.stringify({ thinResult, thin }));
  const pooledMetrics = [
    { bandVol90: 2, bandCal: { sumZ2: 400, n: 300, absZ: zs(0, 1, 300), typical: { 1: zs(0, 2, 300), 7: zs(0, 2, 300) } } },
    { bandVol90: 4, bandCal: { sumZ2: 320, n: 300, absZ: zs(1, 2, 300), typical: { 1: zs(0, 2, 300), 7: zs(0, 3, 300) } } },
    { bandVol90: null, bandCal: null },
    null
  ];
  const pooledResult = mod.applyBandCalibration(pooledMetrics);
  const pooledZ = [...zs(0, 1, 300), ...zs(1, 2, 300)];
  const within = pooledZ.filter((z) => z <= pooledResult.factor).length / pooledZ.length;
  check('pools the whole class into ONE width: the one that contains 68% of its standardized moves, not one per asset',
    Math.abs(within - 0.68) <= 1 / 600 && pooledResult.samples === 600 && pooledResult.lookbackDays === 90 && pooledResult.coverage === 0.68
      && Math.abs(pooledResult.varianceFactor - 1.2) < 1e-12, JSON.stringify(pooledResult));
  check('each band volatility is its 90-day volatility x that coverage factor', Math.abs(pooledMetrics[0].bandVolPct - 2 * pooledResult.factor) < 1e-12 && Math.abs(pooledMetrics[1].bandVolPct - 4 * pooledResult.factor) < 1e-12);
  const k24 = pooledResult.historical.multiplier[24], k168 = pooledResult.historical.multiplier[168];
  check('the historical band gets one multiplier per horizon: the 68th percentile of |move| / mean |move|, set on every metric',
    Math.abs([...zs(0, 2, 300), ...zs(0, 2, 300)].filter((v) => v <= k24).length / 600 - 0.68) <= 1 / 600
      && k168 > k24 && pooledMetrics[0].bandHistK[24] === k24 && pooledMetrics[1].bandHistK[168] === k168, JSON.stringify(pooledResult.historical));
  check('an asset without 90 days of history gets no band volatility (its band falls back to volPct)', pooledMetrics[2].bandVolPct === null);
  check('the per-asset tallies are dropped once pooled, so they never ship in the payload', pooledMetrics.every(m => !m || !Object.hasOwn(m, 'bandCal')));
  const rangeCalls = workerSource.split('\n').filter(line => line.includes('predictedRange(') && !line.includes('function predictedRange'));
  check('every range the engine builds, logged or shown, reads the calibrated band volatility first and the class multipliers',
    rangeCalls.length >= 3 && rangeCalls.every(line => /bandVolPct \?\? (x\.)?m\.volPct, (x\.)?m\.bandHistK\)/.test(line)), rangeCalls.join('\n'));
  // Fat tails are why a +-1 sd band over-covers: the same volatility, drawn
  // from a fat-tailed walk, needs a narrower band to contain 68%.
  const t3 = () => { const z = gauss(); let c = 0; for (let i = 0; i < 3; i++) { const g = gauss(); c += g * g; } return z / Math.sqrt(c / 3); };
  const walkWith = (days, pct, draw) => { const c = [100]; for (let i = 1; i < days; i++) c.push(c[i - 1] * (1 + pct / 100 * draw())); return c; };
  const classOf = (draw, pct) => mod.applyBandCalibration(Array.from({ length: 6 }, () => {
    const c = walkWith(1000, pct, draw); return { bandVol90: mod.realizedVolPct(c, 90), bandCal: mod.bandCalibrationSample(c) };
  }));
  const normalClass = classOf(gauss, 2), fatClass = classOf(t3, 2 / Math.sqrt(3));
  check('a normal walk: the 1-day multiplier matches the textbook 68% / mean-|move| ratio (0.994 / 0.798 = 1.246)',
    Math.abs(normalClass.historical.multiplier[24] - 1.2456) < 0.03, JSON.stringify(normalClass.historical));
  check('a fat-tailed walk (t, 3 df) gets a narrower band for the same volatility, both on the volatility band and the historical one',
    fatClass.factor < normalClass.factor && fatClass.historical.multiplier[24] < normalClass.historical.multiplier[24] - 0.1,
    JSON.stringify({ normal: normalClass.factor, fat: fatClass.factor, kn: normalClass.historical.multiplier[24], kf: fatClass.historical.multiplier[24] }));
  const typicalStats = { 'BTC|24': { meanPct: 1, stdevPct: 5, meanAbsPct: 3, n: 30 } };
  const byTypical = mod.predictedRange(100, 1, 50, 1, typicalStats, 'BTC', 2, { 24: 1.1, 168: 1.2 });
  const bySd = mod.predictedRange(100, 1, 50, 1, typicalStats, 'BTC', 2, null);
  check('the historical band is the asset\'s mean |move| x its class multiplier when both exist, and its sd when not',
    byTypical.basis === 'historical' && Math.abs((byTypical.high - byTypical.low) - 2 * 3 * 1.1) < 1e-9
      && bySd.basis === 'historical' && Math.abs((bySd.high - bySd.low) - 2 * 5) < 1e-9, JSON.stringify({ byTypical, bySd }));
}

console.log('\n== range + topIndicator flow through buildPayload end-to-end ==');
check('every ranked row carries a range field (object or null, never a crash)', built.crypto.breakout.concat(built.crypto.breakdown, built.stocks.breakout, built.stocks.breakdown).every(r => 'range' in r));
check('the payload reports each class band factor and how many past moves set it', ['crypto', 'stock'].every(k => built.bandCalibration && built.bandCalibration[k] && built.bandCalibration[k].factor > 0 && Number.isInteger(built.bandCalibration[k].samples) && built.bandCalibration[k].lookbackDays === 90), JSON.stringify(built.bandCalibration));
check('a class with too few past moves keeps factor 1', ['crypto', 'stock'].every(k => built.bandCalibration[k].samples >= 500 || built.bandCalibration[k].factor === 1), JSON.stringify(built.bandCalibration));
check('no board row carries the internal band tallies or per-asset widths', ['"bandCal"', '"bandHistK"', '"bandVol90"', '"bandVolPct"'].every((k) => !JSON.stringify(built).includes(k)));
check('the payload reports each class\'s historical multipliers and how many moves set them', ['crypto', 'stock'].every((k) => built.bandCalibration[k].historical
  && Object.hasOwn(built.bandCalibration[k].historical.multiplier, '24') && Number.isInteger(built.bandCalibration[k].historical.samples[168])), JSON.stringify(built.bandCalibration));
check('every ranked row carries a topIndicator field (object or null)', built.crypto.breakout.concat(built.crypto.breakdown, built.stocks.breakout, built.stocks.breakdown).every(r => 'topIndicator' in r));

console.log('\n== dwellAtExtreme: how long, not just whether, an asset sits at an extreme ==');
check('too short a series: returns null', mod.dwellAtExtreme([1, 2, 3]) === null);
const declineToLow = Array.from({ length: 30 }, (_, i) => 100 - i); // 100 down to 71
const dwellAtLow = [...declineToLow, ...Array.from({ length: 8 }, () => 71.5)];
const lowResult = mod.dwellAtExtreme(dwellAtLow, 252, 5);
check('sitting near the low for a stretch: dir=-1 with a real day count (includes the decline\'s own tail inside the band, not just the flat part)', lowResult.dir === -1 && lowResult.days > 8, JSON.stringify(lowResult));
const midRange = [...declineToLow, ...Array.from({ length: 8 }, (_, i) => 85 + i * 0.1)]; // recovers away from the low, stays mid-range
check('back in the middle of the range: dir=0, no dwell claimed', mod.dwellAtExtreme(midRange, 252, 5).dir === 0);
const declineToHigh = declineToLow.slice().reverse(); // 71 up to 100
const dwellAtHigh = [...declineToHigh, ...Array.from({ length: 6 }, () => 99.5)];
check('mirror case, sitting near the high: dir=1', mod.dwellAtExtreme(dwellAtHigh, 252, 5).dir === 1);

console.log('\n== correlationWithBenchmark: real correlation, not a guess ==');
check('insufficient data: returns null', mod.correlationWithBenchmark([1, 2], [1, 2], 30) === null);
const wave = Array.from({ length: 40 }, (_, i) => 100 + Math.sin(i / 3) * 5 + i * 0.3);
check('a series correlated with itself: ~1.0', Math.abs(mod.correlationWithBenchmark(wave, wave, 30) - 1) < 1e-6);
const inverseWave = wave.map(v => 200 - v);
check('an inverted series: strongly negative correlation', mod.correlationWithBenchmark(wave, inverseWave, 30) < -0.9);

console.log('\n== barsRowsToReturnsBySymbol: skips implausible single-day returns as data artifacts ==');
const brRowsClean = [
  { symbol: 'AAA', date: '2026-01-01', close: 100 },
  { symbol: 'AAA', date: '2026-01-02', close: 105 },
  { symbol: 'AAA', date: '2026-01-03', close: 103 }
];
const brReturnsClean = barsRowsToReturnsBySymbol(brRowsClean);
check('a normal day-to-day move is kept', Object.keys(brReturnsClean.AAA).length === 2, JSON.stringify(brReturnsClean));

// Mirrors the real UNI-USD pattern found live in production: a stuck
// near-zero price for a stretch, then a jump to a real-ish price — the
// implied "return" (+1,573,986% in the real case) is a Yahoo data
// artifact, not a real move, and should be dropped rather than distort
// anything compounded from it (sector composites) or correlated against
// it (computeLeadLag).
const brRowsGlitch = [
  { symbol: 'UNI', date: '2022-10-19', close: 0.000038 },
  { symbol: 'UNI', date: '2022-10-20', close: 0.000038 },
  { symbol: 'UNI', date: '2022-10-21', close: 0.598 },   // implied +1,573,886% — a glitch, not a move
  { symbol: 'UNI', date: '2022-10-22', close: 0.396 }    // a normal, plausible day from here on
];
const brReturnsGlitch = barsRowsToReturnsBySymbol(brRowsGlitch);
check('the implausible glitch day is dropped entirely (missing, not a fabricated capped value)', !('2022-10-21' in brReturnsGlitch.UNI), JSON.stringify(brReturnsGlitch));
check('the normal days on either side of the glitch are unaffected', ('2022-10-20' in brReturnsGlitch.UNI) && ('2022-10-22' in brReturnsGlitch.UNI), JSON.stringify(brReturnsGlitch));

const brRowsExactlyAtBar = [
  { symbol: 'BBB', date: '2026-01-01', close: 100 },
  { symbol: 'BBB', date: '2026-01-02', close: 2100 } // exactly +2000%, at the bar, not over it
];
check('a return exactly at the threshold is kept (strictly-greater-than, not off-by-one)', '2026-01-02' in barsRowsToReturnsBySymbol(brRowsExactlyAtBar).BBB);

const brRowsJustOverBar = [
  { symbol: 'CCC', date: '2026-01-01', close: 100 },
  { symbol: 'CCC', date: '2026-01-02', close: 2100.01 } // just over +2000%
];
check('a return just over the threshold is dropped', !('2026-01-02' in barsRowsToReturnsBySymbol(brRowsJustOverBar).CCC));

// Percentage returns are inherently asymmetric: floored at -100% (a price
// can't go negative) but unbounded above — so this filter is necessarily
// upside-focused. A crash INTO a fake-near-zero regime shows up as a
// bounded ~-100% return (undesirable noise in a composite mean, but not
// the unbounded compounding blow-up the upside case causes), while the
// jump back OUT of one is what actually needs catching, and is.
const brRowsNearTotalCrash = [
  { symbol: 'DDD', date: '2026-01-01', close: 100 },
  { symbol: 'DDD', date: '2026-01-02', close: 0.01 } // -99.99%, a real (if extreme) crash, still well short of the -100% floor
];
check('a near-total crash is still nowhere near the implausibility bar (returns are floored at -100%, never past it)', '2026-01-02' in barsRowsToReturnsBySymbol(brRowsNearTotalCrash).DDD);

console.log('\n== laggedCorrelation + nDayReturnFromBars: the cross-asset lead/lag primitives ==');
check('pearsonCorr: too few overlapping points returns null', mod.pearsonCorr([1, 2, 3], [1, 2, 3]) === null);
// Build a synthetic leader whose return at date D perfectly predicts a
// follower's return two days later (date D+2) — a real, unambiguous lag-2
// relationship, not noise, to confirm laggedCorrelation actually finds the
// right lag rather than just running without erroring.
const llDates = Array.from({ length: 200 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
const leaderReturnsFixture = {}, followerReturnsFixture = {};
for (let i = 0; i < llDates.length; i++) {
  const r = Math.sin(i / 5) * 3 + (i % 7 === 0 ? 2 : -0.5); // some real, non-degenerate pattern
  leaderReturnsFixture[llDates[i]] = r;
  if (i + 2 < llDates.length) followerReturnsFixture[llDates[i + 2]] = r; // follower echoes the leader, 2 days later
}
const lagResultRight = mod.laggedCorrelation(leaderReturnsFixture, followerReturnsFixture, 2);
const lagResultWrong = mod.laggedCorrelation(leaderReturnsFixture, followerReturnsFixture, 5);
check('finds a near-perfect correlation at the true lag (2 days)', lagResultRight && lagResultRight.corr > 0.99, JSON.stringify(lagResultRight));
check('a wrong lag on the same data does not show the same strength', lagResultWrong && Math.abs(lagResultWrong.corr) < Math.abs(lagResultRight.corr));
check('no date overlap at all: returns null', mod.laggedCorrelation({ '2026-01-01': 1 }, { '2099-01-01': 1 }, 1) === null);

const recentBars = [
  { date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 102 },
  { date: '2026-01-03', close: 101 }, { date: '2026-01-04', close: 105 }
];
check('nDayReturnFromBars: 3-day return computed correctly', Math.abs(mod.nDayReturnFromBars(recentBars, 3) - 5) < 1e-9, mod.nDayReturnFromBars(recentBars, 3));
check('nDayReturnFromBars: not enough bars for the requested lag returns null', mod.nDayReturnFromBars(recentBars, 10) === null);

console.log('\n== leadlag technique: only votes when a proven leader actually moved ==');
const llSignalsFixture = { TESTASSET: [{ leaderSymbol: 'BTC', lagDays: 3, corr: 0.7, samples: 200 }, { leaderSymbol: 'ETH', lagDays: 2, corr: -0.9, samples: 200 }] };
const llReturnsBtcUp = { BTC: [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 110 }] }; // BTC +10% over 3d
const llTechFires = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { leadLagSignals: llSignalsFixture, leaderReturns: llReturnsBtcUp }), 'leadlag');
check('registered leader moved meaningfully: fires in the implied direction (positive corr, leader up -> bullish)', llTechFires.dir === 1, JSON.stringify(llTechFires));

const llReturnsFlat = { BTC: [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 100.2 }] }; // flat
const llTechFlat = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { leadLagSignals: llSignalsFixture, leaderReturns: llReturnsFlat }), 'leadlag');
check('registered leader but it did not move meaningfully: neutral, not fabricated', llTechFlat.dir === 0, JSON.stringify(llTechFlat));

const llTechNoSignals = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, {}), 'leadlag');
check('no lead/lag signals loaded at all: abstains (null)', llTechNoSignals.dir === null);

const llSignalsStronger = { TESTASSET: [{ leaderSymbol: 'BTC', lagDays: 3, corr: 0.3, samples: 200 }, { leaderSymbol: 'ETH', lagDays: 3, corr: -0.9, samples: 200 }] };
const fourBarsUp = [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 110 }]; // +10% over the 3-day lag
const llReturnsBoth = {
  BTC: fourBarsUp, // +10%, weak corr leader (0.3)
  ETH: fourBarsUp  // +10%, strong corr leader (-0.9)
};
const llTechPicksStrongest = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { leadLagSignals: llSignalsStronger, leaderReturns: llReturnsBoth }), 'leadlag');
check('with two qualifying leaders, follows the stronger-correlation one (ETH, negative corr -> bearish) not just the first', llTechPicksStrongest.dir === -1, JSON.stringify(llTechPicksStrongest));

const llSignalsSector = { TESTASSET: [{ leaderSymbol: 'SECTOR:DeFi', lagDays: 2, corr: 0.8, samples: 200 }] };
const llReturnsSector = { 'SECTOR:DeFi': fourBarsUp };
const llTechSectorLeader = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { leadLagSignals: llSignalsSector, leaderReturns: llReturnsSector }), 'leadlag');
check('a SECTOR:<name> pseudo-symbol works as a registered leader with zero special-casing', llTechSectorLeader.dir === 1, JSON.stringify(llTechSectorLeader));
check('the displayed note prettifies the SECTOR: prefix rather than showing the raw pseudo-symbol', llTechSectorLeader.note.startsWith('the DeFi sector moved'), llTechSectorLeader.note);

console.log('\n== mapCategoriesToSectors: curated CoinGecko-category -> broad sector bucket ==');
check('no categories at all: empty array, not an error', JSON.stringify(mod.mapCategoriesToSectors(null)) === '[]');
check('empty categories array: empty array', JSON.stringify(mod.mapCategoriesToSectors([])) === '[]');
check('a pure L1 (Ethereum-like): maps to L1 only', JSON.stringify(mod.mapCategoriesToSectors(['Smart Contract Platform', 'Layer 1 (L1)', 'Ethereum Ecosystem'])) === '["L1"]');
check('an L2 (Arbitrum-like) with Governance too: maps to both, in bucket-declaration order', JSON.stringify(mod.mapCategoriesToSectors(['Smart Contract Platform', 'Layer 2 (L2)', 'Governance'])) === '["L1","L2","Governance"]');
check('a DeFi+Governance token (Uniswap-like): real multi-membership, not a bug', JSON.stringify(mod.mapCategoriesToSectors(['Decentralized Exchange (DEX)', 'Decentralized Finance (DeFi)', 'Governance'])) === '["DeFi","Governance"]');
check('irrelevant ecosystem/portfolio noise with no whitelisted tag: empty array', JSON.stringify(mod.mapCategoriesToSectors(['FTX Holdings', 'Made in USA', 'Coinbase 50 Index'])) === '[]');
check('a meme coin (Dogecoin-like): Meme, plus L1 since it also carries Smart Contract Platform', JSON.stringify(mod.mapCategoriesToSectors(['Smart Contract Platform', 'Meme', 'Dog-Themed'])) === '["L1","Meme"]');

console.log('\n== computeSectorCompositeSeries: simple-mean daily return, compounded into a start-at-100 index ==');
const sectorReturnsBySymbol = {
  AAA: { '2026-01-01': 10, '2026-01-02': -5 },  // +10%, then -5%
  BBB: { '2026-01-01': 2, '2026-01-02': 1 },    // +2%, then +1%
  CCC: { '2026-01-01': 0, '2026-01-02': 4 }     // 0%, then +4%
};
const compositeThree = mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { TestSector: ['AAA', 'BBB', 'CCC'] });
const day1MeanRet = (10 + 2 + 0) / 3; // 4
const day2MeanRet = (-5 + 1 + 4) / 3; // 0
check('day 1 close compounds the simple mean of all three members\' returns off a base of 100', Math.abs(compositeThree.TestSector[0].close - 100 * (1 + day1MeanRet / 100)) < 1e-9, JSON.stringify(compositeThree.TestSector));
check('day 2 close compounds onto day 1\'s close, not back to 100', Math.abs(compositeThree.TestSector[1].close - 100 * (1 + day1MeanRet / 100) * (1 + day2MeanRet / 100)) < 1e-9, JSON.stringify(compositeThree.TestSector));

const compositeTwoMembers = mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { TooSmall: ['AAA', 'BBB'] });
check('below the minimum-constituent bar (default 3): sector omitted entirely, not computed from 2', compositeTwoMembers.TooSmall === undefined, JSON.stringify(compositeTwoMembers));

const compositeCustomMin = mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { TooSmall: ['AAA', 'BBB'] }, 2);
check('a lower explicit minConstituents allows a 2-member composite', Array.isArray(compositeCustomMin.TooSmall) && compositeCustomMin.TooSmall.length === 2, JSON.stringify(compositeCustomMin));

const sectorReturnsPartial = {
  AAA: { '2026-01-01': 10, '2026-01-02': -5 },
  BBB: { '2026-01-01': 2 },                      // no 2026-01-02 data for BBB
  CCC: { '2026-01-01': 0, '2026-01-02': 4 }
};
const compositePartial = mod.computeSectorCompositeSeries(sectorReturnsPartial, { PartialSector: ['AAA', 'BBB', 'CCC'] });
const day2MeanPartial = (-5 + 4) / 2; // only AAA + CCC have a 2026-01-02 return
check('a date where only some members have data still gets a composite point, averaged over whoever reported', Math.abs(compositePartial.PartialSector[1].close - 100 * (1 + day1MeanRet / 100) * (1 + day2MeanPartial / 100)) < 1e-9, JSON.stringify(compositePartial.PartialSector));

check('a symbol with no return data at all (never in returnsBySymbol) is simply not counted toward the constituent minimum', mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { GhostSector: ['AAA', 'BBB', 'ZZZ'] }).GhostSector === undefined, 'ZZZ has no entry in returnsBySymbol, so only 2 real members qualify');

console.log('\n== computeSectorCompositeSeries with a seed: daily recompute appends, it does not redo full history ==');
const seedAtDay1 = { TestSector: { date: '2026-01-01', close: 104 } }; // matches day 1's real close from the unseeded run above
const compositeSeeded = mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { TestSector: ['AAA', 'BBB', 'CCC'] }, 3, seedAtDay1);
check('with a seed at day 1, only day 2 (strictly after the seed date) is returned, not day 1 again', compositeSeeded.TestSector.length === 1 && compositeSeeded.TestSector[0].date === '2026-01-02', JSON.stringify(compositeSeeded.TestSector));
check('the appended day continues compounding from the seed close, not from 100', Math.abs(compositeSeeded.TestSector[0].close - 104 * (1 + day2MeanRet / 100)) < 1e-9, JSON.stringify(compositeSeeded.TestSector));

const seedAtLatestDate = { TestSector: { date: '2026-01-02', close: 104 } };
const compositeFullyCaughtUp = mod.computeSectorCompositeSeries(sectorReturnsBySymbol, { TestSector: ['AAA', 'BBB', 'CCC'] }, 3, seedAtLatestDate);
check('a sector already caught up through the latest available date: empty series, not an error', JSON.stringify(compositeFullyCaughtUp.TestSector) === '[]', JSON.stringify(compositeFullyCaughtUp));

console.log('\n== computeSpreadSeries: direct level subtraction (e.g. UST10Y - UST2Y), no compounding ==');
const spreadClosesA = { '2026-01-01': 4.66, '2026-01-02': 4.70, '2026-01-03': 4.68 };
const spreadClosesB = { '2026-01-01': 4.17, '2026-01-02': 4.20 }; // no 2026-01-03 yet
const enoughOverlapA = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`2026-02-${String(i + 1).padStart(2, '0')}`, 5]));
const enoughOverlapB = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`2026-02-${String(i + 1).padStart(2, '0')}`, 4]));
check('below the default minPoints (30): empty, not a noisy 2-3-point "spread"', JSON.stringify(mod.computeSpreadSeries(spreadClosesA, spreadClosesB)) === '[]', JSON.stringify(mod.computeSpreadSeries(spreadClosesA, spreadClosesB)));
const spreadEnough = mod.computeSpreadSeries(enoughOverlapA, enoughOverlapB, 30);
check('once minPoints is cleared, computes a real point per overlapping date', spreadEnough.length === 35 && spreadEnough.every((p) => Math.abs(p.close - 1) < 1e-9), JSON.stringify(spreadEnough.slice(0, 3)));
check('a lower explicit minPoints allows a thin overlap through', mod.computeSpreadSeries(spreadClosesA, spreadClosesB, 2).length === 2);
check('dates present in only one series are excluded, not treated as a zero', mod.computeSpreadSeries(spreadClosesA, spreadClosesB, 2).every((p) => p.date !== '2026-01-03'));
check('the spread is A - B (UST10Y - UST2Y convention: positive = normal curve, negative = inverted)', mod.computeSpreadSeries(spreadClosesA, spreadClosesB, 2)[0].close === spreadClosesA['2026-01-01'] - spreadClosesB['2026-01-01']);
check('sorted by date ascending', JSON.stringify(mod.computeSpreadSeries(spreadClosesA, spreadClosesB, 2).map((p) => p.date)) === JSON.stringify(['2026-01-01', '2026-01-02']));

console.log('\n== matchProtocolsToUniverse: conservative gecko_id-only matching (never fuzzy) ==');
const tvlUniverse = [
  { id: 'aave', symbol: 'AAVE', name: 'Aave' },
  { id: 'uniswap', symbol: 'UNI', name: 'Uniswap' }
];
const tvlProtocols = [
  { slug: 'aave-v3', geckoId: 'aave', name: 'Aave V3' },
  { slug: 'some-other-protocol', geckoId: 'not-in-our-universe', name: 'Some Other Protocol' },
  { slug: 'no-gecko-id-protocol', geckoId: null, name: 'CEX With No Token' }
];
const tvlMatched = matchProtocolsToUniverse(tvlProtocols, tvlUniverse);
check('a real gecko_id match resolves to OUR symbol, not DeFiLlama\'s own name/slug', tvlMatched.length === 1 && tvlMatched[0].symbol === 'AAVE' && tvlMatched[0].slug === 'aave-v3', JSON.stringify(tvlMatched));
check('a gecko_id not in our tracked universe is dropped entirely, not left with a null symbol', tvlMatched.every((p) => p.geckoId !== 'not-in-our-universe'));
check('a protocol with no gecko_id at all (common for CEXs) is dropped, never fuzzy-matched by name', tvlMatched.every((p) => p.geckoId !== null));
check('an empty protocol list: empty result, not an error', matchProtocolsToUniverse([], tvlUniverse).length === 0);

console.log('\n== tvltrend technique: TVL momentum paired with price direction, never fires alone ==');
const tvlBarsUp = [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 100 }, { date: '2026-01-05', close: 100 }, { date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 100 }, { date: '2026-01-08', close: 120 }]; // +20% over 7d
const tvlBarsDown = [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 100 }, { date: '2026-01-05', close: 100 }, { date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 100 }, { date: '2026-01-08', close: 80 }]; // -20% over 7d
const tvlBarsFlat = [{ date: '2026-01-01', close: 100 }, { date: '2026-01-02', close: 100 }, { date: '2026-01-03', close: 100 }, { date: '2026-01-04', close: 100 }, { date: '2026-01-05', close: 100 }, { date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 100 }, { date: '2026-01-08', close: 105 }]; // +5%, below the 15% bar

const tvlTechConfirmed = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE', chg7d: 10 }), 'crypto', undefined, { tvlSeries: { AAVE: tvlBarsUp } }), 'tvltrend');
check('TVL up 20% over 7d + price already up: fires bullish', tvlTechConfirmed.dir === 1, JSON.stringify(tvlTechConfirmed));

const tvlTechNoConfirm = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE', chg7d: -5 }), 'crypto', undefined, { tvlSeries: { AAVE: tvlBarsUp } }), 'tvltrend');
check('TVL up 20% but price is actually down: does not fire (TVL alone does not prove causation)', tvlTechNoConfirm.dir === 0, JSON.stringify(tvlTechNoConfirm));

const tvlTechBearish = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE', chg7d: -10 }), 'crypto', undefined, { tvlSeries: { AAVE: tvlBarsDown } }), 'tvltrend');
check('TVL down 20% + price already down: fires bearish', tvlTechBearish.dir === -1, JSON.stringify(tvlTechBearish));

const tvlTechBelowBar = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE', chg7d: 10 }), 'crypto', undefined, { tvlSeries: { AAVE: tvlBarsFlat } }), 'tvltrend');
check('TVL move below the 15% bar: neutral, not fabricated into a direction', tvlTechBelowBar.dir === 0, JSON.stringify(tvlTechBelowBar));

const tvlTechNoMatch = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'SOMEOTHERCOIN' }), 'crypto', undefined, { tvlSeries: { AAVE: tvlBarsUp } }), 'tvltrend');
check('this asset has no matched TVL series at all: abstains (null)', tvlTechNoMatch.dir === null, JSON.stringify(tvlTechNoMatch));

const tvlTechNoData = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE' }), 'crypto'), 'tvltrend');
check('no tvlSeries loaded at all: abstains (null)', tvlTechNoData.dir === null, JSON.stringify(tvlTechNoData));

const tvlTechStockGated = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'AAVE', chg7d: 10 }), 'stock', undefined, { tvlSeries: { AAVE: tvlBarsUp } }), 'tvltrend');
check('crypto-only: stocks never fire this technique even with matching TVL data', tvlTechStockGated.dir === null, JSON.stringify(tvlTechStockGated));

console.log('\n== isYahooCryptoDataTrustworthy: catches wrong-ticker collisions (the HYPE/SUI/UNI bug) ==');
const NOW = new Date('2026-08-21T00:00:00Z').getTime();
const freshRealisticBars = [{ date: '2026-08-19', close: 73 }, { date: '2026-08-20', close: 74.5 }];
check('fresh data, close to the reference price: trusted', isYahooCryptoDataTrustworthy(freshRealisticBars, 74.14, NOW) === true);

const wrongTickerBars = [{ date: '2024-08-27', close: 0.000005 }]; // the actual HYPE-USD garbage found live
check('wildly wrong magnitude AND stale (the real HYPE bug): rejected', isYahooCryptoDataTrustworthy(wrongTickerBars, 74.14, NOW) === false);

const freshButWrongMagnitude = [{ date: '2026-08-21', close: 0.0006290287710726261 }]; // the real ARB bug found live -- fresh date, still wrong
check('fresh date but off by two orders of magnitude (the real ARB/JUP/M/WLFI bug): rejected even though not stale', isYahooCryptoDataTrustworthy(freshButWrongMagnitude, 0.096339, NOW) === false);

const staleButRightMagnitude = [{ date: '2022-12-11', close: 0.000006 }]; // the real PEPE case -- right ballpark, just old
check('right order of magnitude but stale (the real PEPE case): rejected on staleness alone, so a fresh re-fetch gets forced', isYahooCryptoDataTrustworthy(staleButRightMagnitude, 0.00000361, NOW) === false);

check('no reference price available (stocks/benchmarks never set one): trusted, this guard only applies where refPrice exists', isYahooCryptoDataTrustworthy(freshRealisticBars, null, NOW) === true);
check('empty bars: rejected outright, nothing to trust', isYahooCryptoDataTrustworthy([], 74.14, NOW) === false);
check('a zero/negative close on the latest bar: rejected', isYahooCryptoDataTrustworthy([{ date: '2026-08-20', close: 0 }], 74.14, NOW) === false);

console.log('\n== findPivots / walkSrLevels: swing-pivot detection, clustering, and no-lookahead break simulation ==');
// A clean double-touch of support at ~100 (idx 5 and idx 15, both real
// local lows — confirmed via bars on both sides, not just a rolling
// window), then a genuine break below it at idx 25 with real future bars
// to measure the realized 24h/168h move against.
const srBars = [
  { close: 130 }, { close: 125 }, { close: 120 }, { close: 115 }, { close: 110 }, { close: 100 },
  { close: 108 }, { close: 112 }, { close: 116 }, { close: 120 }, { close: 124 }, { close: 118 },
  { close: 114 }, { close: 110 }, { close: 105 }, { close: 100.5 }, { close: 106 }, { close: 110 },
  { close: 114 }, { close: 118 }, { close: 122 }, { close: 118 }, { close: 114 }, { close: 110 },
  { close: 105 }, { close: 90 }, { close: 88 }, { close: 87 }, { close: 86 }, { close: 85 },
  { close: 84 }, { close: 83 }, { close: 82 }, { close: 81 }, { close: 80 }, { close: 79 },
  { close: 78 }, { close: 77 }, { close: 76 }, { close: 75 }
].map((b, i) => ({ ...b, date: `2026-01-${String(i + 1).padStart(2, '0')}`, high: b.close, low: b.close }));

const srPivots = findPivots(srBars);
const supportPivots = srPivots.filter((p) => p.type === 'support' && Math.abs(p.price - 100) < 1);
check('finds both support touches at ~100 as real pivots (confirmed by bars on both sides)', supportPivots.length === 2, JSON.stringify(supportPivots));

const srBarsNoBreak = srBars.slice(0, 25); // stops before the break — the level should still be "open"
const { levels: srLevelsNoBreak } = walkSrLevels('TESTASSET', 'crypto', srBarsNoBreak);
check('the twice-touched ~100 support clusters into exactly one key level, not two', srLevelsNoBreak.filter((l) => l.levelType === 'support').length === 1, JSON.stringify(srLevelsNoBreak));
const srSupportLevel = srLevelsNoBreak.find((l) => l.levelType === 'support');
check('touches counted correctly (2, from the two real pivots, not 1 or 4)', srSupportLevel && srSupportLevel.touches === 2, JSON.stringify(srSupportLevel));
check('a level with only a single pivot (the ~124 high) never reaches "key" (needs 2+ touches)', !srLevelsNoBreak.some((l) => l.levelType === 'resistance'), JSON.stringify(srLevelsNoBreak));

const { levels: srLevelsAfterBreak, breaks: srWalkBreaks } = walkSrLevels('TESTASSET', 'crypto', srBars);
check('the level retires (drops out of the returned key-levels list) once it has actually broken', !srLevelsAfterBreak.some((l) => l.levelType === 'support'), JSON.stringify(srLevelsAfterBreak));
check('the break event itself was recorded at both calibration horizons', srWalkBreaks.some((b) => b.bucketKey === 'TESTASSET' && b.horizonHours === 24) && srWalkBreaks.some((b) => b.bucketKey === 'TESTASSET' && b.horizonHours === 168), JSON.stringify(srWalkBreaks));
const srBreak24 = srWalkBreaks.find((b) => b.bucketKey === 'TESTASSET' && b.horizonHours === 24);
check('24h break magnitude matches the real forward move (90 -> 88)', Math.abs(srBreak24.pct - ((88 / 90 - 1) * 100)) < 0.01, JSON.stringify(srBreak24));
const srBreak168 = srWalkBreaks.find((b) => b.bucketKey === 'TESTASSET' && b.horizonHours === 168);
check('168h break magnitude matches the real 7-bar-later move (90 -> 82)', Math.abs(srBreak168.pct - ((82 / 90 - 1) * 100)) < 0.01, JSON.stringify(srBreak168));
check('every break event is logged under both the per-symbol AND pooled asset_class|level_type bucket', srWalkBreaks.some((b) => b.bucketKey === 'crypto|support'), JSON.stringify(srWalkBreaks));

check('a too-short series finds no pivots at all, not a crash', findPivots([{ date: 'x', close: 100, high: 100, low: 100 }]).length === 0);
const srEmpty = walkSrLevels('X', 'crypto', []);
check('walkSrLevels on an empty array: no levels, no breaks, not a crash', srEmpty.levels.length === 0 && srEmpty.breaks.length === 0);

console.log('\n== srbreak technique: fires on a real close through a key (touched >=2) level, sized by calibration ==');
const srLevelsFixture = { TESTASSET: [
  { level: 100, levelType: 'support', touches: 3 },
  { level: 120, levelType: 'resistance', touches: 2 }
] };

const srBreakDown = findTech(mod.evaluateTechniques(baseMetric({ price: 98 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('close decisively below a key support level: fires bearish', srBreakDown.dir === -1, JSON.stringify(srBreakDown));
check('note names the broken level', srBreakDown.note.includes('support') && srBreakDown.note.includes('100'), srBreakDown.note);

const srBreakUp = findTech(mod.evaluateTechniques(baseMetric({ price: 122 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('close decisively above a key resistance level: fires bullish', srBreakUp.dir === 1, JSON.stringify(srBreakUp));

const srNoBreak = findTech(mod.evaluateTechniques(baseMetric({ price: 110 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('price sitting between tracked levels: neutral, not fabricated into a direction', srNoBreak.dir === 0, JSON.stringify(srNoBreak));

const srWickThrough = findTech(mod.evaluateTechniques(baseMetric({ price: 99.7 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('a close only just past the level, inside the buffer: not counted as a real break', srWickThrough.dir === 0, JSON.stringify(srWickThrough));

const srNoLevels = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'SOMEOTHERCOIN', price: 98 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('this asset has no tracked levels at all: abstains (null)', srNoLevels.dir === null, JSON.stringify(srNoLevels));

const srNoCtx = findTech(mod.evaluateTechniques(baseMetric({ price: 98 }), 'crypto'), 'srbreak');
check('no srLevels loaded at all: abstains (null)', srNoCtx.dir === null, JSON.stringify(srNoCtx));

const srBreakStatsFixture = { 'TESTASSET|24': { meanPct: -3.1, stdevPct: 1.2, n: 18 }, 'crypto|support|24': { meanPct: -1.5, stdevPct: 0.9, n: 40 } };
const srWithSymbolCalib = findTech(mod.evaluateTechniques(baseMetric({ price: 98 }), 'crypto', undefined, { srLevels: srLevelsFixture, srBreakStats: srBreakStatsFixture }), 'srbreak');
check('per-symbol break calibration exists: note carries this asset\'s own historical move and sample count', srWithSymbolCalib.note.includes('-3.1%') && srWithSymbolCalib.note.includes('18 prior breaks'), srWithSymbolCalib.note);

const pooledOnlyStats = { 'crypto|support|24': { meanPct: -1.5, stdevPct: 0.9, n: 40 } };
const srWithPooledCalib = findTech(mod.evaluateTechniques(baseMetric({ price: 98 }), 'crypto', undefined, { srLevels: srLevelsFixture, srBreakStats: pooledOnlyStats }), 'srbreak');
check('no per-symbol calibration yet: falls back to the pooled asset_class|level_type figure', srWithPooledCalib.note.includes('-1.5%') && srWithPooledCalib.note.includes('40 prior breaks'), srWithPooledCalib.note);

const srNoCalibAtAll = findTech(mod.evaluateTechniques(baseMetric({ price: 98 }), 'crypto', undefined, { srLevels: srLevelsFixture }), 'srbreak');
check('no calibration data at all yet: still fires with a plain touches-based note, not blocked on it', srNoCalibAtAll.dir === -1 && srNoCalibAtAll.note.includes('prior touches'), srNoCalibAtAll.note);

console.log('\n== accum technique: fires on a coiled range with an OBV lean, before price itself confirms ==');
const coiledBullish = baseMetric({ chg7d: 1, obv: 0.8, bb: { squeezed: true, expanding: false }, volReg: 0.9 });
const accumBullish = findTech(mod.evaluateTechniques(coiledBullish, 'crypto'), 'accum');
check('Bollinger squeeze + rising OBV + flat price: fires bullish (leading, no price confirmation needed)', accumBullish.dir === 1, JSON.stringify(accumBullish));

const coiledBearish = baseMetric({ chg7d: -1, obv: -0.9, bb: { squeezed: true, expanding: false }, volReg: 0.9 });
const accumBearish = findTech(mod.evaluateTechniques(coiledBearish, 'crypto'), 'accum');
check('Bollinger squeeze + falling OBV + flat price: fires bearish', accumBearish.dir === -1, JSON.stringify(accumBearish));

const notCoiled = baseMetric({ chg7d: 1, obv: 0.8, bb: { squeezed: false, expanding: true }, volReg: 1.2 });
const accumNotCoiled = findTech(mod.evaluateTechniques(notCoiled, 'crypto'), 'accum');
check('bands already expanding (not coiled): neutral, this is the release, not the base', accumNotCoiled.dir === 0, JSON.stringify(accumNotCoiled));

const coiledButTrending = baseMetric({ chg7d: 8, obv: 0.8, bb: { squeezed: true, expanding: false } });
const accumTrending = findTech(mod.evaluateTechniques(coiledButTrending, 'crypto'), 'accum');
check('bands squeezed but price already moved 8% over 7d: neutral, not a real base', accumTrending.dir === 0, JSON.stringify(accumTrending));

const volRegOnlyCoil = baseMetric({ chg7d: 0.5, obv: 0.7, volReg: 0.5 });
const accumViaVolReg = findTech(mod.evaluateTechniques(volRegOnlyCoil, 'crypto'), 'accum');
check('no Bollinger data, but realized vol well under baseline: the volReg path alone is enough to count as coiled', accumViaVolReg.dir === 1, JSON.stringify(accumViaVolReg));

const noObv = baseMetric({ chg7d: 1, bb: { squeezed: true, expanding: false } });
const accumNoObv = findTech(mod.evaluateTechniques(noObv, 'crypto'), 'accum');
check('no OBV data at all: abstains (null), nothing to read a lean from', accumNoObv.dir === null, JSON.stringify(accumNoObv));

console.log('\n== mktoutlier technique: this asset\'s own move vs. the broad crypto market\'s ==');
const marketFlat = { chg24h: 0.5, chg7d: 2, asOf: '2026-08-20' };

const outlierBullGap = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 20 }), 'crypto', undefined, { marketReturn: marketFlat }), 'mktoutlier');
check('asset up 20% while market up only 2% (an 18-point gap): fires bullish', outlierBullGap.dir === 1, JSON.stringify(outlierBullGap));
check('note names both this asset\'s and the market\'s own figures', outlierBullGap.note.includes('20%') && outlierBullGap.note.includes('2%'), outlierBullGap.note);

const outlierBearGap = findTech(mod.evaluateTechniques(baseMetric({ chg7d: -16 }), 'crypto', undefined, { marketReturn: marketFlat }), 'mktoutlier');
check('asset down 16% while market up 2% (an 18-point gap): fires bearish', outlierBearGap.dir === -1, JSON.stringify(outlierBearGap));

const outlierOppositeSign = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 4 }), 'crypto', undefined, { marketReturn: { chg24h: -1, chg7d: -5, asOf: '2026-08-20' } }), 'mktoutlier');
check('asset up 4% while the market is DOWN 5% (opposite signs, gap only 9 -- below the 12-point bar alone): still fires bullish via the opposite-sign path', outlierOppositeSign.dir === 1, JSON.stringify(outlierOppositeSign));

const notAnOutlier = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 3 }), 'crypto', undefined, { marketReturn: marketFlat }), 'mktoutlier');
check('asset up 3%, market up 2%: just riding the same wave, not an outlier -- neutral', notAnOutlier.dir === 0, JSON.stringify(notAnOutlier));

const outlierNoMarketData = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 20 }), 'crypto'), 'mktoutlier');
check('no marketReturn loaded at all: abstains (null)', outlierNoMarketData.dir === null, JSON.stringify(outlierNoMarketData));

const outlierMarketReturnNull = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 20 }), 'crypto', undefined, { marketReturn: null }), 'mktoutlier');
check('marketReturn explicitly null (not enough history yet, see loadMarketReturn): abstains (null)', outlierMarketReturnNull.dir === null, JSON.stringify(outlierMarketReturnNull));

const outlierStockGated = findTech(mod.evaluateTechniques(baseMetric({ chg7d: 20 }), 'stock', undefined, { marketReturn: marketFlat }), 'mktoutlier');
check('crypto-only: stocks never fire this technique even with marketReturn present', outlierStockGated.dir === null, JSON.stringify(outlierStockGated));

console.log('\n== detectMoveEpisodes: real breakout/breakdown episodes, not one per day the trigger stays crossed ==');
const emStart = new Date('2026-01-01T00:00:00Z').getTime();
const emClose = (i) => {
  if (i < 20) return 100;                          // flat pad, pre-episode
  if (i <= 32) return 100 + (i - 19) * (50 / 13);   // rises 100 -> 150 over days 20-32 (trigger + continuation to its real peak)
  return 150 - (i - 32) * 2;                        // declines after the peak
};
const emBars = Array.from({ length: 60 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: emClose(i) }));
const episodes = mod.detectMoveEpisodes(emBars, 20, 7, 21, 30);
check('finds exactly one episode, not one per day the 7-day return stays above threshold', episodes.length === 1, JSON.stringify(episodes));
check('correctly identifies it as bullish', episodes[0].dir === 1, JSON.stringify(episodes[0]));
check('the full move to the real peak (50%) is much bigger than the bare 7-day trigger, and the trigger itself cleared the threshold', episodes[0].fullMovePct > episodes[0].triggerPct && episodes[0].fullMovePct > 40 && episodes[0].triggerPct >= 20, JSON.stringify(episodes[0]));
check('daysToExtreme is positive and lands at the real peak (day 32)', episodes[0].daysToExtreme > 0 && episodes[0].extremeDate === emBars[32].date, JSON.stringify(episodes[0]));

const emFlat = Array.from({ length: 40 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: 100 + Math.sin(i / 5) * 2 }));
check('a genuinely flat/noisy series with no real breakout: finds nothing', mod.detectMoveEpisodes(emFlat, 20, 7, 21, 30).length === 0);

const emBearish = emBars.map((b) => ({ date: b.date, close: 250 - b.close })); // mirror image -> a breakdown instead of a breakout
const bearEpisodes = mod.detectMoveEpisodes(emBearish, 20, 7, 21, 30);
check('the mirrored series is correctly detected as bearish', bearEpisodes.length === 1 && bearEpisodes[0].dir === -1, JSON.stringify(bearEpisodes));

check('too little history: no crash, no episodes', mod.detectMoveEpisodes([{ date: '2026-01-01', close: 100 }], 20, 7, 21, 30).length === 0);

console.log('\n== detectExhaustionReversals: dip/spike preceded by an extended opposite run, outlier (reclaimed) vs pivot (held) (2026-08-22, grounded in the real BTC/ETH/SOL/XRP/XLM/HBAR intraday reversal off fresh highs after the 08-20/21 rally) ==');
// The prior rise/bounce legs are deliberately gradual (well under the 20%-
// in-7-days trigger on their own) so detectMoveEpisodes flags ONLY the
// sudden dip itself as an episode — a first version of this fixture used a
// rise steep enough to trigger its OWN episode, whose cooldown window then
// swallowed the dip entirely (detectMoveEpisodes never got a chance to see
// it as a fresh trigger). The rise is still large cumulatively (+18.6% over
// the 10-day priorRunLookbackDays window) — real, just not itself abrupt.
const erReclaimedClose = (i) => {
  if (i < 20) return 100;                              // flat pad
  if (i <= 44) return 100 + (i - 20) * 2.4;             // extended prior rise: 100 -> 157.6 over 25 days, max 7-day window ~16.8% (never self-triggers)
  if (i <= 51) return 157.6 - (i - 44) * 8;             // sudden dip: 157.6 -> 101.6 over 7 days (-35.5%, clears the 20% trigger)
  return 101.6 + (i - 51) * 2.2;                        // bounces back, reclaims the pre-dip ~152.8 level around day 74-75; max 7-day window ~15.4% (never self-triggers)
};
const erReclaimedBars = Array.from({ length: 110 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: erReclaimedClose(i) }));
const erReclaimedEpisodes = mod.detectMoveEpisodes(erReclaimedBars, 20, 7, 21, 30);
const erReclaimed = mod.detectExhaustionReversals(erReclaimedBars, erReclaimedEpisodes, 10, 12, 30);
check('finds exactly the dip episode (the gradual rise/bounce never independently trigger their own episode)', erReclaimedEpisodes.length === 1 && erReclaimed.length === 1, `episodes=${erReclaimedEpisodes.length} exhaustion=${JSON.stringify(erReclaimed)}`);
check('correctly identifies it as a bearish (dip) exhaustion episode with a real double-digit prior run', erReclaimed[0] && erReclaimed[0].dir === -1 && erReclaimed[0].priorRunPct > 15 && erReclaimed[0].priorRunPct < 25, JSON.stringify(erReclaimed));
check('outcome is "reclaimed" — price later exceeded the pre-dip peak, so this was an outlier/blip, not a pivot', erReclaimed[0] && erReclaimed[0].outcome === 'reclaimed' && erReclaimed[0].daysToReclaim > 0, JSON.stringify(erReclaimed));

const erHeldClose = (i) => {
  if (i < 20) return 100;
  if (i <= 44) return 100 + (i - 20) * 2.4;             // same extended prior rise
  if (i <= 51) return 157.6 - (i - 44) * 8;             // same sudden dip
  return 101.6;                                          // flat forever — never recovers toward the pre-dip peak
};
const erHeldBars = Array.from({ length: 110 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: erHeldClose(i) }));
const erHeldEpisodes = mod.detectMoveEpisodes(erHeldBars, 20, 7, 21, 30);
const erHeld = mod.detectExhaustionReversals(erHeldBars, erHeldEpisodes, 10, 12, 30);
check('outcome is "held" — price never reclaimed the pre-dip peak within the window, so this was a genuine pivot', erHeld.length === 1 && erHeld[0].outcome === 'held' && erHeld[0].daysToReclaim === null, JSON.stringify(erHeld));

const erNoRunClose = (i) => {
  if (i < 30) return 100;                              // flat — no prior run at all
  if (i <= 37) return 100 - (i - 30) * (30 / 7);       // sharp dip in isolation, no extended rise behind it
  return 70;
};
const erNoRunBars = Array.from({ length: 70 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: erNoRunClose(i) }));
const erNoRunEpisodes = mod.detectMoveEpisodes(erNoRunBars, 20, 7, 21, 30);
const erNoRun = mod.detectExhaustionReversals(erNoRunBars, erNoRunEpisodes, 10, 12, 30);
check('a real dip with no extended prior run behind it does not qualify as an exhaustion reversal (plain detectMoveEpisodes still finds the raw episode)', erNoRunEpisodes.length === 1 && erNoRun.length === 0, `episodes=${erNoRunEpisodes.length} exhaustion=${erNoRun.length}`);

const erSpikeClose = (i) => 300 - erReclaimedClose(i); // mirror image: extended decline -> sudden spike -> fades back (bounces back down) — the symmetric capitulation-bounce case
const erSpikeBars = Array.from({ length: 110 }, (_, i) => ({ date: new Date(emStart + i * 86400000).toISOString().slice(0, 10), close: erSpikeClose(i) }));
const erSpikeEpisodes = mod.detectMoveEpisodes(erSpikeBars, 20, 7, 21, 30);
const erSpike = mod.detectExhaustionReversals(erSpikeBars, erSpikeEpisodes, 10, 12, 30);
check('symmetric bear-side case: a spike preceded by an extended decline (capitulation bounce) is correctly detected, dir=1, priorRunPct clearly negative', erSpike.length === 1 && erSpike[0].dir === 1 && erSpike[0].priorRunPct < -12, JSON.stringify(erSpike));

const erShortBars = Array.from({ length: 8 }, (_, i) => ({ date: `2026-01-0${i + 1}`, close: 100 + i }));
const erShortEpisodes = [{ startIdx: 3, startDate: erShortBars[3].date, detectedIdx: 5, detectedDate: erShortBars[5].date, dir: -1, triggerPct: -25, fullMovePct: -25, daysToExtreme: 0, extremeDate: erShortBars[5].date }];
check('too little history before the episode to check a prior run (priorIdx would go negative): no crash, filtered out', mod.detectExhaustionReversals(erShortBars, erShortEpisodes, 10, 12, 30).length === 0);

console.log('\n== detectBottomThenMoonshot: a genuine, isolated trough that eventually multiplies by >=10x (2026-08-24, grounded in ZEC\'s real archived history -- $18.29 low on 2024-07-05, $786.42 on 2026-08-23, a confirmed 43x, still accelerating) ==');
const bmStart = new Date('2026-01-01T00:00:00Z').getTime();
const bmDate = (i) => new Date(bmStart + i * 86400000).toISOString().slice(0, 10);

const bmSimpleClose = (i) => {
  if (i < 10) return 100;                    // flat pad
  if (i <= 20) return 100 - (i - 10) * 8;     // decline to a trough: 100 -> 20 at i=20
  return 20 + (i - 20) * 5;                   // rally: crosses 10x (200) at i=56, keeps climbing after
};
const bmSimpleBars = Array.from({ length: 160 }, (_, i) => ({ date: bmDate(i), close: bmSimpleClose(i) }));
const bmSimple = mod.detectBottomThenMoonshot(bmSimpleBars, 10, 10, 100, 20);
check('finds the one genuine trough-then-10x episode', bmSimple.length === 1, JSON.stringify(bmSimple));
check('trough lands exactly at the real local minimum (day 20, close 20)', bmSimple[0] && bmSimple[0].troughDate === bmDate(20) && bmSimple[0].troughClose === 20, JSON.stringify(bmSimple));
check('daysToMultiple and peakMultiple are computed correctly off the real trough', bmSimple[0] && bmSimple[0].daysToMultiple === 36 && bmSimple[0].peakMultiple >= 10, JSON.stringify(bmSimple));

// Double-bottom case mirroring ZEC's own real shape: an early, shallower
// isolated local min (day 20) that looks like a trough at the time, but
// price later makes a NEW, deeper low (day 40) before ever reaching the
// target multiple from the first one -- the real launch point is the
// SECOND, deeper trough, not the first. This is exactly the bug this
// function's own history caught and fixed against ZEC's real data (an
// early version anchored on the shallower Nov-2022-shaped point and
// missed the deeper, real-launch July-2024-shaped point entirely).
const bmDoubleClose = (i) => {
  if (i < 10) return 100;                      // flat pad
  if (i <= 20) return 100 - (i - 10) * 6;       // decline to shallow trough A: 100 -> 40 at i=20
  if (i <= 30) return 40 + (i - 20) * 3;        // partial bounce, nowhere near 10x: 40 -> 70
  if (i <= 40) return 70 - (i - 30) * 5.5;      // decline again to a DEEPER trough B: 70 -> 15 at i=40
  return 15 + (i - 40) * 10;                    // real rally from B: crosses 10x (150) at i=54
};
const bmDoubleBars = Array.from({ length: 160 }, (_, i) => ({ date: bmDate(i), close: bmDoubleClose(i) }));
const bmDouble = mod.detectBottomThenMoonshot(bmDoubleBars, 10, 10, 100, 20);
check('double-bottom case: finds exactly one episode, not one per candidate trough', bmDouble.length === 1, JSON.stringify(bmDouble));
check('anchors on the DEEPER, real-launch trough (day 40, close 15), not the earlier shallower one (day 20, close 40)', bmDouble[0] && bmDouble[0].troughDate === bmDate(40) && bmDouble[0].troughClose === 15, JSON.stringify(bmDouble));

const bmNoMultiple = (i) => {
  if (i < 10) return 100;
  if (i <= 20) return 100 - (i - 10) * 7;   // decline to 30
  return Math.min(90, 30 + (i - 20) * 2);   // only ever reaches 3x, capped well under 10x
};
const bmNoMultipleBars = Array.from({ length: 120 }, (_, i) => ({ date: bmDate(i), close: bmNoMultiple(i) }));
check('a real trough that never reaches the target multiple: correctly finds nothing (not a lesser multiple counted as a false positive)', mod.detectBottomThenMoonshot(bmNoMultipleBars, 10, 10, 100, 20).length === 0);

check('too little history: no crash, nothing found', mod.detectBottomThenMoonshot([{ date: '2026-01-01', close: 100 }], 10, 10, 100, 20).length === 0);
check('empty history: no crash', mod.detectBottomThenMoonshot([], 10, 10, 100, 20).length === 0);

console.log('\n== detectPossibleLongTermBottom: the LIVE, forward-looking counterpart to detectBottomThenMoonshot -- "is this asset CURRENTLY near a fresh multi-month/year low" (2026-08-24, for the long-term-potential category; deliberately makes no claim about which candidates will actually succeed) ==');
const ltpDate = (i) => new Date(bmStart + i * 86400000).toISOString().slice(0, 10);

const ltpQualifyingClose = (i) => {
  if (i <= 59) return 100 - i * (80 / 59);       // decline 100 -> 20 over days 0-59 (the low)
  return 20 + ((i - 60) % 5);                     // stays near the low (20-24) for the rest, well within 20%
};
const ltpQualifyingBars = Array.from({ length: 100 }, (_, i) => ({ date: ltpDate(i), close: ltpQualifyingClose(i) }));
const ltpQualifying = mod.detectPossibleLongTermBottom(ltpQualifyingBars, 100, 10, 20);
check('a fresh low that has held for a while, still near it: qualifies', ltpQualifying !== null && ltpQualifying.lowClose === 20 && ltpQualifying.daysSinceLow === 40, JSON.stringify(ltpQualifying));
check('pctAboveLow correctly reflects the current close vs. the real low', ltpQualifying !== null && ltpQualifying.pctAboveLow >= 0 && ltpQualifying.pctAboveLow <= 20, JSON.stringify(ltpQualifying));

const ltpTooRecentClose = (i) => {
  if (i <= 95) return 100 - i * (80 / 95);        // still declining right up to near the end
  return 20 + (i - 95);                            // barely off the low, only a few days old
};
const ltpTooRecentBars = Array.from({ length: 100 }, (_, i) => ({ date: ltpDate(i), close: ltpTooRecentClose(i) }));
check('the low was hit too recently (still might be in free-fall, not stabilized): does not yet qualify', mod.detectPossibleLongTermBottom(ltpTooRecentBars, 100, 10, 20) === null);

const ltpRalliedAwayClose = (i) => {
  if (i <= 59) return 100 - i * (80 / 59);        // same decline to a real low at day 59
  return 20 + (i - 60) * 1.2;                       // then rallies hard away from it
};
const ltpRalliedAwayBars = Array.from({ length: 100 }, (_, i) => ({ date: ltpDate(i), close: ltpRalliedAwayClose(i) }));
check('price has already rallied well away from the low: no longer qualifies (this is the ZEC case, live-verified 2026-08-24 -- 43x off its own real low, correctly returns null)', mod.detectPossibleLongTermBottom(ltpRalliedAwayBars, 100, 10, 20) === null);

check('not enough history yet to judge a full lookback window: no crash, null', mod.detectPossibleLongTermBottom(ltpQualifyingBars.slice(0, 50), 100, 10, 20) === null);
check('empty history: no crash, null', mod.detectPossibleLongTermBottom([], 100, 10, 20) === null);
const ltpFlatBars = Array.from({ length: 100 }, (_, i) => ({ date: ltpDate(i), close: 0.001039 * (1 + (i % 3) * 0.001) }));
check('a series that never moved (a dead feed or a peg) has no low to report, however long ago its minimum was: XCN, live 2026-09-23', mod.detectPossibleLongTermBottom(ltpFlatBars, 100, 10, 20) === null);
const ltpShallowBars = ltpQualifyingBars.map(b => ({ ...b, close: 20 + (b.close - 20) * 0.04 }));
check('the same shape at 5.4% total range still qualifies: the guard only removes inert series', mod.detectPossibleLongTermBottom(ltpShallowBars, 100, 10, 20) !== null, JSON.stringify(mod.detectPossibleLongTermBottom(ltpShallowBars, 100, 10, 20)));
check('a qualifying low also reports how deep the fall from the window high was', ltpQualifying && ltpQualifying.drawdownPct < 0 && ltpQualifying.highClose >= ltpQualifying.lowClose
  && Math.abs(ltpQualifying.drawdownPct - (ltpQualifying.lowClose / ltpQualifying.highClose - 1) * 100) < 1e-9, JSON.stringify(ltpQualifying));

console.log('\n== rankLongTermCandidates: at most 20 per class, deepest fall + longest-held low first (user-requested 2026-09-23) ==');
{
  const cands = Array.from({ length: 35 }, (_, i) => ({ symbol: 'L' + i, status: { drawdownPct: -10 - i, daysSinceLow: 40 + ((i * 7) % 35) * 5 } }));
  const ranked = mod.rankLongTermCandidates(cands);
  check('the list is capped at LONG_TERM_POTENTIAL_MAX (20)', mod.LONG_TERM_POTENTIAL_MAX === 20 && ranked.length === 20, String(ranked.length));
  check('ranks run 1..20 in order of the composite score', ranked.every((c, i) => c.rank === i + 1) && ranked.every((c, i) => i === 0 || ranked[i - 1].rankScore >= c.rankScore));
  const deepAndOld = { symbol: 'BEST', status: { drawdownPct: -95, daysSinceLow: 250 } };
  const shallowAndNew = { symbol: 'WORST', status: { drawdownPct: -1, daysSinceLow: 30 } };
  const r2 = mod.rankLongTermCandidates([shallowAndNew, ...cands.slice(0, 5), deepAndOld]);
  check('the deepest, longest-held low ranks first and the shallowest, newest last', r2[0].symbol === 'BEST' && r2[r2.length - 1].symbol === 'WORST', r2.map(c => c.symbol).join(','));
  const legacy = mod.rankLongTermCandidates([{ symbol: 'A', status: { daysSinceLow: 200 } }, { symbol: 'B', status: { daysSinceLow: 50 } }]);
  check('rows written before drawdown_pct existed still rank, on base length alone', legacy[0].symbol === 'A' && legacy.every(c => Number.isFinite(c.rankScore)));
  check('fewer than 20 candidates: all are kept, none invented', mod.rankLongTermCandidates(cands.slice(0, 3)).length === 3 && mod.rankLongTermCandidates([]).length === 0);
}

console.log('\n== CRYPTO_BLOCKLIST: stablecoins/wrapped assets excluded from the tracked universe ==');
// Found live 2026-08-24 verifying the long-term-potential category:
// BFUSD/GHO/USD1 all traded in a tight $0.96-$1.01 band across their
// full archived history (confirmed via direct query) but were missing
// from this list, showing up as false "long-term potential" candidates
// by virtue of never moving much at all. A real gap, not a hypothetical.
check('the three stablecoins found live 2026-08-24 are blocked', mod.CRYPTO_BLOCKLIST.has('bfusd') && mod.CRYPTO_BLOCKLIST.has('gho') && mod.CRYPTO_BLOCKLIST.has('usd1'));
check('pre-existing blocklist entries are still intact (not accidentally replaced)', mod.CRYPTO_BLOCKLIST.has('usdt') && mod.CRYPTO_BLOCKLIST.has('wbtc') && mod.CRYPTO_BLOCKLIST.size >= 50, mod.CRYPTO_BLOCKLIST.size);

console.log('\n== levelChangeBefore: N-trading-day level change ending at/before a target date, gap-tolerant ==');
const yieldBars = [
  { date: '2026-01-02', close: 4.5 }, { date: '2026-01-05', close: 4.45 }, // weekday-only series -- 01-03/04 are a weekend, correctly absent
  { date: '2026-01-06', close: 4.4 }, { date: '2026-01-07', close: 4.35 }, { date: '2026-01-08', close: 4.3 },
  { date: '2026-01-09', close: 4.2 }, { date: '2026-01-12', close: 4.1 }
];
check('3-index-position change ending at the exact target date', Math.abs(mod.levelChangeBefore(yieldBars, '2026-01-08', 3) - (4.3 - 4.45)) < 1e-9, mod.levelChangeBefore(yieldBars, '2026-01-08', 3));
check('a target date that falls on a gap (weekend) uses the latest PRIOR bar, never a future one', Math.abs(mod.levelChangeBefore(yieldBars, '2026-01-10', 2) - (4.2 - 4.35)) < 1e-9, mod.levelChangeBefore(yieldBars, '2026-01-10', 2));
check('not enough trailing bars for the requested lookback: null, not a guess', mod.levelChangeBefore(yieldBars, '2026-01-05', 5) === null);
check('target date before any archived bar: null', mod.levelChangeBefore(yieldBars, '2025-01-01', 1) === null);
check('empty series: null, not a crash', mod.levelChangeBefore([], '2026-01-08', 3) === null);
check('returns a raw point difference, not a percentage', mod.levelChangeBefore(yieldBars, '2026-01-12', 1) < 0 && Math.abs(mod.levelChangeBefore(yieldBars, '2026-01-12', 1)) < 1, mod.levelChangeBefore(yieldBars, '2026-01-12', 1));

console.log('\n== yieldcurve technique: the one validated consolidation-research finding (2s10s spread narrowing precedes crypto weakness) ==');
const yieldcurveFires = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { yieldSpreadChange: { chg5d: -0.03, asOf: '2026-08-20' } }), 'yieldcurve');
check('spread moved -0.03pts over 5d (past the -0.015 bar): fires bearish', yieldcurveFires.dir === -1, JSON.stringify(yieldcurveFires));
check('note carries the actual spread move', yieldcurveFires.note.includes('-0.03'), yieldcurveFires.note);

const yieldcurveSmallMove = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { yieldSpreadChange: { chg5d: -0.005, asOf: '2026-08-20' } }), 'yieldcurve');
check('a small move within ordinary noise (-0.005, close to the -0.003 normal-day mean): neutral, not fired', yieldcurveSmallMove.dir === 0, JSON.stringify(yieldcurveSmallMove));

const yieldcurveRising = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto', undefined, { yieldSpreadChange: { chg5d: 0.05, asOf: '2026-08-20' } }), 'yieldcurve');
check('deliberately asymmetric: a spread WIDENING does not fire bullish (that mirror hypothesis did not validate)', yieldcurveRising.dir === 0, JSON.stringify(yieldcurveRising));

const yieldcurveNoData = findTech(mod.evaluateTechniques(baseMetric({}), 'crypto'), 'yieldcurve');
check('no yieldSpreadChange loaded at all: abstains (null)', yieldcurveNoData.dir === null, JSON.stringify(yieldcurveNoData));

const yieldcurveStockGated = findTech(mod.evaluateTechniques(baseMetric({}), 'stock', undefined, { yieldSpreadChange: { chg5d: -0.03, asOf: '2026-08-20' } }), 'yieldcurve');
check('crypto-only: stocks never fire this technique (the validated finding was crypto-specific)', yieldcurveStockGated.dir === null, JSON.stringify(yieldcurveStockGated));

console.log('\n== perpBasisPct: perp-vs-spot basis, computed independently of CoinGecko\'s own undocumented "basis" field ==');
check('perp trading above spot index: positive basis', mod.perpBasisPct(77006.7, 76902.25) > 0 && mod.perpBasisPct(77006.7, 76902.25) < 1, mod.perpBasisPct(77006.7, 76902.25));
check('perp trading below spot index: negative basis', mod.perpBasisPct(100, 105) < 0, mod.perpBasisPct(100, 105));
check('perp exactly at index: zero basis', mod.perpBasisPct(100, 100) === 0);
check('missing price or index: null, not a crash or a fabricated zero', mod.perpBasisPct(null, 100) === null && mod.perpBasisPct(100, null) === null && mod.perpBasisPct(100, 0) === null);

console.log('\n== fundingSnapshotToRows: carries basisPct through alongside funding/OI ==');
const fundingSnapWithBasis = fundingSnapshotToRows({ BTC: { fundingRate: 0.0001, openInterest: 5e9, basisPct: 0.14 }, ONLYBASIS: { fundingRate: null, openInterest: null, basisPct: -0.5 } }, '2026-08-21');
check('a symbol with funding+OI+basis carries all three through', fundingSnapWithBasis.find(r => r.symbol === 'BTC').basisPct === 0.14, JSON.stringify(fundingSnapWithBasis));
check('a symbol with ONLY basis (no funding/OI) still produces a row, not silently dropped', fundingSnapWithBasis.some(r => r.symbol === 'ONLYBASIS' && r.basisPct === -0.5), JSON.stringify(fundingSnapWithBasis));

console.log('\n== detectOutperformanceRotation: sustained multi-month outperformance vs a benchmark (the Solana-then/Hyperliquid-now pattern) ==');
const rotStart = new Date('2020-01-01T00:00:00Z').getTime();
const rotDate = (i) => new Date(rotStart + i * 86400000).toISOString().slice(0, 10);
const benchFlat = Array.from({ length: 500 }, (_, i) => ({ date: rotDate(i), close: 100 })); // a perfectly flat benchmark -- any real asset growth is, by construction, outperformance
const rotatingAsset = Array.from({ length: 500 }, (_, i) => {
  if (i < 200) return { date: rotDate(i), close: 100 };            // tracks the benchmark, no rotation yet
  if (i < 350) return { date: rotDate(i), close: 100 * Math.pow(1.03, i - 200) }; // Solana-like roaring growth phase
  return { date: rotDate(i), close: rotatingAssetPeak() };          // flattens out again at its new (much higher) level
  function rotatingAssetPeak() { return 100 * Math.pow(1.03, 149); }
});

const rotations = mod.detectOutperformanceRotation(rotatingAsset, benchFlat);
check('finds at least one real rotation streak during the roaring-growth phase', rotations.length >= 1, JSON.stringify(rotations));
check('the streak clears the minimum consecutive-checkpoint bar (3)', rotations.every((r) => r.checkpoints >= 3), JSON.stringify(rotations));
check('peak relative strength is enormous (this is Solana-2020-21-scale growth, not a marginal edge)', rotations[0].peakRel > 500, JSON.stringify(rotations[0]));
check('the detected streak starts within the actual growth phase (day 200+), not the flat pre-rotation period', rotations[0].startDate >= rotDate(200), rotations[0].startDate);

const noRotation = mod.detectOutperformanceRotation(benchFlat, benchFlat);
check('an asset that never outperforms its own benchmark: no rotation found', noRotation.length === 0);

const thinHistory = mod.detectOutperformanceRotation(benchFlat.slice(0, 50), benchFlat.slice(0, 50), 90);
check('not enough history to even form one windowDays-long window: no crash, no rotation', thinHistory.length === 0);

console.log('\n== computeQualityScores: cross-sectional utility/community percentile, never an absolute number ==');
// 12 symbols so every metric clears the "at least 10 peers" bar -- ETH-like
// at the top of every metric, HYPE-like with real watchlist interest but
// zero GitHub data (the real case confirmed live), the rest a plain ramp.
const qualityFixture = { ETH: { githubCommits4w: 41, githubPrContributors: 906, communityReach: 500000, watchlistUsers: 1978834 } };
for (let i = 0; i < 11; i++) qualityFixture[`ALT${i}`] = { githubCommits4w: i, githubPrContributors: i, communityReach: i * 1000, watchlistUsers: i * 10000 };
qualityFixture.HYPE = { githubCommits4w: null, githubPrContributors: null, communityReach: 26598, watchlistUsers: 190367 };
qualityFixture.NODATA = { githubCommits4w: null, githubPrContributors: null, communityReach: null, watchlistUsers: null };

const qualityScores = mod.computeQualityScores(qualityFixture);
check('the strongest-on-every-metric symbol scores at or near the top', qualityScores.ETH.score >= 90, JSON.stringify(qualityScores.ETH));
check('its basis reflects all 4 metrics contributing', qualityScores.ETH.basis === 4, JSON.stringify(qualityScores.ETH));
check('a symbol with real community/interest data but zero GitHub activity (the real HYPE case) still gets a score, just from fewer metrics', qualityScores.HYPE && qualityScores.HYPE.basis === 2, JSON.stringify(qualityScores.HYPE));
check('a symbol with no data at all for any metric: not scored, not fabricated as 0', !('NODATA' in qualityScores));
check('the weakest-on-every-metric symbol scores at or near the bottom', qualityScores.ALT0.score <= 20, JSON.stringify(qualityScores.ALT0));
check('scores are relative rank, not an absolute count -- ETH\'s 41 commits beats everyone despite being a small raw number', qualityScores.ETH.score > qualityScores.ALT10.score, `ETH=${qualityScores.ETH.score} ALT10=${qualityScores.ALT10.score}`);

const thinPeerGroup = { A: { githubCommits4w: 5, githubPrContributors: null, communityReach: null, watchlistUsers: null }, B: { githubCommits4w: 10, githubPrContributors: null, communityReach: null, watchlistUsers: null } };
check('fewer than 10 peers with a metric: that metric is excluded from ranking entirely, not ranked on a tiny unreliable sample', !('A' in mod.computeQualityScores(thinPeerGroup)));

console.log('\n== seasonalAnalog: does this asset\'s own history contain a real analog? ==');
check('too short a series: returns null, not a guess', mod.seasonalAnalog(Array.from({ length: 100 }, () => 100), 365) === null);
function patternWindow(offset) { return Array.from({ length: 90 }, (_, i) => 100 + Math.sin((i + offset) / 10) * 8 + i * 0.1); }
const cycleLength = 365;
const totalLen = cycleLength * 2 + 90 + 10;
const seasonalCloses = new Array(totalLen).fill(100);
const pattern = patternWindow(0);
const place = (startIdx) => { for (let i = 0; i < 90; i++) seasonalCloses[startIdx + i] = pattern[i]; };
place(totalLen - 90); // current window
place(totalLen - 90 - cycleLength); // 1 year ago: the analog
const analogEnd = totalLen - 90 - cycleLength + 90;
for (let i = 0; i < 10; i++) seasonalCloses[analogEnd + i] = pattern[89] * (1 + 0.08 * (i + 1) / 10); // clear +8%-ish forward move after the analog
const seasonalResult = mod.seasonalAnalog(seasonalCloses, cycleLength, 90, 7, 6);
check('finds a real analog year and reports what happened next, bullish case', seasonalResult && seasonalResult.cycle === 1 && seasonalResult.dir === 1 && seasonalResult.corr > 0.9, JSON.stringify(seasonalResult));
const noAnalogCloses = Array.from({ length: totalLen }, () => 100 + Math.random() * 20 - 10);
const noAnalog = mod.seasonalAnalog(noAnalogCloses, cycleLength, 90, 7, 6);
check('pure noise, no real resemblance to any prior period: returns null rather than fitting noise', noAnalog === null, JSON.stringify(noAnalog));

console.log('\n== fibonacciLevels: retracement of the real recent swing, not a guess ==');
check('too short a series: returns null', mod.fibonacciLevels(Array.from({ length: 10 }, () => 100), 90) === null);
check('flat series (hi===lo): returns null', mod.fibonacciLevels(Array.from({ length: 90 }, () => 100), 90) === null);
const upLeg = Array.from({ length: 90 }, (_, i) => 100 + i); // low at idx0, high at idx89
const upFib = mod.fibonacciLevels(upLeg, 90);
check('clean up-leg: low came first, high is most recent -> legUp true', upFib && upFib.legUp === true, JSON.stringify(upFib));
check('up-leg 50% level sits at the true midpoint', upFib && Math.abs(upFib.l500 - (upFib.hi + upFib.lo) / 2) < 1e-9);
check('up-leg levels ordered high > 38.2% > 50% > 61.8% > low (38.2% is the shallow retracement, closer to the high)', upFib.hi > upFib.l382 && upFib.l382 > upFib.l500 && upFib.l500 > upFib.l618 && upFib.l618 > upFib.lo);
const downLeg = Array.from({ length: 90 }, (_, i) => 189 - i); // high at idx0, low is most recent
const downFib = mod.fibonacciLevels(downLeg, 90);
check('clean down-leg: high came first, low is most recent -> legUp false', downFib && downFib.legUp === false, JSON.stringify(downFib));

console.log('\n== dwell + seasonal techniques: fire only with real signal, learn like every other technique ==');
const dwellLowMetric = baseMetric({ rsi: 50, rsiPrev: 50, dwell: { dir: -1, days: 12 }, corr: 0.8 }); // dwelling low, but still correlated with the market
const dwellLowDecoupled = baseMetric({ rsi: 50, rsiPrev: 50, dwell: { dir: -1, days: 12 }, corr: 0.1 }); // same dwell, decoupled
const dwellTooShort = baseMetric({ rsi: 50, rsiPrev: 50, dwell: { dir: -1, days: 2 }, corr: 0.1 }); // below MIN_DWELL_DAYS
const dwellReliability = { 'TESTASSET|dwell': { accuracy: 1, correct: 25, total: 25 } };
const dTechCorrelated = findTech(mod.evaluateTechniques(dwellLowMetric, 'crypto', dwellReliability), 'dwell');
const dTechDecoupled = findTech(mod.evaluateTechniques(dwellLowDecoupled, 'crypto', dwellReliability), 'dwell');
const dTechTooShort = findTech(mod.evaluateTechniques(dwellTooShort, 'crypto', dwellReliability), 'dwell');
check('dwelling near a low votes bullish (reversal read)', dTechCorrelated.dir === 1, `dir=${dTechCorrelated.dir}`);
check('decoupling from the market raises the weight over the same dwell while still correlated', dTechDecoupled.w > dTechCorrelated.w, `decoupled=${dTechDecoupled.w} correlated=${dTechCorrelated.w}`);
check('below MIN_DWELL_DAYS: does not fire a directional call', dTechTooShort.dir === 0, `dir=${dTechTooShort.dir}`);
check('no dwell data at all: abstains (null), not a guess', findTech(mod.evaluateTechniques(baseMetric({}), 'crypto'), 'dwell').dir === null);

const seasonalBullMetric = baseMetric({ seasonal: { cycle: 2, corr: 0.75, forwardReturnPct: 6, dir: 1 } });
const seasonalBearMetric = baseMetric({ seasonal: { cycle: 1, corr: 0.6, forwardReturnPct: -4, dir: -1 } });
check('a bullish seasonal analog votes bullish', findTech(mod.evaluateTechniques(seasonalBullMetric, 'crypto'), 'seasonal').dir === 1);
check('a bearish seasonal analog votes bearish', findTech(mod.evaluateTechniques(seasonalBearMetric, 'crypto'), 'seasonal').dir === -1);
check('no seasonal analog found: abstains (null), the common case for younger assets', findTech(mod.evaluateTechniques(baseMetric({}), 'crypto'), 'seasonal').dir === null);

console.log('\n== fibonacci technique: never fires on proximity to a level alone ==');
const fibUp = { hi: 200, lo: 100, legUp: true, l382: 200 - 0.382 * 100, l500: 150, l618: 200 - 0.618 * 100 };
const fibAtFiftyConfirmed = baseMetric({ price: 150, fib: fibUp, structure: 1 });
const fibAtFiftyUnconfirmed = baseMetric({ price: 150, fib: fibUp, structure: 0 });
const fibFarFromLevel = baseMetric({ price: 180, fib: fibUp, structure: 1 });
const fTechConfirmed = findTech(mod.evaluateTechniques(fibAtFiftyConfirmed, 'crypto'), 'fibonacci');
const fTechUnconfirmed = findTech(mod.evaluateTechniques(fibAtFiftyUnconfirmed, 'crypto'), 'fibonacci');
const fTechFar = findTech(mod.evaluateTechniques(fibFarFromLevel, 'crypto'), 'fibonacci');
const fTechNoData = findTech(mod.evaluateTechniques(baseMetric({ price: 150 }), 'crypto'), 'fibonacci');
check('holding the 50% retracement of an up-leg, confirmed by structure: bullish', fTechConfirmed.dir === 1, JSON.stringify(fTechConfirmed));
check('same level, no independent confirmation: does not fire', fTechUnconfirmed.dir === 0, JSON.stringify(fTechUnconfirmed));
check('nowhere near a level: neutral, not a guess', fTechFar.dir === 0, JSON.stringify(fTechFar));
check('no fib data at all: abstains (null), not a guess', fTechNoData.dir === null, JSON.stringify(fTechNoData));

console.log('\n== etHour: DST-aware NY-local hour, not a fixed UTC offset ==');
check('January (EST, UTC-5): 05:00 UTC is midnight ET', mod.etHour(new Date('2026-01-15T05:00:00.000Z')) === 0);
check('July (EDT, UTC-4): 04:00 UTC is midnight ET', mod.etHour(new Date('2026-07-15T04:00:00.000Z')) === 0);
check('July (EDT): 13:45 UTC falls in the 9am ET hour (NYSE open)', mod.etHour(new Date('2026-07-15T13:45:00.000Z')) === 9);

console.log('\n== hourInZone: the general primitive etHour now wraps ==');
check('etHour(x) === hourInZone(x, America/New_York)', mod.etHour(new Date('2026-07-15T13:45:00.000Z')) === mod.hourInZone(new Date('2026-07-15T13:45:00.000Z'), 'America/New_York'));
check('Tokyo has no DST: always UTC+9 regardless of season', mod.hourInZone(new Date('2026-01-15T05:00:00.000Z'), 'Asia/Tokyo') === 14 && mod.hourInZone(new Date('2026-07-15T05:00:00.000Z'), 'Asia/Tokyo') === 14);
check('London is on GMT (UTC+0) in January, BST (UTC+1) in July', mod.hourInZone(new Date('2026-01-15T05:00:00.000Z'), 'Europe/London') === 5 && mod.hourInZone(new Date('2026-07-15T05:00:00.000Z'), 'Europe/London') === 6);

console.log('\n== slotsForTimestamp: the five clock dimensions a timestamp belongs to ==');
const todSlots = mod.slotsForTimestamp('2026-01-15T05:00:00.000Z');
check('exactly 5 slots: UTC/ET/London/Tokyo hour + UTC day-of-week', todSlots.length === 5, JSON.stringify(todSlots));
check('UTC hour slot format', todSlots.includes('hour_utc_05'), JSON.stringify(todSlots));
check('ET hour slot format (midnight ET, matches the etHour check above)', todSlots.includes('hour_et_00'), JSON.stringify(todSlots));
check('London session slot present (GMT in January, so matches UTC)', todSlots.includes('hour_ldn_05'), JSON.stringify(todSlots));
check('Tokyo session slot present (UTC+9, no DST)', todSlots.includes('hour_tyo_14'), JSON.stringify(todSlots));
check('day-of-week slot present', todSlots.some(s => s.startsWith('dow_utc_')), JSON.stringify(todSlots));

console.log('\n== computeSwingTimeTallies: which hour holds the day\'s actual high/low, not just direction ==');
function mkDay(dateStr, values) {
  return values.map((close, h) => ({ ts: `${dateStr}T${String(h).padStart(2, '0')}:00:00.000Z`, close }));
}
const swingDay1 = mkDay('2026-01-15', Array.from({ length: 24 }, (_, h) => (h === 14 ? 200 : h === 3 ? 50 : 100)));
const swing1 = computeSwingTimeTallies(swingDay1);
check('one full day tallies to totalDays=1', swing1.totalDays === 1, swing1.totalDays);
check('the max-hour (14) slot gets a high tally', swing1.tallies['hour_utc_14'] && swing1.tallies['hour_utc_14'].high === 1, JSON.stringify(swing1.tallies['hour_utc_14']));
check('the min-hour (3) slot gets a low tally', swing1.tallies['hour_utc_03'] && swing1.tallies['hour_utc_03'].low === 1, JSON.stringify(swing1.tallies['hour_utc_03']));
check('the max-hour slot does not also get a low tally', !swing1.tallies['hour_utc_14'].low);

const swingThinDay = mkDay('2026-01-16', Array.from({ length: 24 }, (_, h) => (h === 14 ? 200 : h === 3 ? 50 : 100))).slice(0, 8);
check('a day with fewer than 12 hourly bars is skipped, not trusted', computeSwingTimeTallies(swingThinDay).totalDays === 0);

const swingDay2 = mkDay('2026-01-17', Array.from({ length: 24 }, (_, h) => (h === 14 ? 300 : 100)));
const swing2 = computeSwingTimeTallies([...swingDay1, ...swingDay2]);
check('two days accumulate: totalDays=2', swing2.totalDays === 2, swing2.totalDays);
check('a recurring peak hour (14, both days) accumulates a count of 2', swing2.tallies['hour_utc_14'].high === 2, JSON.stringify(swing2.tallies['hour_utc_14']));

const swingEmpty = computeSwingTimeTallies([]);
check('empty input: zero days, no tallies', swingEmpty.totalDays === 0 && Object.keys(swingEmpty.tallies).length === 0);

console.log('\n== swingTimeSignal: does THIS asset\'s daily high/low tend to land in the current slot? ==');
const stNow = '2026-03-10T14:00:00.000Z';
const [stSlotA, stSlotB] = mod.slotsForTimestamp(stNow); // both hour-type slots -> baseline 1/24 for the ratio math below
check('no stats at all: abstains (null)', mod.swingTimeSignal(null, 'BTC', stNow) === null);
check('stats present but nothing for this symbol: abstains (null)', mod.swingTimeSignal({}, 'BTC', stNow) === null);

const stRealPattern = { [`BTC|${stSlotA}|low`]: { count: 30, totalDays: 100 } }; // 30% vs ~4.2% hour baseline -> ~7x
const stPicked = mod.swingTimeSignal(stRealPattern, 'BTC', stNow);
check('a real, well-sampled pattern is picked up', stPicked && stPicked.extremeType === 'low' && stPicked.slot === stSlotA, JSON.stringify(stPicked));

const stWeakRatio = { [`BTC|${stSlotA}|low`]: { count: 5, totalDays: 100 } }; // 5%, barely above the ~4.2% baseline
check('a probability barely above baseline (ratio < 2x): abstains (null)', mod.swingTimeSignal(stWeakRatio, 'BTC', stNow) === null);

const stTooFewDays = { [`BTC|${stSlotA}|low`]: { count: 10, totalDays: 20 } }; // strong 50% ratio, but only 20 days observed
check('a strong ratio but too few days observed (below 40): abstains (null)', mod.swingTimeSignal(stTooFewDays, 'BTC', stNow) === null);

const stMultiCandidate = {
  [`BTC|${stSlotA}|low`]: { count: 20, totalDays: 100 },  // ~4.8x baseline
  [`BTC|${stSlotB}|high`]: { count: 40, totalDays: 100 }  // ~9.6x baseline, stronger
};
const stMultiPicked = mod.swingTimeSignal(stMultiCandidate, 'BTC', stNow);
check('with multiple qualifying candidates, picks the strongest ratio', stMultiPicked && stMultiPicked.extremeType === 'high' && stMultiPicked.slot === stSlotB, JSON.stringify(stMultiPicked));

console.log('\n== swingtime technique: only fires when the timing pattern AND current price position both agree ==');
const stLowPattern = { [`BTC|${stSlotA}|low`]: { count: 30, totalDays: 100 } };
const stHighPattern = { [`BTC|${stSlotA}|high`]: { count: 30, totalDays: 100 } };
const stTechBullish = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', rangePos: 0.05 }), 'crypto', undefined, { nowIso: stNow, swingTimeStats: stLowPattern }), 'swingtime');
const stTechNoConfirm = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', rangePos: 0.5 }), 'crypto', undefined, { nowIso: stNow, swingTimeStats: stLowPattern }), 'swingtime');
const stTechBearish = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', rangePos: 0.95 }), 'crypto', undefined, { nowIso: stNow, swingTimeStats: stHighPattern }), 'swingtime');
const stTechNoStats = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', rangePos: 0.05 }), 'crypto'), 'swingtime');
check('proven low-timing slot + price actually near its low right now: fires bullish', stTechBullish.dir === 1, JSON.stringify(stTechBullish));
check('same proven pattern, but price is mid-range: does not fire (timing alone is not enough)', stTechNoConfirm.dir === 0, JSON.stringify(stTechNoConfirm));
check('proven high-timing slot + price actually near its high right now: fires bearish', stTechBearish.dir === -1, JSON.stringify(stTechBearish));
check('no swing-time stats loaded at all: abstains (null)', stTechNoStats.dir === null, JSON.stringify(stTechNoStats));

console.log('\n== selectWorstRecentEvent: recency + severity-relative-to-mcap, not an absolute dollar figure ==');
const esNow = new Date('2026-03-10T00:00:00.000Z').getTime();
check('no events at all: returns null', mod.selectWorstRecentEvent(null, esNow, 1e9) === null);
check('empty events array: returns null', mod.selectWorstRecentEvent([], esNow, 1e9) === null);

const esToday = [{ date: '2026-03-10', type: 'hack', severityUsd: 100e6, description: 'Test Hack' }];
const esPickedToday = mod.selectWorstRecentEvent(esToday, esNow, 1e9); // $100M hack on a $1B mcap asset
check('relSeverity computed correctly (100M/1B = 0.1)', esPickedToday && Math.abs(esPickedToday.relSeverity - 0.1) < 1e-9, JSON.stringify(esPickedToday));
check('a hack today: full recency weight (no time decay yet)', esPickedToday.recencyFactor === 1, esPickedToday.recencyFactor);

const esOld = [{ date: '2026-02-01', type: 'hack', severityUsd: 100e6, description: 'Old Hack' }]; // 37 days before esNow, well outside the 14-day window
check('an event outside the recency window is excluded', mod.selectWorstRecentEvent(esOld, esNow, 1e9) === null);

const esUnknownSeverity = [{ date: '2026-03-10', type: 'hack', severityUsd: null, description: 'Unconfirmed Hack' }];
const esPickedUnknown = mod.selectWorstRecentEvent(esUnknownSeverity, esNow, 1e9);
check('unknown dollar amount gets a modest default impact, not zero', esPickedUnknown && esPickedUnknown.relSeverity === 0.05, JSON.stringify(esPickedUnknown));

const esMultiple = [
  { date: '2026-03-09', type: 'hack', severityUsd: 10e6, description: 'Small Hack' },  // small, recent (1d ago)
  { date: '2026-03-03', type: 'hack', severityUsd: 500e6, description: 'Big Hack' }    // big, a week old
];
const esPickedWorst = mod.selectWorstRecentEvent(esMultiple, esNow, 1e9);
check('with multiple events, picks the worst (severity x recency), not just the most recent', esPickedWorst && esPickedWorst.description === 'Big Hack', JSON.stringify(esPickedWorst));

console.log('\n== eventshock technique: a matched recent hack votes bearish, crypto-only, never fabricated ==');
const esRecentEvents = { BTC: [{ date: '2026-03-10', type: 'hack', severityUsd: 200e6, description: 'Test Protocol Hack' }] };
const esTechFires = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', mcap: 1e9 }), 'crypto', undefined, { nowIso: '2026-03-10T00:00:00.000Z', recentEvents: esRecentEvents }), 'eventshock');
check('a matched recent hack fires bearish', esTechFires.dir === -1, JSON.stringify(esTechFires));

const esTechNoEventForSymbol = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'ETH', mcap: 1e9 }), 'crypto', undefined, { nowIso: '2026-03-10T00:00:00.000Z', recentEvents: esRecentEvents }), 'eventshock');
check('recentEvents loaded but nothing for this symbol: neutral, not fabricated', esTechNoEventForSymbol.dir === 0, JSON.stringify(esTechNoEventForSymbol));

const esTechNoData = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', mcap: 1e9 }), 'crypto'), 'eventshock');
check('no recentEvents/nowIso at all: abstains (null)', esTechNoData.dir === null, JSON.stringify(esTechNoData));

const esTechStockGated = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC', mcap: 1e9 }), 'stock', undefined, { nowIso: '2026-03-10T00:00:00.000Z', recentEvents: esRecentEvents }), 'eventshock');
check('crypto-only: stocks never fire this technique even with matching event data', esTechStockGated.dir === null, JSON.stringify(esTechStockGated));

console.log('\n== timeOfDaySignal: only fires with real sample depth AND a real effect size ==');
const todNow = '2026-03-10T14:00:00.000Z';
const [slotA, slotB] = mod.slotsForTimestamp(todNow);
check('no todStats at all: abstains (null)', mod.timeOfDaySignal(null, 'BTC', todNow) === null);
check('todStats present but this symbol/slot never recorded: abstains (null)', mod.timeOfDaySignal({}, 'BTC', todNow) === null);

const todStrongBull = { [`BTC|${slotA}|1`]: { meanPct: 2.0, stdevPct: 1.0, n: 50 } }; // effect 2.0, well above the bar
check('real sample depth + strong positive effect: fires bullish', mod.timeOfDaySignal(todStrongBull, 'BTC', todNow)?.dir === 1, JSON.stringify(mod.timeOfDaySignal(todStrongBull, 'BTC', todNow)));

const todStrongBear = { [`BTC|${slotB}|4`]: { meanPct: -1.5, stdevPct: 0.5, n: 30 } }; // effect 3.0
check('strong negative effect: fires bearish', mod.timeOfDaySignal(todStrongBear, 'BTC', todNow)?.dir === -1);

const todTooThin = { [`BTC|${slotA}|1`]: { meanPct: 2.0, stdevPct: 1.0, n: 5 } }; // strong effect, but n is too low
check('below the sample-count bar despite a strong mean: abstains (null)', mod.timeOfDaySignal(todTooThin, 'BTC', todNow) === null);

const todNoisyMean = { [`BTC|${slotA}|1`]: { meanPct: 0.1, stdevPct: 2.0, n: 50 } }; // n is fine, effect (0.05) is noise
check('enough samples but the mean is indistinguishable from noise: abstains (null)', mod.timeOfDaySignal(todNoisyMean, 'BTC', todNow) === null);

const todMultiCandidate = {
  [`BTC|${slotA}|1`]: { meanPct: 1.0, stdevPct: 1.0, n: 40 },  // effect 1.0
  [`BTC|${slotB}|4`]: { meanPct: -3.0, stdevPct: 1.0, n: 40 }  // effect 3.0, stronger
};
const todPicked = mod.timeOfDaySignal(todMultiCandidate, 'BTC', todNow);
check('picks the strongest-effect candidate among several qualifying slots, not just the first', todPicked && todPicked.dir === -1 && todPicked.meanPct === -3, JSON.stringify(todPicked));

console.log('\n== timeofday technique: wired into evaluateTechniques like every other technique ==');
const todTechFires = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC' }), 'crypto', undefined, { todStats: todStrongBull, nowIso: todNow }), 'timeofday');
const todTechNoStats = findTech(mod.evaluateTechniques(baseMetric({ symbol: 'BTC' }), 'crypto', undefined, { nowIso: todNow }), 'timeofday');
check('fires through the full technique pipeline when todStats + nowIso are supplied', todTechFires.dir === 1, JSON.stringify(todTechFires));
check('abstains (null) when todStats/nowIso are not supplied at all', todTechNoStats.dir === null, JSON.stringify(todTechNoStats));

console.log('\n== computeTimeOfDayTallies: historical bootstrap for time_of_day_stats, zero new fetches ==');
const ctBeforeTs = '2026-01-01T00:00:00.000Z';
const ctAfterTs = '2026-01-01T01:00:00.000Z';
const ctSlotsBefore = mod.slotsForTimestamp(ctBeforeTs);
const ctBasicBars = [{ ts: ctBeforeTs, close: 100 }, { ts: ctAfterTs, close: 102 }];
const ctBasic = mod.computeTimeOfDayTallies(ctBasicBars, [1]);
check('tallies every slot the EARLIER bar belongs to', ctSlotsBefore.every(slot => ctBasic[`${slot}|1`] && ctBasic[`${slot}|1`].n === 1), JSON.stringify(ctBasic));
check('sumPct matches the real 2% move', Math.abs(ctBasic[`${ctSlotsBefore[0]}|1`].sumPct - 2) < 1e-9, ctBasic[`${ctSlotsBefore[0]}|1`]);
check('sumPctSq matches pct^2 (4)', Math.abs(ctBasic[`${ctSlotsBefore[0]}|1`].sumPctSq - 4) < 1e-9);
check('bucketed by the slot of the EARLIER bar (hour_utc_00), not the later one (hour_utc_01)', ctBasic['hour_utc_00|1'] != null && ctBasic['hour_utc_01|1'] == null, JSON.stringify(Object.keys(ctBasic)));

const ctGapBars = [{ ts: '2026-01-01T00:00:00.000Z', close: 100 }, { ts: '2026-01-01T03:00:00.000Z', close: 110 }]; // 3h later, well outside the 40min tolerance for h=1
const ctGap = mod.computeTimeOfDayTallies(ctGapBars, [1]);
check('no bar within tolerance of the h=1 target: no fabricated tally', Object.keys(ctGap).length === 0, JSON.stringify(ctGap));

const ctNearBars = [{ ts: '2026-01-01T00:00:00.000Z', close: 100 }, { ts: '2026-01-01T01:15:00.000Z', close: 105 }]; // 75min later, 15min past the h=1 target, within the 40min tolerance
const ctNear = mod.computeTimeOfDayTallies(ctNearBars, [1]);
check('a bar within the 40-min tolerance window still matches', ctNear['hour_utc_00|1'] && ctNear['hour_utc_00|1'].n === 1, JSON.stringify(ctNear));

const ctMultiBars = [{ ts: '2026-01-01T00:00:00.000Z', close: 100 }, { ts: '2026-01-01T01:00:00.000Z', close: 101 }, { ts: '2026-01-01T04:00:00.000Z', close: 104 }];
const ctMulti = mod.computeTimeOfDayTallies(ctMultiBars, [1, 4]);
check('multiple horizons tallied independently off the same before-bar', Math.abs(ctMulti['hour_utc_00|1'].sumPct - 1) < 1e-9 && Math.abs(ctMulti['hour_utc_00|4'].sumPct - 4) < 1e-9, JSON.stringify(ctMulti));

const ctUnsorted = [{ ts: '2026-01-01T01:00:00.000Z', close: 102 }, { ts: '2026-01-01T00:00:00.000Z', close: 100 }];
const ctUnsortedResult = mod.computeTimeOfDayTallies(ctUnsorted, [1]);
check('unsorted input order still computes correctly (sorts internally)', ctUnsortedResult['hour_utc_00|1'] && Math.abs(ctUnsortedResult['hour_utc_00|1'].sumPct - 2) < 1e-9, JSON.stringify(ctUnsortedResult));

const ctTwoDays = [
  { ts: '2026-01-01T00:00:00.000Z', close: 100 }, { ts: '2026-01-01T01:00:00.000Z', close: 102 }, // day 1: +2%
  { ts: '2026-01-02T00:00:00.000Z', close: 200 }, { ts: '2026-01-02T01:00:00.000Z', close: 194 }  // day 2: -3%
];
const ctTwoDaysResult = mod.computeTimeOfDayTallies(ctTwoDays, [1]);
check('accumulates n=2 across two days at the same hour-of-day slot', ctTwoDaysResult['hour_utc_00|1'].n === 2, JSON.stringify(ctTwoDaysResult['hour_utc_00|1']));
check('sumPct sums both days\' moves (2 + -3 = -1)', Math.abs(ctTwoDaysResult['hour_utc_00|1'].sumPct - (-1)) < 1e-6, ctTwoDaysResult['hour_utc_00|1'].sumPct);

check('empty input: empty tallies, not a crash', Object.keys(mod.computeTimeOfDayTallies([], [1])).length === 0);
check('a single bar with nothing to compare against: empty tallies', Object.keys(mod.computeTimeOfDayTallies([{ ts: ctBeforeTs, close: 100 }], [1])).length === 0);

console.log('\n== percentileRank: asset-relative reading, not an absolute one ==');
check('no history at all: returns null', mod.percentileRank(null, 5) === null);
check('empty history: returns null', mod.percentileRank([], 5) === null);
const sortedHistory = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
check('value below everything: 0th percentile', mod.percentileRank(sortedHistory, 0) === 0);
check('value above everything: 1.0 (100th percentile)', mod.percentileRank(sortedHistory, 11) === 1);
check('value matching the median position', mod.percentileRank(sortedHistory, 5) === 0.4, mod.percentileRank(sortedHistory, 5));

console.log('\n== positioning technique: prefers this asset\'s own funding percentile once enough history exists ==');
const fundingFixedFallback = baseMetric({ funding: 0.0009, fundingPercentile: null, chg7d: 25 }); // no history yet -> old fixed-threshold path
const fundingLowPercentileHighRaw = baseMetric({ funding: 0.0009, fundingPercentile: 0.3, chg7d: 25 }); // high in absolute terms, but unremarkable for THIS asset
const fundingHighPercentile = baseMetric({ funding: 0.0009, fundingPercentile: 0.95, chg7d: 25 });
const posFixed = findTech(mod.evaluateTechniques(fundingFixedFallback, 'crypto'), 'positioning');
const posLowPctile = findTech(mod.evaluateTechniques(fundingLowPercentileHighRaw, 'crypto'), 'positioning');
const posHighPctile = findTech(mod.evaluateTechniques(fundingHighPercentile, 'crypto'), 'positioning');
check('no percentile history yet: falls back to the fixed-threshold read (extreme positive funding)', posFixed.dir === -1, JSON.stringify(posFixed));
check('same raw funding value, but unremarkable for this asset\'s own history: does not fire crowded-longs', posLowPctile.dir === 0, JSON.stringify(posLowPctile));
check('genuinely extreme for this asset\'s own history: fires crowded-longs', posHighPctile.dir === -1, JSON.stringify(posHighPctile));

console.log('\n== openinterest technique: participation relative to this asset\'s own history, never fabricated on thin data ==');
const oiNoData = baseMetric({ funding: 0.0001, chg7d: 15 });
const oiThinOnBigMove = baseMetric({ funding: 0.0001, openInterest: 1e8, oiPercentile: 0.1, chg7d: 15 });
const oiElevatedOnRally = baseMetric({ funding: 0.0001, openInterest: 1e8, oiPercentile: 0.9, chg7d: 15 });
const oiElevatedOnSelloff = baseMetric({ funding: 0.0001, openInterest: 1e8, oiPercentile: 0.9, chg7d: -15 });
check('no OI data at all: abstains (null)', findTech(mod.evaluateTechniques(oiNoData, 'crypto'), 'openinterest').dir === null);
check('thin participation on a big move: left neutral, not fabricated into a direction', findTech(mod.evaluateTechniques(oiThinOnBigMove, 'crypto'), 'openinterest').dir === 0);
check('rally backed by elevated OI: bullish (real participation)', findTech(mod.evaluateTechniques(oiElevatedOnRally, 'crypto'), 'openinterest').dir === 1);
check('selloff with crowded OI: bearish (liquidation risk)', findTech(mod.evaluateTechniques(oiElevatedOnSelloff, 'crypto'), 'openinterest').dir === -1);

console.log('\n== impliedvol technique: DVOL/options IV percentile, contrarian, never fires without a price-extreme too ==');
const ivNoData = baseMetric({ rangePos: 0.5 });
const ivLowPercentileAtExtreme = baseMetric({ ivPercentile: 0.3, rangePos: 0.05 }); // low IV percentile, even though price IS at an extreme
const ivHighPercentileMidRange = baseMetric({ ivPercentile: 0.9, rangePos: 0.5 }); // elevated IV, but price not stretched either way
const ivHighPercentileNearLow = baseMetric({ ivPercentile: 0.9, rangePos: 0.1 });
const ivHighPercentileNearHigh = baseMetric({ ivPercentile: 0.9, rangePos: 0.9 });
check('no ivPercentile/rangePos data at all: abstains (null)', findTech(mod.evaluateTechniques(ivNoData, 'crypto'), 'impliedvol').dir === null);
check('price at an extreme but IV percentile unremarkable: neutral, not fabricated', findTech(mod.evaluateTechniques(ivLowPercentileAtExtreme, 'crypto'), 'impliedvol').dir === 0);
check('elevated IV but price mid-range: neutral (never fires on IV alone)', findTech(mod.evaluateTechniques(ivHighPercentileMidRange, 'crypto'), 'impliedvol').dir === 0);
check('elevated IV + price near a recent low: fires bullish (fear priced in, contrarian)', findTech(mod.evaluateTechniques(ivHighPercentileNearLow, 'crypto'), 'impliedvol').dir === 1);
check('elevated IV + price near a recent high: fires bearish (euphoria priced in, contrarian)', findTech(mod.evaluateTechniques(ivHighPercentileNearHigh, 'crypto'), 'impliedvol').dir === -1);
// Phase 4b: same field/technique now covers stocks too (Yahoo options-chain
// ATM IV lands in the same m.ivPercentile buildStockMetrics computes), so
// this is a data-gated technique, not a kind-gated one — a stock with
// matching IV data fires exactly like a crypto asset would.
check('stocks fire identically once they have matching IV data (data-gated, not crypto-only)', findTech(mod.evaluateTechniques(ivHighPercentileNearLow, 'stock'), 'impliedvol').dir === 1);
check('stock with no IV data yet (still bootstrapping iv_daily): abstains, same as crypto', findTech(mod.evaluateTechniques(ivNoData, 'stock'), 'impliedvol').dir === null);

console.log('\n== earningsrisk technique: neutral flag (not directional), fires only inside its own horizon window ==');
const earnNoData = baseMetric({});
const earnFarOut = baseMetric({ daysToEarnings: 20 });
const earnTomorrow = baseMetric({ daysToEarnings: 1 });
const earnToday = baseMetric({ daysToEarnings: 0.2 });
const earnAtWindowEdge = baseMetric({ daysToEarnings: 3 });
const earnJustPastWindow = baseMetric({ daysToEarnings: 3.5 });
const earnAlreadyPassed = baseMetric({ daysToEarnings: -2 }); // stale estimate, not yet rolled forward by Yahoo
check('no earnings-date data at all: abstains (null)', findTech(mod.evaluateTechniques(earnNoData, 'stock'), 'earningsrisk').dir === null);
check('earnings far outside the horizon window: abstains, not scored as a non-event', findTech(mod.evaluateTechniques(earnFarOut, 'stock'), 'earningsrisk').dir === null);
check('earnings tomorrow: fires neutral (0), flags elevated gap risk, never directional', findTech(mod.evaluateTechniques(earnTomorrow, 'stock'), 'earningsrisk').dir === 0);
check('earnings today: fires neutral (0)', findTech(mod.evaluateTechniques(earnToday, 'stock'), 'earningsrisk').dir === 0);
check('earnings right at the window edge: still fires neutral (inclusive boundary)', findTech(mod.evaluateTechniques(earnAtWindowEdge, 'stock'), 'earningsrisk').dir === 0);
check('earnings just past the window: abstains', findTech(mod.evaluateTechniques(earnJustPastWindow, 'stock'), 'earningsrisk').dir === null);
check('stale past-due estimate (negative days): abstains, not treated as imminent', findTech(mod.evaluateTechniques(earnAlreadyPassed, 'stock'), 'earningsrisk').dir === null);
check('crypto always abstains (no earnings calendar)', findTech(mod.evaluateTechniques(baseMetric({ daysToEarnings: 1 }), 'crypto'), 'earningsrisk').dir === null);
check('neutral vote dilutes conviction without asserting direction', findTech(mod.evaluateTechniques(earnTomorrow, 'stock'), 'earningsrisk').note.includes('gap risk'));

console.log('\n== evaluateTechniques wiring: ctx.reliabilityByRegime reaches reliabilityMultiplier through push(), keyed off m.structure ==');
const regimeMetric = baseMetric({ val: { upside: 20, recMean: 2, target: 120, source: 'street' }, structure: 1 }); // structure 1 -> regimeOf -> 'trending'
const withRegimeCtx = { reliabilityByRegime: { trending: { [`${regimeMetric.symbol}|valuation`]: { accuracy: 0.9, correct: 18, total: 20 } }, choppy: {} } };
const wNoRegime = findTech(mod.evaluateTechniques(regimeMetric, 'stock', {}, {}), 'valuation').w;
const wWithRegime = findTech(mod.evaluateTechniques(regimeMetric, 'stock', {}, withRegimeCtx), 'valuation').w;
check('a significant trending-regime record for this asset changes the technique weight vs. no regime data at all', wWithRegime !== wNoRegime, `${wNoRegime} vs ${wWithRegime}`);
check('the regime-boosted weight matches the expected multiplier exactly (1.1 base weight * clamp(0.5+0.9))', Math.abs(wWithRegime - 1.1 * mod.clamp(0.5 + 0.9, 0.5, 1.5)) < 1e-9, wWithRegime);

console.log('\n== sentiment technique: market-wide extremes take priority over per-asset noise ==');
const sentExtremeFear = baseMetric({});
const sentExtremeGreed = baseMetric({});
const sentPerAssetBullish = baseMetric({ sentimentScore: 0.5 });
const sentPerAssetBearish = baseMetric({ sentimentScore: -0.6 });
const sentWeakPerAsset = baseMetric({ sentimentScore: 0.1 });
const sentNothing = baseMetric({});
const sentFearOverridesBearishPerAsset = baseMetric({ sentimentScore: -0.5 }); // contradicts the market-wide read
check('crypto: market-wide extreme fear votes bullish (contrarian)', findTech(mod.evaluateTechniques(sentExtremeFear, 'crypto', undefined, { marketContext: { fearGreed: 15 } }), 'sentiment').dir === 1);
check('crypto: market-wide extreme greed votes bearish (contrarian)', findTech(mod.evaluateTechniques(sentExtremeGreed, 'crypto', undefined, { marketContext: { fearGreed: 88 } }), 'sentiment').dir === -1);
check('crypto: no market-wide extreme, strong bullish per-asset sentiment fires', findTech(mod.evaluateTechniques(sentPerAssetBullish, 'crypto', undefined, { marketContext: { fearGreed: 50 } }), 'sentiment').dir === 1);
check('crypto: no market-wide extreme, strong bearish per-asset sentiment fires', findTech(mod.evaluateTechniques(sentPerAssetBearish, 'crypto', undefined, { marketContext: { fearGreed: 50 } }), 'sentiment').dir === -1);
check('crypto: weak per-asset sentiment (below the 0.3 bar) stays neutral, not fabricated', findTech(mod.evaluateTechniques(sentWeakPerAsset, 'crypto', undefined, { marketContext: { fearGreed: 50 } }), 'sentiment').dir === 0);
check('crypto: neither market-wide nor per-asset data at all: abstains (null)', findTech(mod.evaluateTechniques(sentNothing, 'crypto', undefined, { marketContext: {} }), 'sentiment').dir === null);
check('crypto: a market-wide extreme wins even when per-asset sentiment disagrees', findTech(mod.evaluateTechniques(sentFearOverridesBearishPerAsset, 'crypto', undefined, { marketContext: { fearGreed: 15 } }), 'sentiment').dir === 1);

console.log('\n== sentiment technique (equities): VIX position, same contrarian read as elsewhere in this engine ==');
check('VIX near a recent extreme (spiking): bullish, fear already priced in', findTech(mod.evaluateTechniques(baseMetric({}), 'stock', undefined, { marketContext: { vixRangePos: 0.9 } }), 'sentiment').dir === 1);
check('VIX complacent near recent lows: bearish', findTech(mod.evaluateTechniques(baseMetric({}), 'stock', undefined, { marketContext: { vixRangePos: 0.05 } }), 'sentiment').dir === -1);
check('VIX mid-range: neutral', findTech(mod.evaluateTechniques(baseMetric({}), 'stock', undefined, { marketContext: { vixRangePos: 0.5 } }), 'sentiment').dir === 0);
check('no VIX data at all: abstains (null)', findTech(mod.evaluateTechniques(baseMetric({}), 'stock', undefined, { marketContext: {} }), 'sentiment').dir === null);

console.log('\n== compositeCall: one directional read per asset from the long/short pair ==');
check('a tie (long === short) has no falsifiable direction: null', mod.compositeCall({ long: 60, short: 60 }) === null);
check('long leading: dir 1, score is the long side', JSON.stringify(mod.compositeCall({ long: 70, short: 30 })) === JSON.stringify({ dir: 1, score: 70 }));
check('short leading: dir -1, score is the short side', JSON.stringify(mod.compositeCall({ long: 20, short: 55 })) === JSON.stringify({ dir: -1, score: 55 }));
check('no confluence result at all: null, not a crash', mod.compositeCall(null) === null);

console.log('\n== detectCallFlips: direction reversals in a symbol\'s own logged composite-call history (2026-08-22, the WLFI case -- called a bottom, then switched to breakdown risk a few hours later) ==');
const wlfiLikeRows = [
  { run_at: '2026-08-22T01:00:00Z', dir: 1, score: 62 },
  { run_at: '2026-08-22T02:00:00Z', dir: 1, score: 58 },
  { run_at: '2026-08-22T03:00:00Z', dir: 1, score: 55 },
  { run_at: '2026-08-22T06:00:00Z', dir: -1, score: 51 },
  { run_at: '2026-08-22T07:00:00Z', dir: -1, score: 49 }
];
const wlfiFlips = mod.detectCallFlips(wlfiLikeRows);
check('finds exactly the one real reversal, not the repeated same-direction rows around it', wlfiFlips.length === 1, JSON.stringify(wlfiFlips));
check('correctly identifies the direction change (bottomed/long -> breakdown-risk/short)', wlfiFlips[0].priorDir === 1 && wlfiFlips[0].newDir === -1, JSON.stringify(wlfiFlips));
check('carries the exact scores either side of the flip', wlfiFlips[0].priorScore === 55 && wlfiFlips[0].newScore === 51, JSON.stringify(wlfiFlips));
check('hoursBetween measures the real gap (03:00 -> 06:00 = 3h), not just "one row apart"', wlfiFlips[0].hoursBetween === 3, JSON.stringify(wlfiFlips));

check('no reversal at all: stable direction the whole time finds nothing', mod.detectCallFlips([
  { run_at: '2026-08-22T01:00:00Z', dir: 1, score: 60 },
  { run_at: '2026-08-22T02:00:00Z', dir: 1, score: 65 },
  { run_at: '2026-08-22T03:00:00Z', dir: 1, score: 70 }
]).length === 0);

const choppyFlips = mod.detectCallFlips([
  { run_at: '2026-08-22T01:00:00Z', dir: 1, score: 55 },
  { run_at: '2026-08-22T02:00:00Z', dir: -1, score: 52 },
  { run_at: '2026-08-22T03:00:00Z', dir: 1, score: 53 },
  { run_at: '2026-08-22T04:00:00Z', dir: -1, score: 54 }
]);
check('a genuinely whipsawing call finds every reversal, not just the first', choppyFlips.length === 3, JSON.stringify(choppyFlips));

const unsortedFlips = mod.detectCallFlips([
  { run_at: '2026-08-22T03:00:00Z', dir: -1, score: 51 },
  { run_at: '2026-08-22T01:00:00Z', dir: 1, score: 60 },
  { run_at: '2026-08-22T02:00:00Z', dir: 1, score: 58 }
]);
check('sorts chronologically internally regardless of input order', unsortedFlips.length === 1 && unsortedFlips[0].priorRunAt === '2026-08-22T02:00:00Z', JSON.stringify(unsortedFlips));

check('fewer than 2 rows: no crash, nothing to compare', mod.detectCallFlips([{ run_at: '2026-08-22T01:00:00Z', dir: 1, score: 60 }]).length === 0);
check('empty history: no crash', mod.detectCallFlips([]).length === 0);

console.log('\n== assetPredictionScore: DIRECTIONAL track record, measured against the no-skill baseline ==');
check('below MIN_RELIABILITY_SAMPLES directional outcomes: null, not a noisy guess', mod.assetPredictionScore('THIN', { 'THIN|composite': { correct: 5, total: 10 } }, {}) === null);
check('exactly one under the threshold (19 total): still null', mod.assetPredictionScore('W', { 'W|composite': { correct: 10, total: 19 } }, {}) === null);
const pooled = mod.assetPredictionScore('X', {
  'X|composite': { correct: 16, total: 20 },
  'X|reversal': { correct: 4, total: 5 },
  'X|dwell': { correct: 3, total: 5 }
}, { X: { hits: 8, total: 10 } });
// Range containment is no longer averaged in with the directional records: a
// band is BUILT to contain the price, so pooling it let containment carry the
// headline. The independent composite is 16/20 = 80; reversal and dwell are
// correlated inputs to it, so adding their 7/10 again would be double-counting.
check('uses the independent composite record only (16/20 = 80), never correlated component votes or range containment', pooled && pooled.score === 80 && pooled.samples === 20, JSON.stringify(pooled));
check('reports range containment separately rather than blending it into the score', pooled && pooled.range && pooled.range.containment === 80 && pooled.range.samples === 10, JSON.stringify(pooled && pooled.range));
const rangeOnly = mod.assetPredictionScore('Y', {}, { Y: { hits: 19, total: 20 } });
check('a symbol with ONLY range containment has no directional track record: null, not a 95 that reads as prediction accuracy', rangeOnly === null, JSON.stringify(rangeOnly));
const perfect = mod.assetPredictionScore('Z', { 'Z|composite': { correct: 25, total: 25 } }, {});
check('a perfect matured record scores 100, not a lower "cautious" number', perfect && perfect.score === 100 && perfect.samples === 25, JSON.stringify(perfect));

// Baseline-relative skill: the same raw accuracy means different things in
// different classes, which is the whole point of measuring against a measured
// no-skill line rather than a flat 0.5.
const apsBaselines = { 'crypto|all': { n_up: 40, n_flat: 20, n_down: 40 }, 'stock|all': { n_up: 60, n_flat: 5, n_down: 35 } };
const cryptoSkill = mod.assetPredictionScore('C', { 'C|composite': { correct: 30, total: 50, votes_up: 50, votes_down: 0 } }, {}, 'crypto', apsBaselines);
check('crypto 60% against a 40% up-baseline is a real +20pt edge, and proven', cryptoSkill && cryptoSkill.baseline === 40 && Math.abs(cryptoSkill.edge - 20) < 0.05 && cryptoSkill.proven, JSON.stringify(cryptoSkill));
const stockSkill = mod.assetPredictionScore('S', { 'S|composite': { correct: 30, total: 50, votes_up: 50, votes_down: 0 } }, {}, 'stock', apsBaselines);
check('the SAME 60% against a 60% up-baseline is no edge at all, and not proven', stockSkill && stockSkill.baseline === 60 && Math.abs(stockSkill.edge) < 0.05 && !stockSkill.proven, JSON.stringify(stockSkill));
check('an unmeasured class falls back to 0.5 rather than inventing a baseline', mod.assetPredictionScore('U', { 'U|composite': { correct: 30, total: 50 } }, {}, 'crypto', {}).baseline === 50);

console.log('\n== noSkillBaseline / skillOverBaseline: the three-way-outcome correction ==');
check('no measured distribution: falls back to a fair coin, preserving cold-start behavior', mod.noSkillBaseline(null, 10, 10) === 0.5);
check('too few observations to trust: still falls back to 0.5', mod.noSkillBaseline({ n_up: 5, n_flat: 5, n_down: 5 }, 10, 0) === 0.5);
const bDist = { n_up: 344, n_flat: 272, n_down: 384 };
check('an always-up technique is judged against P(up), not 0.5', Math.abs(mod.noSkillBaseline(bDist, 100, 0) - 0.344) < 0.001);
check('an always-down technique is judged against P(down)', Math.abs(mod.noSkillBaseline(bDist, 0, 100) - 0.384) < 0.001);
check('an evenly-split technique gets the blend of both', Math.abs(mod.noSkillBaseline(bDist, 50, 50) - 0.364) < 0.001);
check('no recorded mix: judged against the best constant call, the hardest honest bar', Math.abs(mod.noSkillBaseline(bDist, 0, 0) - 0.384) < 0.001);
check('44% accuracy where guessing scores 38.4% is a POSITIVE edge, not "below average"', mod.skillOverBaseline(44, 100, 0.384).edge > 0);
check('52% accuracy where guessing scores 52.1% is NOT an edge', mod.skillOverBaseline(52, 100, 0.521).edge < 0);
check('a thin lucky streak has a weaker lower bound than a deep one at the same rate', mod.skillOverBaseline(6, 8, 0.4).lowerEdge < mod.skillOverBaseline(20, 25, 0.4).lowerEdge);

console.log('\n== reliabilityWeight: reduces exactly to the old formula at a 0.5 baseline ==');
check('accuracy 0.5 at the old baseline is still a neutral 1.0 weight', mod.reliabilityWeight(0.5, 50) === 1);
check('small-record half-scale response is unchanged (0.8 -> 1.3)', Math.abs(mod.reliabilityWeight(0.8, 50) - 1.3) < 1e-9);
check('deep records retain the same bounded response instead of receiving an abrupt n=100 boost', Math.abs(mod.reliabilityWeight(0.8, 100) - 1.3) < 1e-9);
check('at a measured 0.384 baseline, 0.384 accuracy is the new neutral point', Math.abs(mod.reliabilityWeight(0.384, 50, 0.384) - 1) < 1e-9);
check('a 44% technique is rewarded above neutral where it used to be penalised', mod.reliabilityWeight(0.44, 50, 0.384) > 1 && mod.reliabilityWeight(0.44, 50) < 1);

console.log('\n== anti-signal silencing: reliably-wrong techniques stop voting ==');
// srbreak, live: 20.5% accurate over 346 outcomes against a ~36% baseline.
check('a deep record well below its baseline is silenced, not merely halved', mod.reliabilityWeight(0.205, 346, 0.36) === 0);
check('the old floor would have kept it voting at half weight', mod.reliabilityWeight(0.205, 346, 0.36) < 0.5);
// Thin records must never be silenced — that is noise, not evidence.
check('the same accuracy on a THIN record is down-weighted but never silenced — that is noise, not evidence', (() => { const w = mod.reliabilityWeight(0.205, 40, 0.36); return w > 0 && w < 1; })(), String(mod.reliabilityWeight(0.205, 40, 0.36)));
check('slightly below baseline is down-weighted but still heard', mod.reliabilityWeight(0.33, 300, 0.36) > 0 && mod.reliabilityWeight(0.33, 300, 0.36) < 1);
check('at baseline stays neutral', Math.abs(mod.reliabilityWeight(0.36, 300, 0.36) - 1) < 1e-9);
check('above baseline is still rewarded', mod.reliabilityWeight(0.50, 300, 0.36) > 1);
// Silencing is data-driven and reverses itself if the record recovers.
check('a recovered record is no longer silenced', mod.reliabilityWeight(0.45, 346, 0.36) > 0);
check('healthy records stay bounded and neutral-at-baseline under the old 0.5 baseline', Math.abs(mod.reliabilityWeight(0.8, 100) - 1.3) < 1e-9 && mod.reliabilityWeight(0.5, 50) === 1);

console.log('\n== discovery: family-corrected significance bar ==');
const disc = await import('./scripts/discovery.mjs');
check('inverse normal is accurate at the standard two-tailed 5% point', Math.abs(disc.normalQuantile(0.975) - 1.959964) < 1e-4, String(disc.normalQuantile(0.975)));
check('and at the 1% point this engine already uses elsewhere', Math.abs(disc.normalQuantile(0.995) - 2.575829) < 1e-4);
check('a single hypothesis gets the uncorrected 1% bar', Math.abs(disc.familyZBar(1) - 2.575829) < 1e-3);
// The correction is the whole defence against scanning 60 symbols.
check('60 hypotheses raise the bar from 2.58 to ~3.77', Math.abs(disc.familyZBar(60) - 3.7648) < 1e-3, String(disc.familyZBar(60)));
check('and 420 (60 symbols x 7 weekdays) raise it further still', disc.familyZBar(420) > disc.familyZBar(60));
check('the bar grows with family size, never shrinks', disc.familyZBar(500) > disc.familyZBar(100) && disc.familyZBar(100) > disc.familyZBar(10));

console.log('\n== overnight vs intraday decomposition ==');
// Two sessions: close 100 -> open 102 (overnight +2%), open 102 -> close 101.
const bars = [
  { date: '2026-01-01', open: 99, close: 100 },
  { date: '2026-01-02', open: 102, close: 101 },
  { date: '2026-01-03', open: 103, close: 104 }
];
const split = disc.overnightVsIntradaySamples(bars);
check('overnight is measured previous close -> open', Math.abs(split.overnight[0].value - 2) < 1e-9, JSON.stringify(split.overnight[0]));
check('intraday is measured open -> close', Math.abs(split.intraday[0].value - (101/102-1)*100) < 1e-9);
check('the first bar has no previous close and is skipped', split.overnight.length === 2);
check('a bar with no open is skipped rather than assumed', disc.overnightVsIntradaySamples([{ date: 'a', close: 100 }, { date: 'b', open: null, close: 101 }]).overnight.length === 0);
// Splits and bad ticks look like enormous overnight gaps.
check('an implausible >50% gap is dropped as a split or bad bar', disc.overnightVsIntradaySamples([{ date: 'a', close: 100 }, { date: 'b', open: 300, close: 301 }]).overnight.length === 0);

console.log('\n== day-of-week split ==');
const dowBars = Array.from({ length: 30 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 0, 5 + i));
  return { date: d.toISOString().slice(0, 10), close: 100 + i };
});
const mon = disc.dayOfWeekSamples(dowBars, 1);
check('Monday returns are separated from every other weekday', mon.on.length > 0 && mon.off.length > 0);
check('and the two sides are disjoint and complete', mon.on.length + mon.off.length === 29);

console.log('\n== turn-of-month, conditioned on how the month actually went ==');
// A month that rises through its first 20 sessions then falls in the last 3.
const tomBars = [];
for (let d = 1; d <= 23; d++) {
  tomBars.push({ date: `2026-01-${String(d).padStart(2,'0')}`, close: d <= 20 ? 100 + d : 120 - (d - 20) * 3 });
}
// Two months: January rises through its head, February falls through its.
const tomTwo = [...tomBars];
for (let d = 1; d <= 23; d++) {
  tomTwo.push({ date: `2026-02-${String(d).padStart(2,'0')}`, close: d <= 20 ? 120 - d : 100 + (d - 20) * 3 });
}
const tomBull = disc.turnOfMonthSamples(tomTwo, 3, true);
check('the bullish month contributes its closing window to sample A', tomBull.a.length === 3);
check('and the bearish month contributes ITS closing window to sample B', tomBull.b.length === 3);
// The bug this replaced: comparing the closing window against the same
// month's head, which was selected on, guarantees a result.
check('both samples are closing-window returns, never a selected head', tomBull.a.every((p) => Number(p.date.slice(8)) > 20) && tomBull.b.every((p) => Number(p.date.slice(8)) > 20), JSON.stringify({a:tomBull.a.map(p=>p.date),b:tomBull.b.map(p=>p.date)}));
check('asking for bearish swaps which month lands in which sample', (() => { const r = disc.turnOfMonthSamples(tomTwo, 3, false); return r.a.length === 3 && r.a.every((p) => p.date.startsWith('2026-02')); })());
check('a stub month too short to have a real head is skipped entirely', disc.turnOfMonthSamples([{date:'2026-03-01',close:100},{date:'2026-03-02',close:101}], 3, true).a.length === 0);

console.log('\n== monthly returns and run-reversal ==');
const mkMonths = (vals) => {
  const bars = [];
  vals.forEach((v, i) => {
    const m = String(i + 1).padStart(2, '0');
    for (let d = 1; d <= 20; d++) bars.push({ date: `2026-${m}-${String(d).padStart(2,'0')}`, close: 100 * (1 + (v / 100) * (d - 1) / 19) });
  });
  return bars;
};
const mr = disc.monthlyReturns(mkMonths([10, -5, 8]));
check('one monthly return per month, first close to last', mr.length === 3);
check('signs match the constructed months', Math.sign(mr[0].value) === 1 && Math.sign(mr[1].value) === -1);
check('a month with too few sessions is dropped rather than annualised from noise', disc.monthlyReturns([{date:'2026-01-01',close:100},{date:'2026-01-02',close:101}]).length === 0);

const series = [-3,-2,5,-4,-1,7,1,2,-2,-3,9,-1,-2,6].map((v,i)=>({ month:`2026-${String(i+1).padStart(2,'0')}`, value:v }));
const afterTwoDown = disc.runReversalFromSeries(series, 2, true);
check('months following two consecutive down months are isolated', afterTwoDown.a.length > 0 && afterTwoDown.b.length > 0);
check('every "after" month genuinely follows two down months', afterTwoDown.a.every((p) => {
  const i = series.findIndex((m) => m.month === p.date);
  return i >= 2 && series[i-1].value < 0 && series[i-2].value < 0;
}));
check('the two sides partition the series with nothing counted twice', afterTwoDown.a.length + afterTwoDown.b.length === series.length);

console.log('\n== class composite: the month is the unit, not the symbol-month ==');
// Three near-identical coins. Pooling them would claim 3x the evidence for
// what is really one observation per month — the correlation trap.
const three = {
  A: { assetClass: 'crypto', bars: mkMonths([10, -5, 8]) },
  B: { assetClass: 'crypto', bars: mkMonths([11, -4, 9]) },
  C: { assetClass: 'crypto', bars: mkMonths([9, -6, 7]) }
};
const comp = disc.classMonthlySeries(three, 'crypto');
check('three correlated coins collapse to one series of months, not three', comp.length === 3, JSON.stringify(comp.map(c=>c.month)));
check('the composite averages within each month', Math.abs(comp[0].value - (disc.monthlyReturns(three.A.bars)[0].value + disc.monthlyReturns(three.B.bars)[0].value + disc.monthlyReturns(three.C.bars)[0].value)/3) < 1e-9);
check('a different asset class is excluded', disc.classMonthlySeries(three, 'stock').length === 0);
check('a month with too few contributing symbols is dropped', disc.classMonthlySeries({ A: three.A }, 'crypto').length === 0);

console.log('\n== out-of-sample lifecycle: the guard that makes per-symbol mining safe ==');
const entry = { discovery_effect: 0.5, status: 'provisional' };
const many = (v, n) => Array.from({ length: n }, (_, i) => ({ date: 'd' + i, value: v + (i % 3) * 0.01 }));
check('too little new data yields no verdict at all, never a guess', disc.evaluateOutOfSample(entry, { a: many(1, 5), b: many(0, 5) }).verdict === 'insufficient');
const held = disc.evaluateOutOfSample(entry, { a: many(1, 80), b: many(0, 80) });
check('a pattern still pointing the same way out-of-sample is held', held.verdict === 'held', JSON.stringify(held));
const flipped = disc.evaluateOutOfSample(entry, { a: many(0, 80), b: many(1, 80) });
check('one now pointing the OTHER way is contradicted', flipped.verdict === 'contradicted', JSON.stringify(flipped));
check('provisional is promoted only by out-of-sample evidence', disc.nextStatus('provisional', 'held') === 'confirmed');
check('inconclusive leaves status untouched rather than promoting on silence', disc.nextStatus('provisional', 'inconclusive') === 'provisional');
check('insufficient data never promotes', disc.nextStatus('provisional', 'insufficient') === 'provisional');
// The dangerous case: something already trusted that quietly stops working.
check('even a CONFIRMED finding is demoted when contradicted', disc.nextStatus('confirmed', 'contradicted') === 'decayed');

console.log('\n== live triggers: only confirmed setups, only when actually live ==');
const confirmedRun = {
  hypothesis: 'run-reversal|crypto|2|down', family: 'run-reversal', status: 'confirmed', trade_decision: 'confirmed',
  asset_class: 'crypto', symbol: null, discovery_effect: 4.2, discovery_z: 3.1, discovery_n: 14,
  discovered_at: '2026-01-01T00:00:00Z', oos_n: 30
};
const downThenDown = (vals) => {
  const bars = [];
  vals.forEach((v, i) => {
    const m = String(i + 1).padStart(2, '0');
    for (let d = 1; d <= 20; d++) bars.push({ date: `2026-${m}-${String(d).padStart(2,'0')}`, close: 100 * (1 + (v / 100) * (d - 1) / 19) });
  });
  return { assetClass: 'crypto', bars };
};
// Last two closed months both negative -> setup is live.
const liveBooks = { A: downThenDown([5, -4, -3]), B: downThenDown([6, -5, -2]), C: downThenDown([4, -3, -4]) };
const fired = disc.evaluateLiveTriggers([confirmedRun], liveBooks, '2026-04-02T06:00:00Z');
check('two consecutive down months fires the reversal setup', fired.length === 1 && fired[0].kind === 'run-reversal', JSON.stringify(fired.map(f=>f.kind)));
check('the alert names the actual months, not just the rule', /2026-02/.test(fired[0].detail) && /2026-03/.test(fired[0].detail), fired[0].detail);
// Last month positive -> run broken, must not fire.
const notLive = { A: downThenDown([5, -4, 3]), B: downThenDown([6, -5, 2]), C: downThenDown([4, -3, 4]) };
check('a broken run does not fire', disc.evaluateLiveTriggers([confirmedRun], notLive, '2026-04-02T06:00:00Z').length === 0);
// The core discipline: provisional findings never alert.
check('a PROVISIONAL finding never fires a live trigger', disc.evaluateLiveTriggers([{ ...confirmedRun, status: 'provisional' }], liveBooks, '2026-04-02T06:00:00Z').length === 0);
check('a DECAYED finding never fires either', disc.evaluateLiveTriggers([{ ...confirmedRun, status: 'decayed' }], liveBooks, '2026-04-02T06:00:00Z').length === 0);

const confirmedDow = {
  hypothesis: 'day-of-week|AAPL|4', family: 'day-of-week', status: 'confirmed', trade_decision: 'confirmed',
  asset_class: 'stock', symbol: 'AAPL', discovery_effect: -0.31, discovery_z: 3.9, discovery_n: 400,
  discovered_at: '2026-01-01T00:00:00Z', oos_n: 40
};
// 2026-09-03 is a Thursday.
const thu = disc.evaluateLiveTriggers([confirmedDow], {}, '2026-09-03T06:00:00Z');
check('a confirmed Thursday effect fires on a Thursday', thu.length === 1 && /Thursday/.test(thu[0].detail), JSON.stringify(thu));
check('and says which way it has historically gone', /-0.31/.test(thu[0].expectation), thu[0].expectation);
check('it does not fire on other weekdays', disc.evaluateLiveTriggers([confirmedDow], {}, '2026-09-04T06:00:00Z').length === 0);

console.log('\n== best trading hours: DST-aware slots and session labels ==');
check('a plain slot reads as its own timezone', mod.slotLabel('hour_utc_09') === '09:00 UTC');
// The whole point of exchange-local slots: name the boundary, not the offset.
check('the US close is named, not left as a bare hour', mod.slotLabel('hour_et_16') === 'NYSE close (16:00 ET)');
check('midnight ET and midnight UTC are both named', mod.slotLabel('hour_et_00') === 'midnight ET (00:00 ET)' && mod.slotLabel('hour_utc_00') === 'midnight UTC (00:00 UTC)');
check('London and Tokyo sessions are named too', mod.slotLabel('hour_ldn_08') === 'LSE open (08:00 London)' && mod.slotLabel('hour_tyo_09') === 'TSE open (09:00 Tokyo)');
check('an unnamed hour still labels cleanly', mod.slotLabel('hour_tyo_03') === '03:00 Tokyo');
check('the currently-running slot reads as 0 minutes away', mod.minutesUntilSlot('hour_utc_20', '2026-08-30T20:14:00Z') === 0);
check('later today counts down correctly', mod.minutesUntilSlot('hour_utc_20', '2026-08-30T19:40:00Z') === 20);
check('a slot already past wraps to tomorrow, never negative', mod.minutesUntilSlot('hour_utc_09', '2026-08-30T20:40:00Z') === 740);
// 16:00 ET is 20:00 UTC in summer and 21:00 UTC in winter. Resolving the
// countdown in the slot's OWN zone is what stops that being an hour wrong.
check('an ET slot resolves against New York time in summer (EDT)', mod.minutesUntilSlot('hour_et_16', '2026-07-15T19:30:00Z') === 30, String(mod.minutesUntilSlot('hour_et_16', '2026-07-15T19:30:00Z')));
check('and against New York time in winter (EST), an hour later in UTC', mod.minutesUntilSlot('hour_et_16', '2026-01-15T20:30:00Z') === 30, String(mod.minutesUntilSlot('hour_et_16', '2026-01-15T20:30:00Z')));
check('a malformed slot returns null rather than a wrong number', mod.minutesUntilSlot('dow_utc_4', '2026-08-30T20:00:00Z') === null);

// Modelled on the real measurement: BTC's strongest hour is 20:00 UTC at
// +0.045%/hr, which is REAL but smaller than a round trip.
const edgePayload = {
  todEdge: { BTC: {
    buyHour: { slot: 'hour_utc_20', n: 2532, meanPct: 0.0454, t: 3.41, winRate: 53.5, h1: 0.06, h2: 0.031 },
    sellHour: { slot: 'hour_utc_22', n: 2533, meanPct: -0.0289, t: -3.4, winRate: 47.0, h1: -0.031, h2: -0.027 }
  } },
  highAccuracy: [], crypto: { breakout: [{ symbol: 'BTC', price: 100 }] }, stocks: {}
};
const withHours = mod.attachBestHours(edgePayload, '2026-08-30T19:55:00Z');
check('attaches a best-hours read for a covered asset', !!withHours.bestHours['crypto|BTC']);
const btcH = withHours.bestHours['crypto|BTC'];
check('labels the up hour and counts down to it', btcH.buy.label === '20:00 UTC' && btcH.buy.minutesUntil === 5, JSON.stringify({l:btcH.buy.label,m:btcH.buy.minutesUntil}));
check('carries the down hour too', btcH.sell.label === '22:00 UTC');
// The honesty flag: a real edge that still loses to fees must say so.
check('a 0.045%/hr edge is correctly flagged as NOT beating a ~0.12% round trip', btcH.buy.beatsCosts === false);
check('and the assumed cost travels with it so the claim is checkable', btcH.assumedRoundTripCostPct > 0);
check('a genuinely large edge would clear the cost bar', mod.attachBestHours({ ...edgePayload, todEdge: { BTC: { buyHour: { slot: 'hour_utc_20', n: 2532, meanPct: 0.9, t: 5, winRate: 60 }, sellHour: null } } }, '2026-08-30T19:55:00Z').bestHours['crypto|BTC'].buy.beatsCosts === true);
check('no measured edge at all: payload is returned untouched', mod.attachBestHours({ crypto: {}, stocks: {} }, '2026-08-30T19:55:00Z').bestHours === undefined);

console.log('\n== best-hour alerts fire BEFORE the window, once per day ==');
const dueNow = mod.dueBestHourAlerts(withHours.bestHours, '2026-08-30T19:55:00Z', {});
check('an hour opening in 5 minutes is due', dueNow.length === 1 && dueNow[0].kind === 'buy', JSON.stringify(dueNow.map(d=>d.kind)));
check('an alert already sent today is not repeated', mod.dueBestHourAlerts(withHours.bestHours, '2026-08-30T19:55:00Z', { [dueNow[0].stateKey]: 1 }).length === 0);
check('the same window on a NEW day is due again', mod.dueBestHourAlerts(mod.attachBestHours(edgePayload, '2026-08-31T19:55:00Z').bestHours, '2026-08-31T19:55:00Z', { [dueNow[0].stateKey]: 1 }).length === 1);
check('too far ahead is not yet due', mod.dueBestHourAlerts(mod.attachBestHours(edgePayload, '2026-08-30T19:20:00Z').bestHours, '2026-08-30T19:20:00Z', {}).length === 0);
// Once the window is already running the alert is useless, so it must not fire.
check('an hour already in progress does NOT alert — too late to act on', mod.dueBestHourAlerts(mod.attachBestHours(edgePayload, '2026-08-30T20:10:00Z').bestHours, '2026-08-30T20:10:00Z', {}).length === 0);

console.log('\n== day zones: today\'s forecast top/bottom for the always-tracked coins ==');
{
  const zone = (open, upPct, downPct) => ({ open, top: open * (1 + upPct / 100), bottom: open * (1 - downPct / 100),
    upLog: Math.log(1 + upPct / 100), downLog: -Math.log(1 - downPct / 100) });
  // XLM is busy (volume 1.8x so far) and down more than its usual daily fall (2%), so its low pushes.
  const zones = { date: '2026-10-02', bySymbol: { BTC: zone(85000, 1, 1), ETH: zone(2700, 1.5, 1.2),
    XLM: { ...zone(0.22, 2, 2), volumeSoFar: { ratio: 1.8, throughHourUtc: 17 }, medianDownPct: 2 }, HYPE: zone(88, 2.5, 2) } };
  const px = (b, e, x, h) => ({ BTC: { price: b }, ETH: { price: e }, XLM: { price: x }, HYPE: { price: h } });
  const above = px(86000, 2750, 0.215, 88);              // BTC and ETH above their tops, XLM below its bottom
  const lowQuotes = { XLM: { price: 0.215, dayLow: 0.2145, dayRatio: 1.8, hourRatio: 1, source: 'binance-spot' } };
  const early = mod.dueDayZoneAlerts(zones, above, '2026-10-02T17:55:00Z', {}, lowQuotes);
  check('before 18:00 UTC no top is due, however far price has gone, but the low side is (any hour)',
    JSON.stringify(early.map(d => `${d.symbol}|${d.side}|${d.stage}`)) === JSON.stringify(['XLM|bottom|at']), JSON.stringify(early));
  const due = mod.dueDayZoneAlerts(zones, above, '2026-10-02T18:05:00Z', {}, lowQuotes);
  check('from 18:00 UTC a coin at or beyond a level is due, each side on its own',
    JSON.stringify(due.map(d => `${d.symbol}|${d.side}`).sort()) === JSON.stringify(['BTC|top', 'ETH|top', 'XLM|bottom']), JSON.stringify(due));
  check('a coin inside both levels is not due', !due.some(d => d.symbol === 'HYPE'));
  check('yesterday\'s levels never fire today', mod.dueDayZoneAlerts(zones, above, '2026-10-03T18:05:00Z').length === 0);
  check('a side already pushed today is not repeated', mod.dueDayZoneAlerts(zones, above, '2026-10-02T19:00:00Z', { '2026-10-02|BTC|top': 1 }).every(d => !(d.symbol === 'BTC' && d.side === 'top')));
  check('a missing live price never fires', mod.dueDayZoneAlerts(zones, { BTC: { price: null } }, '2026-10-02T18:05:00Z').length === 0);
  check('the minutes left in the UTC day are measured from the tick', due[0].minutesLeft === 355);

  const one = mod.dayZoneNotification([due.find(d => d.symbol === 'BTC')]);
  check('one coin: a plain title naming the coin and the side', one.title === "BTC at today's forecast top", one.title);
  check('every push says it is not a top signal and quotes what followed, by volume',
    /Not a top signal/.test(one.message) && /near the day's high 35% on light, 29% on normal, 23% on heavy volume/.test(one.message)
    && /kept rising into the close/.test(one.message) && /Open interest and taker buying made no reliable difference/.test(one.message), one.message);
  check('without a fresh volume reading it quotes the overall odds, in the coin\'s own terms',
    /went a median \+0\.48% further, 1 in 4 beyond \+0\.95%, and closed the day back below the level 23% of the time/.test(one.message), one.message);
  const withVol = (ratio, through, vs = 1) => ({ date: '2026-10-02', bySymbol: { BTC: { ...zone(85000, 1, 1), volumeSoFar: { ratio, throughHourUtc: through }, vsMedian: { up: vs, down: vs } } } });
  const groupOf = (ratio, through, at = '2026-10-02T18:05:00Z') => mod.dueDayZoneAlerts(withVol(ratio, through), { BTC: { price: 86000 } }, at)[0].volumeGroup;
  check('volume so far picks the odds: under 1x light, 1-2x normal, 2x and up heavy',
    groupOf(0.7, 17) === 'light' && groupOf(1.4, 17) === 'normal' && groupOf(2.0, 17) === 'heavy', [groupOf(0.7, 17), groupOf(1.4, 17), groupOf(2.0, 17)].join());
  check('a volume reading more than two hours old is not used', groupOf(3, 15, '2026-10-02T18:05:00Z') === 'all');
  const heavy = mod.dayZoneNotification(mod.dueDayZoneAlerts(withVol(2.4, 17, 1.09), { BTC: { price: 86000 } }, '2026-10-02T18:05:00Z'));
  check('a heavy-volume push says so and quotes the heavy-volume odds',
    /Volume so far 2\.4x normal for the time of day \(heavy\)/.test(heavy.message) && /back below the level 16% of the time/.test(heavy.message), heavy.message);
  check('a level set wider than the 60-day median move says by how much', /level 9% wider than its 60-day median move/.test(heavy.message), heavy.message);
  const narrow = mod.dayZoneNotification(mod.dueDayZoneAlerts(withVol(0.8, 17, 0.88), { BTC: { price: 86000 } }, '2026-10-02T18:05:00Z'));
  check('a narrower one says narrower', /level 12% narrower than its 60-day median move/.test(narrow.message), narrow.message);
  const quiet = mod.dayZoneNotification(mod.dueDayZoneAlerts(withVol(0.8, 17, 1.03), { BTC: { price: 86000 } }, '2026-10-02T18:05:00Z'));
  check('under 5% either way the adjustment goes unmentioned', !/than its 60-day median move/.test(quiet.message), quiet.message);
  const v2 = { date: '2026-10-02', bySymbol: { BTC: { ...zone(85000, 1, 1), activity: { multiplier: 1.3 } } } };
  check('an older (v2) payload without vsMedian still alerts and claims no adjustment',
    !/than its 60-day median move/.test(mod.dayZoneNotification(mod.dueDayZoneAlerts(v2, { BTC: { price: 86000 } }, '2026-10-02T18:05:00Z')).message));
  const many = mod.dayZoneNotification(due);
  check('several coins on one tick share one push, the buy side named first as the low for the day', many.title === 'Buy watch: XLM $0.2150 near the low for the day | Forecast top: BTC, ETH', many.title);
  check('the push gives the actual traded low beside the forecast low', /Low so far \$0\.2145, forecast low \$0\.2156\./.test(many.message));
  check('a low push names the forecast low, says why it is busy, and never calls a bottom',
    /XLM \$0\.2150, -2\.27% today on 1\.8x normal volume\./.test(many.message)
    && /Not a bottom call, not financial advice\./.test(many.message), many.message);
  check('the low side is listed before the tops in the body', many.message.indexOf('XLM') < many.message.indexOf('BTC'));
  const all8 = {}; const big = {};
  for (const s of ['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB']) { all8[s] = { ...zone(100, 1, 1), volumeSoFar: { ratio: 2.5, throughHourUtc: 17 }, lastHour: { ratio: 3.4, throughHourUtc: 17 }, medianDownPct: 0.75, vsMedian: { up: 3.7, down: 4 } }; big[s] = { price: 150 }; }
  const worst = mod.dayZoneNotification(mod.dueDayZoneAlerts({ date: '2026-10-02', bySymbol: all8 }, big, '2026-10-02T18:05:00Z'));
  check('all eight coins at once still fit one ntfy message (4,096 bytes)', new TextEncoder().encode(worst.message).length < 4096, String(worst.message.length));
  const mixed8 = {};
  ['BTC', 'ETH', 'SOL'].forEach(k => { mixed8[k] = { price: 98.9 }; });          // at the low (bottom 99)
  ['XLM', 'XRP', 'HYPE'].forEach(k => { mixed8[k] = { price: 99.2 }; });         // near it (near level ~99.25)
  ['HBAR', 'ARB'].forEach(k => { mixed8[k] = { price: 150 }; });                 // above the top
  const confirmed = Object.fromEntries(Object.entries(mixed8).map(([s, q]) => [s, { ...q, dayLow: q.price, dayRatio: 2.5, hourRatio: 3.4, source: 'binance-spot' }]));
  const worstLow = mod.dayZoneNotification(mod.dueDayZoneAlerts({ date: '2026-10-02', bySymbol: all8 }, mixed8, '2026-10-02T18:05:00Z', {}, confirmed));
  check('eight coins across all three kinds still fit one ntfy message', new TextEncoder().encode(worstLow.message).length < 4096, String(worstLow.message.length));
  check('...with every coin named in the title', worstLow.title === 'Buy watch: BTC, ETH, SOL, HYPE, XLM, XRP near the low for the day | Forecast top: ARB, HBAR', worstLow.title);
  check('replay coins get a reference based on the median gap; HYPE (not replayed) does not',
    /BTC \$98\.900[^\n]*Typical final low today \$97\.969 \(2025 tests\)\./.test(worstLow.message)
    && !/HYPE[^\n]*Typical final low/.test(worstLow.message), worstLow.message);

  console.log('  -- NEAR (Kwame 2026-12-07: "add NEAR to the alerts too")');
  check('NEAR gets day zones and pushes without joining the favorites board list',
    mod.DAY_ZONE_SYMBOLS.has('NEAR') && !mod.FAVORITE_SYMBOLS.has('NEAR') && [...mod.FAVORITE_SYMBOLS].every(s => mod.DAY_ZONE_SYMBOLS.has(s)));
  const all9 = { ...all8, NEAR: all8.BTC }, mixed9 = { ...mixed8, NEAR: { price: 98.9 } };
  const confirmed9 = { ...confirmed, NEAR: { ...confirmed.BTC } };
  const worst9 = mod.dayZoneNotification(mod.dueDayZoneAlerts({ date: '2026-10-02', bySymbol: all9 }, mixed9, '2026-10-02T18:05:00Z', {}, confirmed9));
  check('nine coins, NEAR included, still fit one ntfy message', new TextEncoder().encode(worst9.message).length < 4096, String(worst9.message.length));
  check('NEAR quotes its own 2025 replay with n, beside the seven-coin line',
    /; NEAR alone At\/below forecast low 61% \(14\/23\)\./.test(worst9.message)
    && /Within 1% of the day's final low in 2025 tests \(from 18:00 UTC\): .*At\/below forecast low 52% \(81\/155\)/.test(worst9.message), worst9.message);
  const nearOnly = mod.dayZoneNotification(mod.dueDayZoneAlerts({ date: '2026-10-02', bySymbol: { NEAR: all8.BTC } }, {}, '2026-10-02T09:05:00Z', {},
    { NEAR: { price: 98.9, dayLow: 98.9, dayRatio: 2, hourRatio: 1, source: 'binance-spot' } }));
  check('a NEAR-only push does not borrow the seven-coin figures',
    /2025 tests \(before 18:00 UTC\): NEAR alone At\/below forecast low 17% \(14\/81\)\./.test(nearOnly.message) && !/513/.test(nearOnly.message), nearOnly.message);
  const nearReads = [];
  await mod.fetchDayZoneLowQuotes({ date: '2026-10-02', bySymbol: { NEAR: { ...all8.BTC, source: 'binance-spot' } } }, '2026-10-02T09:05:00Z',
    async (url) => { nearReads.push(url); return url.includes('/ticker/price') ? [] : []; });
  check('the five-minute watch asks the exchange for NEAR', nearReads.some(u => decodeURIComponent(u).includes('NEARUSDT')), JSON.stringify(nearReads));

  const zoneCalls = [];
  global.fetch = async (url, init) => { zoneCalls.push({ url: String(url), init }); return { ok: true, status: 200 }; };
  class CountingKV extends MockKV { constructor() { super(); this.gets = 0; } async get(k) { this.gets++; return super.get(k); } }
  const zenv = { NTFY_TOPIC: 'topic', FCS_CACHE: new CountingKV() };
  check('a quiet tick touches neither KV nor ntfy',
    await mod.dispatchDayZoneAlerts(zenv, { dayZones: zones }, { crypto: px(85000, 2700, 0.22, 88) }, '2026-10-02T18:05:00Z') === 0
    && zenv.FCS_CACHE.gets === 0 && zoneCalls.length === 0);
  check('with forecast tops off, only the lows are sent', await (async () => {
    const quiet = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV() };
    const all = mod.dueDayZoneAlerts(zones, above, '2026-10-02T18:05:00Z', {}, lowQuotes), lows = all.filter(d => d.side === 'bottom').length;
    return all.length > lows && await mod.dispatchDayZoneAlerts(quiet, { dayZones: zones }, { crypto: above }, '2026-10-02T18:05:00Z', async () => lowQuotes, { tops: false }) === lows;
  })());
  zoneCalls.length = 0;
  const sentN = await mod.dispatchDayZoneAlerts(zenv, { dayZones: zones }, { crypto: above }, '2026-10-02T18:05:00Z', async () => lowQuotes);
  check('three alerts on one tick go out as ONE push', sentN === 3 && zoneCalls.length === 1 && zoneCalls[0].url.endsWith('/topic'), String(zoneCalls.length));
  await mod.dispatchDayZoneAlerts(zenv, { dayZones: zones }, { crypto: above }, '2026-10-02T18:10:00Z', async () => lowQuotes);
  check('the next tick does not repeat them', zoneCalls.length === 1);
  check('the state outlives the UTC day it covers', zenv.FCS_CACHE.ttls.get('signals:day-zone-alert-state') === 30 * 3600);
}

console.log('\n== day zones: a long watch at the forecast and traded lows ==');
{
  const iso = '2026-10-02T01:05:00Z', start = Date.parse('2026-10-02T00:00:00Z');
  const z = { open: 100, bottom: 98, top: 105, medianDownPct: 1.5, source: 'binance-spot',
    volumeNorms: Array.from({ length: 24 }, (_, h) => ({ hour: 100, day: 100 * (h + 1) })) };
  const zones = { date: iso.slice(0, 10), bySymbol: { BTC: z } };
  const q = (price, dayLow = price) => ({ price, dayLow, source: z.source, dayRatio: 1, hourRatio: 2 });
  const due = (quote, fired = {}, now = iso) => mod.dueDayZoneAlerts(zones, {}, now, fired, { BTC: quote });
  check('a provider outage cannot turn the hourly dashboard fallback into a low alert',
    !mod.dueDayZoneAlerts(zones, { BTC: { price: 97 } }, iso).length);
  check('a current quote above the forecast band or well off the session low stays quiet',
    !due(q(99)).length && !due(q(97, 90)).length);
  check('a quiet touch does not push, and a busy retest qualifies', !due({ ...q(98), hourRatio: 1 }).length && due(q(98))[0]?.stage === 'at');
  check('a qualifying approach remains available before touching', due(q(98.4))[0]?.stage === 'near');
  check('the big-move limit still applies', !mod.dueDayZoneAlerts({ ...zones, bySymbol: { BTC: { ...z, medianDownPct: 3 } } }, {}, iso, {}, { BTC: q(98) }).length);
  check('yesterday’s forecast cannot fire at the new UTC open', !due(q(97), {}, '2026-10-03T00:01:00Z').length);
  const old = { '2026-10-02|BTC|bottom': 123 };
  check('legacy timestamp claims suppress repeats and supply no invented follow-up price', !due(q(95), old).length && !due(q(98.4), old).length);
  const legacy = { lastHour: { throughHourUtc: 0, ratio: 2 }, volumeSoFar: null };
  check('old hourly builds still work, and stale or future activity cannot open their gate', mod.dayZoneActivity(legacy, [], 1).hourRatio === 2
    && mod.dayZoneActivity(legacy, [], 3).hourRatio === 0 && mod.dayZoneActivity(legacy, [], 0).hourRatio === 0);
  const makeBars = (price, volume = 10) => Array.from({ length: 13 }, (_, i) =>
    [start + i * 300000, price, price, i === 12 ? volume : 2, 1]);
  // The last full hour was quiet, the new selloff consumed 2x an entire normal hour in five minutes.
  const bars = makeBars(98, 200);
  const quote = mod.dayZoneQuoteFromBars(z, bars, start + 65 * 60000);
  check('the live five-minute burst can qualify before the next hourly build', quote?.hourRatio === 2 && due(quote)[0]?.stage === 'at');
  check('a quiet partial hour is never extrapolated to a busy one', !due(mod.dayZoneQuoteFromBars(z, makeBars(98, 20), start + 65 * 60000)).length);
  check('stale prints, a missing slot and a missing current-day open cannot claim a stage',
    !mod.dayZoneQuoteFromBars(z, bars, start + 68 * 60000) && !mod.dayZoneQuoteFromBars(z, bars.filter((_, i) => i !== 4), start + 65 * 60000)
    && !mod.dayZoneQuoteFromBars(z, bars.slice(1), start + 65 * 60000));
  const firstHour = mod.dayZoneQuoteFromBars(z, [[start, 98, 98, 200, 1]], start + 300000);
  check('a busy first hour can qualify as soon as today’s zone is published', firstHour?.hourRatio === 2 && firstHour.dayRatio === 2);
  const sources = { ...zones, bySymbol: { BTC: z, ETH: z, HYPE: { ...z, source: 'hyperliquid-perp' } } };
  const reads = [];
  const fetcher = async (url, opts) => {
    reads.push(url);
    if (url.includes('/ticker/price')) return [{ symbol: 'BTCUSDT', price: '98' }, { symbol: 'ETHUSDT', price: '102' }];
    if (url.includes('/klines')) return bars.map(([t,l,c,v,n]) => [t, c, c, l, c, 0, 0, v, n]);
    if (JSON.parse(opts.body).req.coin !== 'HYPE') throw new Error('unexpected coin');
    return bars.map(([t,l,c,v,n]) => ({ t,l,c,v:v/c,n,s:'HYPE',i:'5m' }));
  };
  const live = await mod.fetchDayZoneLowQuotes(sources, iso, fetcher);
  check('the prefilter batches spot coins and confirms candidates on their forecast venue',
    reads.length === 3 && live.BTC.price === 98 && live.HYPE.price === 98 && !live.ETH && live.HYPE.source === 'hyperliquid-perp');
  check('a failed spot call leaves the independent perp quote available', (await mod.fetchDayZoneLowQuotes(sources, iso,
    (url, opts) => url.includes('/ticker/price') ? Promise.reject(new Error('spot unavailable')) : fetcher(url, opts))).HYPE?.price === 98);

  const env = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV() };
  const dispatch = quote => mod.dispatchDayZoneAlerts(env, { dayZones: zones }, {}, iso, async () => ({ BTC: quote }));
  let status = 503;
  const posts = [];
  global.fetch = async (url, init) => { posts.push(init); return new Response('', { status }); };
  check('a rejected push leaves both stages eligible', await dispatch(q(98)) === 0 && !env.FCS_CACHE.store.size);
  status = 200;
  check('a retry after a rebound does not send an expired price', await dispatch(q(99)) === 0 && posts.length === 1);
  check('a fresh approach and later touch each send once',
    await dispatch(q(98.4)) === 1 && await dispatch(q(98.3)) === 0 && await dispatch(q(98)) === 1 && await dispatch(q(98.4)) === 0);
  check('a further small dip stays quiet and a materially lower price on the same day gets one follow-up',
    await dispatch(q(96.2)) === 0 && await dispatch(q(96)) === 1 && await dispatch(q(93)) === 0);
  check('the follow-up names the earlier quoted price and the observed UTC low',
    /Previous alert \$98.000/.test(posts.at(-1).body) && /Low so far \$96.000/.test(posts.at(-1).body));
  const direct = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV() };
  let transportAttempts = 0;
  global.fetch = async () => { if (!transportAttempts++) throw new Error('transport failed'); return new Response('ok'); };
  const directPush = price => mod.dispatchDayZoneAlerts(direct, { dayZones: zones }, {}, iso, async () => ({ BTC: q(price) }));
  check('a transport failure retries while in range and a direct touch claims the approach too',
    await directPush(97) === 0 && await directPush(97) === 1 && await directPush(98.4) === 0 && transportAttempts === 2);
  const integrated = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV() };
  const notices = [];
  global.fetch = async (url, opts) => {
    if (url.startsWith('https://ntfy.sh/')) { notices.push(opts); return new Response('ok'); }
    return Response.json(await fetcher(url, opts));
  };
  check('normal dispatch reads the forecast venues and sends one grouped alert without dashboard quotes',
    await mod.dispatchDayZoneAlerts(integrated, { dayZones: sources }, { crypto: {} }, iso) === 2
    && notices.length === 1 && notices[0].body.includes('(Hyperliquid)') && notices[0].body.includes('Checked 01:05 UTC'));

  console.log('  -- buy watch: the low for the day, logged and scored (L46 (a), Kwame 2026-12-19)');
  check('a single buy push names the coin, price and the low for the day; a follow-up compares to the earlier alert',
    mod.dayZoneNotification(due(q(98.4))).title === 'Buy watch: BTC $98.400 near the low for the day'
    && mod.dayZoneNotification([{ ...due(q(98))[0], stage: 'lower', previousPrice: 100 }]).title === 'Buy watch: BTC $98.000 lower than the last alert, near the low for the day');
  const follow = due(q(96, 95.9), { '2026-10-02|BTC|bottom': { price: 98 } });
  const heldAboveLow = mod.dayZoneNotification(follow);
  check('a lower alert can be above an earlier low and must not claim a fresh low',
    follow[0]?.stage === 'lower' && heldAboveLow.title.includes('lower than the last alert')
    && !heldAboveLow.title.includes('new low') && heldAboveLow.message.includes('Low so far $95.900'));
  const perp = { ...follow[0], symbol: 'NEAR', source: 'hyperliquid-perp' };
  const combined = mod.dayZoneNotification([...follow, perp]);
  check('single and grouped NEAR perp alerts never use the Binance median',
    !mod.dayZoneNotification([perp]).message.includes('Typical final low')
    && !combined.title.includes('new low') && (combined.message.match(/Typical final low/g) || []).length === 1
    && mod.dayZoneNotification([{ ...perp, source: 'binance-spot' }]).message.includes('Typical final low'));
  check('before 18:00 UTC the typical low uses the early median (at: 2.61% above the final low)',
    /Typical final low today \$95\.507 \(2025 tests\)/.test(mod.dayZoneNotification(due(q(98))).message));
  check('the closing line says it can still go lower',
    /It can still go lower\. Not a bottom call, not financial advice\./.test(mod.dayZoneNotification(due(q(98))).message));
  console.log('  -- buy watch: how much lower it could go (L52, lab E066)');
  {
    const now = '2026-12-21T09:20:00Z', em = (asOf, scale24 = 0.04) => ({ bySymbol: { BTC: { asOf, scale24, ref: 100 } } });
    const setups = { asOf: '2026-12-20', rows: [{ coin: 'BTC', stage: 'early', ends: 91.5 }, { coin: 'ETH', stage: 'complete', ends: null }] };
    const out = mod.dayLowOutlook({ expectedMove: em('2026-12-21T09:00:00Z'), setups }, ['BTC', 'ETH', 'XLM'], now);
    check('a fresh reading gives the two lower prices after a busy fall and the setup that would end', Object.keys(out).join() === 'BTC'
      && Math.abs(out.BTC.p20 - 0.0596) < 1e-9 && Math.abs(out.BTC.p05 - 0.1244) < 1e-9 && out.BTC.setup.stage === 'early' && out.BTC.setup.ends === 91.5, JSON.stringify(out));
    check('an old, future or missing reading and setups from an older close are left out',
      ['2026-12-21T06:20:00Z', '2026-12-21T10:00:00Z', 'bad'].every(t => !Object.keys(mod.dayLowOutlook({ expectedMove: em(t), setups: { ...setups, asOf: '2026-12-19' } }, ['BTC'], now)).length)
      && !Object.keys(mod.dayLowOutlook(null, ['BTC'], now)).length && !Object.keys(mod.dayLowOutlook({ expectedMove: em('2026-12-21T09:00:00Z', 0) }, ['BTC'], now)).length);
    const text = mod.dayZoneNotification(due(q(98)), null, out).message;
    check('the push says how much lower price could trade, one fact per line, and stays short',
      text.includes(`\nNext 24 hours: below $${(98 * Math.exp(-0.0596)).toFixed(3)} about 1 time in 5, below $${(98 * Math.exp(-0.1244)).toFixed(3)} about 1 in 20.\nSetup: early, ends on a daily close below $91.500.\n`) && text.length < 620, `${text.length} ${text}`);
    check('a follow-up at a lower price does not carry the two chances, which failed there',
      !/Next 24 hours/.test(mod.dayZoneNotification([{ ...due(q(96))[0], stage: 'lower', previousPrice: 98 }], null, out).message));
    check('damaged setup rows are skipped', mod.dayLowOutlook({ setups: { ...setups, rows: [null, 7, ...setups.rows] } }, ['BTC'], now).BTC.setup.ends === 91.5
      && !Object.keys(mod.dayLowOutlook({ setups: { ...setups, rows: 'x' } }, ['BTC'], now)).length);
    const sent = [], keep = global.fetch; global.fetch = async (url, opts) => { sent.push(opts.body); return new Response('ok'); };
    const broken = { dayZones: zones, get expectedMove() { throw new Error('damaged block'); } };
    const count = await mod.dispatchDayZoneAlerts({ NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV() }, broken, {}, iso, async () => ({ BTC: q(98) }));
    global.fetch = keep;
    check('a damaged block cannot cost the alert', count === 1 && sent.length === 1 && /BTC \$98\.000/.test(sent[0]) && !/Next 24 hours/.test(sent[0]), JSON.stringify(sent));
    check('without a reading the push goes out as before', !/Next 24 hours|Setup:|undefined|NaN/.test(mod.dayZoneNotification(due(q(98))).message));
    const nine = Object.fromEntries(['BTC', 'ETH', 'SOL', 'HYPE', 'XLM', 'XRP', 'NEAR', 'HBAR', 'ARB'].map(s => [s, { p20: 0.06, p05: 0.12, setup: { stage: 'low confirmed', ends: 0.01234 } }]));
    const big = mod.dayZoneNotification(Object.keys(nine).map(symbol => ({ ...due(q(98))[0], symbol })), { n: 10, hits: 3, early: { n: 5, hits: 1 }, late: { n: 5, hits: 2 }, medianLowerPct: 1.2 }, nine);
    check('nine coins falling at once, with everything said, still fit one ntfy message', new TextEncoder().encode(big.message).length < 4096, String(new TextEncoder().encode(big.message).length));
  }
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  for (const f of ['0065_day_low_alerts', '0068_push_outbox', '0069_push_dedupe_record']) sqlite.exec(readFileSync(new URL(`./migrations/${f}.sql`, import.meta.url), 'utf8'));
  const d1 = { prepare: sql => ({ bind: (...p) => ({ sql, p,
      all: async () => ({ results: sqlite.prepare(sql).all(...p) }), run: async () => sqlite.prepare(sql).run(...p) }) }),
    batch: async stmts => { for (const st of stmts) sqlite.prepare(st.sql).run(...st.p); return []; } };
  const logged = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV(), FCS_DB: d1 };
  const bodies = [], klineCalls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://ntfy.sh/')) { bodies.push(opts.body); return new Response('ok'); }
    klineCalls.push(String(url));
    // the 2026-10-02 daily candle: low 97, close 99
    return Response.json([[Date.parse('2026-10-02T00:00:00Z'), '100', '101', '97', '99', '0', 0, '0', 1]]);
  };
  check('the first logged push has no record yet and says logging has started',
    await mod.dispatchDayZoneAlerts(logged, { dayZones: zones }, {}, iso, async () => ({ BTC: q(98) })) === 1
    && /Live record since 2026-12-19: no day scored yet/.test(bodies[0]) && !klineCalls.length, bodies[0]);
  const row = sqlite.prepare('SELECT * FROM day_low_alerts').all();
  check('the accepted push is stored once with the price, the low so far, the forecast low and the open, delivered as it was sent',
    row.length === 2 - 1 && row[0].stage === 'at' && row[0].delivered_at === iso && row[0].outbox_id === null && row[0].price === 98 && row[0].day_low_so_far === 98 && row[0].forecast_low === 98
    && Math.abs(row[0].day_open - 100) < 1e-9 && row[0].final_low === null, JSON.stringify(row));
  // Next UTC day: the same coin falls into its band again (record rows only, so the dates do not matter for the rule).
  const nextIso = '2026-10-03T01:05:00Z', nextZones = { date: '2026-10-03', bySymbol: { BTC: z } };
  sqlite.prepare("UPDATE day_low_alerts SET alert_date = '2026-12-20', sent_at = '2026-12-20T01:05:00Z'").run();
  check('a stored row dated before the record start is never quoted', (await mod.loadDayLowRecord(d1)).n === 0);
  sqlite.prepare("UPDATE day_low_alerts SET alert_date = '2026-10-02', sent_at = '2026-10-02T01:05:00Z'").run();
  sqlite.prepare("INSERT INTO day_low_alerts (alert_date, symbol, stage, sent_at, price, source, delivered_at) VALUES ('2026-12-20', 'ETH', 'near', '2026-12-20T19:00:00Z', 100, 'binance-spot', '2026-12-20T19:00:00Z')").run();
  sqlite.prepare("UPDATE day_low_alerts SET final_low = 99.5 WHERE symbol = 'ETH'").run();
  await mod.dispatchDayZoneAlerts(logged, { dayZones: nextZones }, {}, nextIso, async () => ({ BTC: q(98) }));
  const scored = sqlite.prepare("SELECT final_low, day_close, scored_at FROM day_low_alerts WHERE symbol = 'BTC' AND alert_date = '2026-10-02'").get();
  check('the next push scores the finished day from the venue daily candle', scored.final_low === 97 && scored.day_close === 99 && scored.scored_at === nextIso
    && klineCalls.length === 1 && /interval=1d/.test(klineCalls[0]) && /symbol=BTCUSDT/.test(klineCalls[0]), JSON.stringify(scored));
  check('and quotes the live record since the start date with the early/late split',
    /Live since 2026-12-19: 1 of 1 within 1% of the day's final low \(from 18:00 1 of 1\)\. The low typically ended 0\.5% below the alert\./.test(bodies.at(-1)), bodies.at(-1));
  const summary = mod.summarizeDayLowRecord([{ sent_at: '2026-12-20T09:00:00Z', price: 100, final_low: 99.5 }, { sent_at: '2026-12-20T10:00:00Z', price: 100, final_low: 95 },
    { sent_at: '2026-12-20T20:00:00Z', price: 100, final_low: 100 }]);
  check('the record counts within 1% of the final low and splits at 18:00 UTC',
    summary.n === 3 && summary.hits === 2 && summary.early.n === 2 && summary.early.hits === 1 && summary.late.hits === 1 && Math.abs(summary.medianLowerPct - 0.5) < 1e-9);
  const broken = { NTFY_TOPIC: 'topic', FCS_CACHE: new MockKV(), FCS_DB: { prepare: () => { throw new Error('D1 down'); }, batch: async () => { throw new Error('D1 down'); } } };
  bodies.length = 0;
  check('a D1 outage never blocks the buy push; it just drops the record line',
    await mod.dispatchDayZoneAlerts(broken, { dayZones: zones }, {}, iso, async () => ({ BTC: q(98) })) === 1
    && bodies.length === 1 && !/Live record/.test(bodies[0]));

}

console.log('\n== dailyRangeStatsFromRows: the median daily high-low yardstick ==');
const arch = await import('./scripts/archive.mjs');
const mkBars = (symbol, ranges) => ranges.map((r, i) => ({
  symbol, asset_class: 'crypto', date: '2026-0' + (1 + Math.floor(i / 28)) + '-' + String((i % 28) + 1).padStart(2, '0'),
  close: 100, high: 100 + r / 2, low: 100 - r / 2
}));
const steady = arch.dailyRangeStatsFromRows(mkBars('AAA', Array(40).fill(4)));
check('a steady 4%-range asset measures a 4% median', Math.abs(steady.AAA.medianRangePct - 4) < 1e-9, JSON.stringify(steady.AAA));
check('samples counts the usable bars', steady.AAA.samples === 40);
// One corrupt bar must not move the answer -- this archive has a documented
// stuck-price-then-jump defect, which is exactly why median beats mean here.
const withGlitch = arch.dailyRangeStatsFromRows(mkBars('BBB', [...Array(39).fill(4), 250]));
check('a single 250% glitch bar leaves the median at 4% (a mean would not survive it)', Math.abs(withGlitch.BBB.medianRangePct - 4) < 1e-9, JSON.stringify(withGlitch.BBB));
const implausible = arch.dailyRangeStatsFromRows(mkBars('CCC', [...Array(39).fill(4), 900]));
check('a range over the plausibility cap is dropped as missing, never clamped into the data', implausible.CCC.samples === 39);
check('p80 sits at or above the median by construction', steady.AAA.p80RangePct >= steady.AAA.medianRangePct);
const spiky = arch.dailyRangeStatsFromRows(mkBars('DDD', [...Array(32).fill(2), ...Array(8).fill(20)]));
check('an asset that usually grinds but occasionally explodes has p80 well above its median', spiky.DDD.p80RangePct > spiky.DDD.medianRangePct * 2, JSON.stringify(spiky.DDD));
check('too few usable bars: no row at all rather than a noisy guess', !arch.dailyRangeStatsFromRows(mkBars('EEE', Array(10).fill(4))).EEE);
// The HYPE case, live: CoinGecko's fallback path returns close only.
const noHL = arch.dailyRangeStatsFromRows(Array.from({ length: 40 }, (_, i) => ({ symbol: 'HYPE', asset_class: 'crypto', date: '2026-01-' + String(i + 1).padStart(2, '0'), close: 100, high: null, low: null })));
check('bars carrying no high/low produce no row, never a zero-width "never moves" range', !noHL.HYPE);
// Both cases below turned up on the first live run and would have broken things.
// A stablecoin holding its peg has no tradeable range.
const peg = arch.dailyRangeStatsFromRows(mkBars('USDX', Array(40).fill(0.08)));
check('a stablecoin-like 0.08% range is excluded, not published as a yardstick', !peg.USDX);
// Sub-cent tokens: median rounds to 0 through float precision while p80 is
// large. PEPE/SHIB/HTX/SKY were all live in exactly this state.
const subcent = arch.dailyRangeStatsFromRows(mkBars('PEPE', [...Array(32).fill(0), ...Array(8).fill(15)]));
check('a sub-cent token whose median rounds to 0 is excluded even though its p80 is 15%', !subcent.PEPE, JSON.stringify(subcent.PEPE));
check('an asset just above the floor is still published', arch.dailyRangeStatsFromRows(mkBars('FFF', Array(40).fill(0.3))).FFF !== undefined);

console.log('\n== updateSessionExtremes: session high/low tracked off the Worker cron ==');
const K = 'crypto|BTC';
let sess = mod.updateSessionExtremes(null, { crypto: { BTC: { price: 100 } }, stocks: {} }, '2026-08-30T00:05:00Z');
check('first tick of a session seeds open, high and low together', sess.bySymbol[K].open === 100 && sess.bySymbol[K].high === 100 && sess.bySymbol[K].low === 100);
sess = mod.updateSessionExtremes(sess, { crypto: { BTC: { price: 108 } } }, '2026-08-30T04:00:00Z');
sess = mod.updateSessionExtremes(sess, { crypto: { BTC: { price: 96 } } }, '2026-08-30T08:00:00Z');
check('high and low both extend as the session runs', sess.bySymbol[K].high === 108 && sess.bySymbol[K].low === 96);
check('open is pinned to the first tick, not the latest', sess.bySymbol[K].open === 100);
const rolled = mod.updateSessionExtremes(sess, { crypto: { BTC: { price: 96 } } }, '2026-08-31T00:02:00Z');
check('a new UTC date rolls the session rather than carrying yesterday forward', rolled.date === '2026-08-31' && rolled.bySymbol[K].open === 96 && rolled.bySymbol[K].high === 96);
check('a non-numeric tick is ignored rather than poisoning the extremes', mod.updateSessionExtremes(sess, { crypto: { BTC: { price: null } } }, '2026-08-30T09:00:00Z').bySymbol[K].high === 108);
// The live price fetch routinely misses symbols (rate limits, thin ids, Yahoo
// hiccups). A tick that omits a symbol must not reset the day's extremes.
const partial = mod.updateSessionExtremes(sess, { crypto: { ETH: { price: 50 } } }, '2026-08-30T10:00:00Z');
check('a symbol missing from this tick keeps its accumulated session extremes', partial.bySymbol[K] && partial.bySymbol[K].high === 108 && partial.bySymbol[K].low === 96, JSON.stringify(partial.bySymbol[K]));
check('and a newly-seen symbol still gets seeded', partial.bySymbol['crypto|ETH'].open === 50);

// The DASH case, live: Dash the crypto (~$41) and DoorDash the equity (~$237)
// arrive in the SAME tick under the same ticker. Keying by bare symbol merged
// them into one asset whose session ran $237 -> $41, produced a -82% "move",
// and fired a candidate LONG on an equity that had barely moved.
const collide = mod.updateSessionExtremes(null, { crypto: { DASH: { price: 41.68 } }, stocks: { DASH: { price: 236.74 } } }, '2026-08-30T00:05:00Z');
check('a ticker shared across asset classes is tracked as two separate assets', collide.bySymbol['crypto|DASH'].open === 41.68 && collide.bySymbol['stock|DASH'].open === 236.74, JSON.stringify(collide.bySymbol));
check('and neither one absorbs the other price as a session extreme', collide.bySymbol['crypto|DASH'].high === 41.68 && collide.bySymbol['stock|DASH'].low === 236.74);

console.log('\n== dayRangeSignal: has it moved enough today to fade? ==');
const stats = { BTC: { medianPct: 4, p80Pct: 6, samples: 90 } };
const quiet = mod.dayRangeSignal('BTC', 100.5, { open: 100, high: 101, low: 99.8 }, stats, {});
check('a normal-sized move has no reversal watch', quiet.watch === null && quiet.state !== 'extended-up');
check('median range is reported in price terms at the current price, for sizing', Math.abs(quiet.medianAbs - 100.5 * 0.04) < 1e-9);
// +7% with a 6% p80 bar, sitting at the top of the day's range.
const stretched = mod.dayRangeSignal('BTC', 107, { open: 100, high: 107, low: 99 }, stats, { rsi: 78, volRatio: 2.1 });
check('a move past p80 while pinned near the day high reads as extended-up', stretched.state === 'extended-up');
check('and reports confirmations without inventing a SHORT', stretched.watch && stretched.watch.reasons.length >= 2 && !Object.hasOwn(stretched.watch, 'side'), JSON.stringify(stretched.watch));
check('reports the move as a multiple of a normal day', Math.abs(stretched.moveInMedians - 1.75) < 1e-9);
// Same stretch, but the price has already come back off the high.
const faded = mod.dayRangeSignal('BTC', 103, { open: 100, high: 107, low: 99 }, stats, { rsi: 78, volRatio: 2.1 });
check('extended but no longer near the extreme: no reversal watch (the fade already happened)', faded.watch === null);
const down = mod.dayRangeSignal('BTC', 93, { open: 100, high: 101, low: 93 }, stats, { rsi: 22, volRatio: 1.8 });
check('the symmetric down case reports evidence but no invented LONG', down.state === 'extended-down' && down.watch && down.watch.reasons.length >= 1 && !Object.hasOwn(down.watch, 'side'), JSON.stringify(down.watch));
// Confirmation discipline: stretched alone is not enough.
const noConfirm = mod.dayRangeSignal('BTC', 107, { open: 100, high: 107, low: 99 }, stats, { rsi: 55, volRatio: 0.9 });
check('stretched with nothing confirming produces no watch', noConfirm.state === 'extended-up' && noConfirm.watch === null);
check('an asset with no measured range abstains entirely', mod.dayRangeSignal('ZZZ', 100, { open: 100, high: 101, low: 99 }, stats, {}) === null);
check('too few samples abstains', mod.dayRangeSignal('X', 100, { open: 100, high: 101, low: 99 }, { X: { medianPct: 4, p80Pct: 6, samples: 5 } }, {}) === null);
// Second line of defence. With a zero median, `bar` used to fall back to 0 and
// EVERY positive move read as extended-up — a false-alert generator. HTX, SKY
// and UST2Y were all live in that state.
check('a zero median range abstains rather than making every move look extended', mod.dayRangeSignal('HTX', 101, { open: 100, high: 101, low: 100 }, { HTX: { medianPct: 0, p80Pct: 0, samples: 90 } }, { rsi: 75 }) === null);
check('a zero median with a large p80 (the sub-cent precision case) also abstains', mod.dayRangeSignal('PEPE', 101, { open: 100, high: 101, low: 100 }, { PEPE: { medianPct: 0, p80Pct: 16.7, samples: 90 } }, { rsi: 75 }) === null);
check('a peg-tight median abstains', mod.dayRangeSignal('GHO', 100.5, { open: 100, high: 100.5, low: 100 }, { GHO: { medianPct: 0.09, p80Pct: 0.26, samples: 90 } }, { rsi: 75 }) === null);
// The exact live failure: a -82% "move" (19.98x a normal day) offered a
// candidate LONG. A move this size is either bad data or a real dislocation,
// and neither is something to mean-revert into.
const dislocated = mod.dayRangeSignal('DASH', 41.68, { open: 236.74, high: 236.74, low: 41.68 }, { DASH: { medianPct: 4.12, p80Pct: 5.31, samples: 90 } }, { volRatio: 1.9 });
check('a move far beyond any plausible session is marked dislocated', dislocated.state === 'dislocated', JSON.stringify({ state: dislocated.state, moveInMedians: dislocated.moveInMedians }));
check('and offers NO directional watch — you do not fade a dislocation', dislocated.watch === null);
check('while still reporting the numbers so the anomaly is visible, not hidden', Math.abs(dislocated.moveInMedians) > 8);
const bigButReal = mod.dayRangeSignal('BTC', 93, { open: 100, high: 101, low: 93 }, { BTC: { medianPct: 4, p80Pct: 6, samples: 90 } }, { rsi: 22 });
check('a large-but-plausible move still reports its non-directional confirmation watch', bigButReal.state === 'extended-down' && bigButReal.watch && !Object.hasOwn(bigButReal.watch, 'side'));
check('no session data yet abstains', mod.dayRangeSignal('BTC', 100, null, stats, {}) === null);

console.log('\n== dayTradingUniverse / indexBoardRows ==');
// highAccuracy rows always carry asset_class in the real payload (see
// highAccuracyFor in buildPayload) — a row without one cannot be
// class-qualified and is deliberately skipped rather than guessed at.
const dtPayload = { highAccuracy: [{ symbol: 'AAVE', asset_class: 'crypto' }, { symbol: 'NVDA', asset_class: 'stock' }], crypto: { breakout: [{ symbol: 'BTC', rsi: 70 }] }, stocks: { breakout: [{ symbol: 'AAPL', rsi: 40 }] } };
const uni = mod.dayTradingUniverse(dtPayload);
check('covers the always-tracked favorites, class-qualified', uni.has('crypto|BTC') && uni.has('crypto|HYPE'));
check('plus anything with a proven track record, under its own class', uni.has('crypto|AAVE'));
check('an equity with a proven record lands under the stock class', uni.has('stock|NVDA') && !uni.has('crypto|NVDA'));
check('and nothing else', !uni.has('crypto|DOGE'));
check('a track-record row with no asset_class is skipped, not guessed into a class', !mod.dayTradingUniverse({ highAccuracy: [{ symbol: 'ZZZ' }] }).has('crypto|ZZZ'));
const idx = mod.indexBoardRows(dtPayload);
check('board rows are indexed per asset class, so a shared ticker cannot cross wires', idx['crypto|BTC'].rsi === 70 && idx['stock|AAPL'].rsi === 40);
const collideIdx = mod.indexBoardRows({ crypto: { breakout: [{ symbol: 'DASH', rsi: 20 }] }, stocks: { breakout: [{ symbol: 'DASH', rsi: 80 }] } });
check('DASH resolves to two distinct rows, not first-writer-wins', collideIdx['crypto|DASH'].rsi === 20 && collideIdx['stock|DASH'].rsi === 80);

console.log('\n== isRetryableHistoryFailure: which daily-history failures can change on a second ask ==');
check('a 429 is the rate-limit case the favorites rescue exists for', mod.isRetryableHistoryFailure({ _error: 'HTTP 429 https://api.coingecko.com/x' }) === true);
check('a 5xx is a server condition of the moment', mod.isRetryableHistoryFailure({ _error: 'HTTP 503 https://api.coingecko.com/x' }) === true);
check('a 404 is a fact about the coin and is never retried', mod.isRetryableHistoryFailure({ _error: 'HTTP 404 https://api.coingecko.com/x' }) === false);
check('a genuinely thin series will read the same next time, so it is not retried either', mod.isRetryableHistoryFailure({ _error: 'thin daily history for some-new-coin' }) === false);
check('a transport failure carrying no HTTP status is retryable', mod.isRetryableHistoryFailure({ _error: 'fetch failed' }) === true);
check('a successful result is not a failure to retry', mod.isRetryableHistoryFailure({ closes: [1, 2, 3] }) === false);

console.log('\n== binanceGlobalDailyHistory: the independent daily-bar supplier behind the favorites rescue ==');
const klineDays = (n, close, endMs) => Array.from({ length: n }, (_, i) => [
  endMs - (n - 1 - i) * 86400000, String(close), String(close * 1.02), String(close * 0.98), String(close), '1000', 0, '1000', 10, '0', '0', '0'
]);
const NOW_MS = Date.parse('2026-09-05T12:00:00Z');
const withKlines = (rows) => { global.fetch = (url) => String(url).includes('/klines')
  ? Promise.resolve({ ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows), headers: { get: () => null } })
  : stubbedFetch(url); };

withKlines(klineDays(365, 100, NOW_MS));
const bnHist = await mod.binanceGlobalDailyHistory('SOL', 103.4, 365, NOW_MS);
check('a good series returns getCryptoDailyHistory\'s exact { closes, volumes, bars } shape', Array.isArray(bnHist.closes) && bnHist.closes.length === 365 && bnHist.volumes.length === 365 && bnHist.bars.length === 365);
check('bars carry the real high/low CoinGecko\'s free market_chart cannot supply', bnHist.bars[0].high > bnHist.bars[0].close && bnHist.bars[0].low < bnHist.bars[0].close);
check('bars are dated oldest-first, newest last', bnHist.bars[0].date < bnHist.bars[bnHist.bars.length - 1].date);

const rejects = async (label, rows, refPrice, cond) => {
  withKlines(rows);
  let msg = null;
  try { await mod.binanceGlobalDailyHistory('SOL', refPrice, 365, NOW_MS); } catch (e) { msg = String(e.message); }
  check(label, msg !== null && (!cond || cond(msg)), msg === null ? 'resolved instead of throwing' : msg);
};
// The HYPE/SUI/UNI defect, ported: a base ticker is not a unique asset id, so a
// venue's same-named series can belong to a different token. Same two tests
// archive.mjs' isYahooCryptoDataTrustworthy applies, enforced before the series
// is allowed anywhere near the model.
await rejects('a series two orders of magnitude off the known spot price is rejected as a different asset', klineDays(365, 0.5, NOW_MS), 103.4, (m) => /different asset/.test(m));
await rejects('a stale series is rejected rather than modelled as current', klineDays(365, 100, NOW_MS - 30 * 86400000), 103.4, (m) => /stale/.test(m));
await rejects('a short series is rejected on the same 60-bar floor CoinGecko\'s path uses', klineDays(40, 100, NOW_MS), 103.4, (m) => /thin daily history/.test(m));
await rejects('no reference price means no way to verify the asset, so nothing is returned', klineDays(365, 100, NOW_MS), null, (m) => /reference price/.test(m));
await rejects('a symbol the venue does not list (the real HYPE case) simply fails, it does not invent bars', [], 103.4);
global.fetch = stubbedFetch;

console.log('\n== yahooCryptoDailyHistory: the third supplier, with the same guards as the second ==');
// Yahoo's chart shape, not Binance's kline array — same series, different
// envelope, so the guards have to be re-proven on this path rather than
// assumed from binanceGlobalDailyHistory's passing them.
const yChart = (n, close, endMs) => ({ chart: { result: [{
  timestamp: Array.from({ length: n }, (_, i) => Math.floor((endMs - (n - 1 - i) * 86400000) / 1000)),
  meta: { regularMarketPrice: close },
  indicators: { quote: [{ close: Array.from({ length: n }, () => close), volume: Array.from({ length: n }, () => 1e6), high: Array.from({ length: n }, () => close * 1.02), low: Array.from({ length: n }, () => close * 0.98) }] }
}] } });
const withChart = (body) => { global.fetch = (url) => String(url).includes('finance/chart/')
  ? Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } })
  : stubbedFetch(url); };

withChart(yChart(400, 100, NOW_MS));
const yHist = await mod.yahooCryptoDailyHistory('XMR', 103.4, 365, NOW_MS);
check('a good series returns the same { closes, volumes, bars } shape every other supplier returns', Array.isArray(yHist.closes) && yHist.closes.length === 365 && yHist.volumes.length === 365);
check('the series is trimmed to the requested day count, not handed back at whatever length Yahoo\'s named range happened to give', yHist.closes.length === 365);
check('bars carry real high/low, same as the Binance path', yHist.bars[0].high > yHist.bars[0].close && yHist.bars[0].low < yHist.bars[0].close);

const yRejects = async (label, body, refPrice, cond) => {
  withChart(body);
  let msg = null;
  try { await mod.yahooCryptoDailyHistory('XMR', refPrice, 365, NOW_MS); } catch (e) { msg = String(e.message); }
  check(label, msg !== null && (!cond || cond(msg)), msg === null ? 'resolved instead of throwing' : msg);
};
// Not hypothetical: on the live sweep that justified adding this tier, Yahoo
// returned a series ~10,600x off spot for AERO and ~16x off for REAL, and
// stale-by-450-days series for LIT/PI/UB. All four classes are caught here.
await yRejects('a series orders of magnitude off the known spot price is rejected as a different asset (the live AERO/REAL case)', yChart(400, 0.00005, NOW_MS), 0.545, (m) => /different asset/.test(m));
await yRejects('a stale series is rejected rather than modelled as current (the live LIT/PI/UB case)', yChart(400, 100, NOW_MS - 450 * 86400000), 103.4, (m) => /stale/.test(m));
await yRejects('a short series is rejected on the same 60-bar floor every other supplier uses', yChart(40, 100, NOW_MS), 103.4, (m) => /thin daily history/.test(m));
await yRejects('no reference price means no way to verify the asset, so nothing is returned', yChart(400, 100, NOW_MS), null, (m) => /reference price/.test(m));
global.fetch = stubbedFetch;

console.log('\n== fetchCryptoDailyHistories: three suppliers, tried in cost order ==');
// The whole point of the tiering is WHICH host gets asked, so these assert on
// the call ledger, not just on the returned series.
const tierCoins = [
  { symbol: 'BTC', id: 'bitcoin', current_price: 100 },   // on Binance
  { symbol: 'XMR', id: 'monero', current_price: 100 },    // not on Binance, on Yahoo
  { symbol: 'HYPE', id: 'hyperliquid', current_price: 100 } // on neither -> CoinGecko
];
let asked = [];
global.fetch = (url) => {
  const u = String(url);
  asked.push(u);
  if (u.includes('/klines')) {
    // Only BTC is listed; anything else reaching here would be a tier-1 bug.
    return u.includes('BTCUSDT')
      ? Promise.resolve({ ok: true, status: 200, json: async () => klineDays(365, 100, NOW_MS), headers: { get: () => null } })
      : Promise.resolve({ ok: false, status: 400, json: async () => ({}), text: async () => '', headers: { get: () => null } });
  }
  if (u.includes('finance/chart/')) {
    return u.includes('XMR-USD')
      ? Promise.resolve({ ok: true, status: 200, json: async () => yChart(400, 100, NOW_MS), headers: { get: () => null } })
      : Promise.resolve({ ok: false, status: 404, json: async () => ({}), text: async () => '', headers: { get: () => null } });
  }
  if (u.includes('/market_chart')) {
    return Promise.resolve({ ok: true, status: 200, json: async () => ({
      prices: cryptoDailyClose.map((c, i) => [NOW_MS - (209-i)*86400000, c]),
      total_volumes: cryptoDailyVol.map((v, i) => [NOW_MS - (209-i)*86400000, v])
    }), headers: { get: () => null } });
  }
  return stubbedFetch(url);
};
// poolPaced is stubbed to run without its real 3s-per-coin sleep; the pacing
// itself is CRYPTO_HISTORY_DELAY_MS's contract, not this function's.
const tiered = await mod.fetchCryptoDailyHistories(tierCoins, new Set(['BTC']), {
  nowMs: NOW_MS,
  poolPaced: (items, _b, _d, fn) => mod.pool(items, 1, fn)
});
check('every coin ends up with a series, from whichever supplier could serve it', tiered.histories.every(h => h && !h._error && h.closes.length >= 60), JSON.stringify(tiered.sources));
check('provenance is recorded per coin, in cost order: Binance, then Yahoo, then CoinGecko', JSON.stringify(tiered.sources) === JSON.stringify(['binance', 'yahoo', 'coingecko']), JSON.stringify(tiered.sources));
check('a coin Binance lists is never asked of Yahoo or CoinGecko — the cheap tier is not a first guess, it is the answer', !asked.some(u => u.includes('BTC-USD')) && !asked.some(u => u.includes('/coins/bitcoin/')), asked.filter(u => u.includes('bitcoin') || u.includes('BTC-USD')).join(' '));
check('a coin Binance does not list is never asked of Binance at all (the pair listing is consulted first, not discovered by failure)', !asked.some(u => u.includes('XMRUSDT')) && !asked.some(u => u.includes('HYPEUSDT')), asked.filter(u => u.includes('/klines')).join(' '));
check('CoinGecko\'s rationed per-coin queue is asked for exactly the remainder — one coin here, not three', asked.filter(u => u.includes('/market_chart')).length === 1, asked.filter(u => u.includes('/market_chart')).join(' '));

// A supplier going dark must degrade coverage, never the shape of the result.
asked = [];
const allFail = await mod.fetchCryptoDailyHistories(tierCoins, new Set(), {
  nowMs: NOW_MS,
  pool: (items, _n, fn) => mod.pool(items, 1, () => Promise.resolve({ _error: 'supplier down' })),
  poolPaced: (items) => Promise.resolve(items.map(() => ({ _error: 'supplier down' })))
});
check('when every supplier fails, each slot still holds a well-formed error object rather than a hole the caller must guard', allFail.histories.length === 3 && allFail.histories.every(h => h && typeof h._error === 'string'), JSON.stringify(allFail.histories));
check('no provenance is claimed for a coin that got no series', allFail.sources.every(s => s === null), JSON.stringify(allFail.sources));
global.fetch = stubbedFetch;

console.log('\n== buildScalpView: only what has actually been measured ==');
const scalpPayload = {
  generated_at: '2026-08-31T00:00:00Z',
  dailyRange: { BTC: { medianPct: 4, p80Pct: 6, samples: 90 } },
  todEdge: { BTC: { buyHour: { slot: 'hour_et_16', n: 2533, meanPct: 0.067, t: 5.32, winRate: 54.9 }, sellHour: null } },
  highAccuracy: [],
  crypto: { breakout: [{ symbol: 'BTC', price: 107, rsi: 78, volRatio: 2.1 }] },
  stocks: {}
};
const scalpLive = { crypto: { BTC: { price: 107 } }, stocks: {}, generated_at: '2026-08-31T00:04:00Z' };
const scalpSession = { date: '2026-08-31', bySymbol: { 'crypto|BTC': { open: 100, high: 107, low: 99 } } };
const view = mod.buildScalpView(scalpPayload, scalpLive, scalpSession, '2026-08-31T00:05:00Z');
const rangeAt = (at, date=scalpSession.date) => mod.attachDayRange(scalpPayload, {crypto:{BTC:{at,price:107}}}, {...scalpSession,date}).dayRange;
check('the range accepts the current session observation', !!rangeAt(Date.parse(scalpLive.generated_at)));
check('an old session cannot be reused with a new price', !rangeAt(Date.parse(scalpLive.generated_at),'2026-08-30'));
check('a source older than the board cannot silently change the day range', !rangeAt(Date.parse(scalpPayload.generated_at)-1000,'2026-08-30'));
check('produces a day-trading view', view && view.assets.length === 1, JSON.stringify(view && view.assets && view.assets.length));
const a = view.assets[0];
check('carries the live price, not the build price', a.price === 107);
check('carries the range-exhaustion read', a.range && a.range.state === 'extended-up');
check('and confirmations without a side or entry instruction', a.range.confirmations.length >= 2 && !Object.hasOwn(a.range, 'entry') && !Object.hasOwn(a.range, 'side'));
check('carries the proven hour window', a.hours && a.hours.buy && a.hours.buy.label === 'NYSE close (16:00 ET)');
// The point of the rewrite: no invented direction call.
check('states its basis rather than implying a forecast', /no unvalidated direction call/.test(view.basis));
check('reports how fresh the prices actually are', view.prices_generated_at === '2026-08-31T00:04:00Z');
check('measurement-only scalp asset has no direction, confidence, target, peak, or bottom field',
  !Object.hasOwn(a, 'dir') && !Object.hasOwn(a, 'confidence') && !Object.hasOwn(a, 'target') && !Object.hasOwn(a, 'peaked') && !Object.hasOwn(a, 'bottomed'), JSON.stringify(a));
// An asset with nothing measured must not appear at all.
const bare = mod.buildScalpView({ ...scalpPayload, dailyRange: null, todEdge: null }, scalpLive, scalpSession, '2026-08-31T00:05:00Z');
check('an asset with no measured range and no imminent window is omitted entirely', bare === null, JSON.stringify(bare));
// Ordering: actionable first.
const twoAssets = mod.buildScalpView(
  { ...scalpPayload,
    dailyRange: { BTC: { medianPct: 4, p80Pct: 6, samples: 90 }, ETH: { medianPct: 4, p80Pct: 6, samples: 90 } },
    crypto: { breakout: [{ symbol: 'BTC', price: 107, rsi: 78, volRatio: 2.1 }, { symbol: 'ETH', price: 100.5 }] } },
  { crypto: { BTC: { price: 107 }, ETH: { price: 100.5 } }, stocks: {}, generated_at: '2026-08-31T00:04:00Z' },
  { date: '2026-08-31', bySymbol: { 'crypto|BTC': { open: 100, high: 107, low: 99 }, 'crypto|ETH': { open: 100, high: 101, low: 100 } } },
  '2026-08-31T00:05:00Z');
check('an asset with observed confirmations sorts above a quiet one', twoAssets.assets[0].symbol === 'BTC', JSON.stringify(twoAssets.assets.map(x=>x.symbol)));

console.log('\n== mergeLivePrices: fresh price layer over a slow model layer ==');
const basePayload = {
  generated_at: '2026-08-28T22:36:16Z',
  crypto: { breakout: [{ symbol: 'BTC', price: 100, chg24h: 1, score: 70, dir: 1, rangeBounds: { low: 50, high: 150 } }], universe: 1 },
  stocks: { breakout: [{ symbol: 'AAPL', price: 200, chg24h: 2, score: 60, dir: -1 }], universe: 1 }
};
const liveLayer = { crypto: { BTC: { price: 120, chg24h: 5 } }, stocks: {}, generated_at: '2026-08-29T02:30:00Z' };
const mergedPayload = mod.mergeLivePrices(basePayload, liveLayer);
check('replaces the price with the freshly ticked one', mergedPayload.crypto.breakout[0].price === 120);
check('replaces chg24h alongside it', mergedPayload.crypto.breakout[0].chg24h === 5);
check('recomputes rangePos honestly against the build’s own bounds', Math.abs(mergedPayload.crypto.breakout[0].rangePos - 0.7) < 1e-9);
check('never touches model-computed fields (score, dir)', mergedPayload.crypto.breakout[0].score === 70 && mergedPayload.crypto.breakout[0].dir === 1);
check('leaves rows with no live tick exactly as the build left them', mergedPayload.stocks.breakout[0].price === 200 && mergedPayload.stocks.breakout[0].chg24h === 2);
check('keeps the model layer’s own timestamp untouched', mergedPayload.generated_at === basePayload.generated_at);
check('reports when the displayed prices were actually refreshed', mergedPayload.prices_generated_at === '2026-08-29T02:30:00Z');
check('no live layer at all: returns the payload unchanged rather than degrading it', mod.mergeLivePrices(basePayload, null) === basePayload);
check('an empty live layer is also a no-op', mod.mergeLivePrices(basePayload, { generated_at: 'x' }) === basePayload);
check('preserves non-array sections like universe counts', mergedPayload.crypto.universe === 1);
// Stock ticks carry traded_at in ms: one traded before the build must not replace the build's newer price (Codex review, 2026-12-21).
const stockAt = (ms) => mod.mergeLivePrices(basePayload, { crypto: {}, stocks: { AAPL: { price: 210, traded_at: Date.parse(ms) } }, generated_at: '2026-08-29T02:30:00Z' }).stocks.breakout[0];
check('a stock trade older than the build leaves the build price', stockAt('2026-08-28T20:00:00Z').price === 200 && stockAt('2026-08-28T20:00:00Z').price_at === basePayload.generated_at);
check('a newer stock trade replaces it, timed by the trade', stockAt('2026-08-29T01:00:00Z').price === 210 && stockAt('2026-08-29T01:00:00Z').price_at === '2026-08-29T01:00:00.000Z');

console.log('\n== live price layer: KV lifetime is separate from the freshness window ==');
// These were one number, and it silently defeated the whole layer: the cron
// writes every 5 minutes but the value expired after 60 seconds, so for ~4
// minutes in 5 /api/signals had nothing to merge and served build prices.
check('a just-written layer is fresh enough to serve directly', mod.isLivePriceFresh({ generated_at: new Date().toISOString() }));
check('a 90-second-old layer is no longer fresh, so the request path refetches', !mod.isLivePriceFresh({ generated_at: new Date(Date.now() - 90 * 1000).toISOString() }));
check('but it still EXISTS to be merged — staleness is not the same as absence', mod.mergeLivePrices(basePayload, { crypto: { BTC: { price: 120 } }, generated_at: new Date(Date.now() - 90 * 1000).toISOString() }).crypto.breakout[0].price === 120);
check('a layer with no timestamp is never treated as fresh', !mod.isLivePriceFresh({ crypto: {} }));
check('a missing layer is not fresh', !mod.isLivePriceFresh(null));
{
  const time = Date.now(), stamp = new Date(time).toISOString(), future = new Date(time + 3600000).toISOString();
  const layer = { fetched_at: stamp, generated_at: stamp, feed:{gecko:["ripple"]}, crypto: {
    BTC:{ price:100, at:time-1000 }, XRP:{ price:1, at:time-899000 }, ETH:{ price:22 }, SOL:{ price:1, at:time+3600000 }
  }};
  check('future fetch or generated time is never fresh', !mod.isLivePriceFresh({...layer,fetched_at:future},time) && !mod.isLivePriceFresh({...layer,generated_at:future},time));
  check('cache reader also refuses a future fetch on the model and scalp routes', !mod.checkedPriceCache({...layer,fetched_at:future},time));
  const read = mod.checkedPriceCache(layer,time+2000);
  check('quotes can expire in cache while the fetch remains fresh', mod.isLivePriceFresh(layer,time+2000) && Object.keys(read.crypto).join() === 'BTC' && read.feed.live===1 && read.feed.total===4);
  check('cache expiry preserves the host refresh list and original values', layer.crypto.XRP && !layer.feed.expired && read.feed.gecko.join() === 'ripple');
  check('expired cache cannot provide live prices', !mod.checkedPriceCache(layer,time+3600000));
}

console.log('\n== assetClassSkill / abstainBoards: publish a class only while it earns it ==');
const skillBaselines = { 'crypto|all': { n_up: 405, n_flat: 169, n_down: 425 }, 'stock|all': { n_up: 521, n_flat: 52, n_down: 427 } };
// Modelled on the live figures: crypto clears its baseline decisively, stocks
// sit below a constant call.
const cryptoCal = { 'crypto|1|24|8': { correct: 77, total: 97 }, 'crypto|1|168|7': { correct: 229, total: 382 } };
const cryptoVerdict = mod.assetClassSkill(cryptoCal, skillBaselines, 'crypto');
check('crypto is measured as having a real edge over its own baseline', cryptoVerdict && cryptoVerdict.edge > 0 && cryptoVerdict.proven, JSON.stringify(cryptoVerdict));
const stockCal = { 'stock|1|168|7': { correct: 99, total: 188 }, 'stock|-1|168|6': { correct: 52, total: 172 } };
const stockVerdict = mod.assetClassSkill(stockCal, skillBaselines, 'stock');
check('stocks are measured as NOT clearing their baseline', stockVerdict && stockVerdict.edge < 0 && !stockVerdict.proven, JSON.stringify(stockVerdict));
check('too little evidence to judge a class: null, not a verdict', mod.assetClassSkill({ 'crypto|1|24|8': { correct: 5, total: 10 } }, skillBaselines, 'crypto') === null);

const boards = {
  breakout: [{ symbol: 'A', dir: 1, score: 80, price: 10, horizon: { days: 1, basis: 'historical' }, range: { low: 9, high: 12, basis: 'historical' } }],
  breakdown: [{ symbol: 'B', dir: -1, score: 75, horizon: { days: 7, basis: 'historical' }, range: { low: 7, high: 11, basis: 'historical' } }],
  universe: 2
};
const kept = mod.abstainBoards(boards, cryptoVerdict);
check('a class with proven skill publishes its directional calls untouched', kept === boards && kept.breakout[0].dir === 1);
const abstained = mod.abstainBoards(boards, stockVerdict);
check('a class that failed its baseline has the direction stripped', abstained.breakout[0].dir === 0 && abstained.breakdown[0].dir === 0);
check('abstaining explains itself rather than silently blanking', abstained.breakout[0].abstained && abstained.breakout[0].abstained.reason === 'no-demonstrated-edge');
check('abstaining keeps every descriptive field intact', abstained.breakout[0].score === 80 && abstained.breakout[0].price === 10);
check('abstaining removes the unvalidated trade clock and range', abstained.breakout[0].horizon === null && abstained.breakout[0].range === null);
check('abstaining preserves non-array sections', abstained.universe === 2);
const coldStartAbstained = mod.abstainBoards(boards, null);
check('no measured class verdict yet: preserves the row but withholds its trade call', coldStartAbstained.breakout[0].dir === 0 && coldStartAbstained.breakout[0].horizon === null && coldStartAbstained.breakout[0].range === null);
check('cold-start withholding is explicit about insufficient evidence', coldStartAbstained.breakout[0].abstained && coldStartAbstained.breakout[0].abstained.reason === 'insufficient-evidence');

console.log('\n== currentSignalConfidence: conservative, horizon-matched current-call confidence ==');
check('no empirical support at all: returns null rather than inventing confidence from a raw score alone', mod.currentSignalConfidence({ symbol: 'X', asset_class: 'crypto', dir: 1, score: 90, agree: 7, total: 10, horizon: { days: 1, basis: 'methodology' }, range: { basis: 'methodology' } }, {}, null) === null);
const confBlended = mod.currentSignalConfidence(
  { symbol: 'X', asset_class: 'crypto', dir: 1, score: 84, agree: 7, total: 10, horizon: { days: 1, basis: 'historical' }, range: { basis: 'historical' } },
  {
    pooled: { 8: { correct: 72, total: 100, accuracy: 0.72 } },
    detailed: { 'crypto|1|24|8': { correct: 29, total: 30, accuracy: 29 / 30 } }
  },
  { correct: 45, total: 50, effectiveSamples: 50 },
  undefined,
  { hits: 70, total: 100, effectiveSamples: 100 }
);
check('prefers the matching asset-class/direction/horizon calibration once it has enough samples', confBlended && confBlended.calibration && confBlended.calibration.source === 'asset-class-direction-horizon', JSON.stringify(confBlended));
check('uses a conservative lower estimate rather than the raw blended hit rate', confBlended && confBlended.estimatedWinRate < confBlended.rawEstimatedWinRate && confBlended.estimatedWinRate >= 0.68, JSON.stringify(confBlended));
check('strong matching empirical support plus historical basis: actionable', confBlended && confBlended.actionable === true, JSON.stringify(confBlended));
const confWeakAgreement = mod.currentSignalConfidence(
  { symbol: 'X', asset_class: 'crypto', dir: 1, score: 84, agree: 2, total: 10, horizon: { days: 1, basis: 'historical' }, range: { basis: 'historical' } },
  {
    pooled: { 8: { correct: 72, total: 100, accuracy: 0.72 } },
    detailed: { 'crypto|1|24|8': { correct: 29, total: 30, accuracy: 29 / 30 } }
  },
  { correct: 45, total: 50, effectiveSamples: 50 },
  undefined,
  { hits: 70, total: 100, effectiveSamples: 100 }
);
check('weak current agreement blocks an alert even with decent history', confWeakAgreement && confWeakAgreement.actionable === false, JSON.stringify(confWeakAgreement));
const confCalibrationOnly = mod.currentSignalConfidence(
  { symbol: 'X', asset_class: 'stock', dir: -1, score: 91, agree: 7, total: 10, horizon: { days: 7, basis: 'methodology' }, range: { basis: 'methodology' } },
  { 9: { correct: 110, total: 120, accuracy: 110 / 120 } },
  null
);
check('bucket calibration alone cannot qualify a call without asset evidence and historical horizon/range', confCalibrationOnly && confCalibrationOnly.actionable === false, JSON.stringify(confCalibrationOnly));
const confThinAssetRecord = mod.currentSignalConfidence(
  { symbol: 'X', asset_class: 'crypto', dir: 1, score: 84, agree: 7, total: 10, horizon: { days: 1, basis: 'historical' }, range: { basis: 'historical' } },
  {},
  { correct: 16, total: 20 }
);
check('a raw 80% record with only 20 outcomes does not clear the conservative alert bar', confThinAssetRecord && confThinAssetRecord.actionable === false && confThinAssetRecord.estimatedWinRate < 0.68, JSON.stringify(confThinAssetRecord));
check('lowerConfidenceBound is below the raw rate for finite evidence, not a fabricated certainty', mod.lowerConfidenceBound(45, 50) < 0.9 && mod.lowerConfidenceBound(45, 50) > 0.68, mod.lowerConfidenceBound(45, 50));

console.log('\n== gateBoardsBySignalConfidence: exact current setup must earn publication ==');
const setupRow = {
  symbol: 'BTC', name: 'Bitcoin', dir: 1, score: 94, price: 100,
  conf: { agree: 8, total: 10 },
  horizon: { days: 1, label: '~1 day', basis: 'historical' },
  range: { low: 95, high: 112, basis: 'historical' }
};
const setupBoards = { breakout: [setupRow], breakdown: [], universe: 1 };
const setupReliability = { 24: { 'crypto|BTC|composite|1': { correct: 90, total: 100, effectiveSamples: 100 } }, 168: {} };
const setupRangeReliability = { 'crypto|BTC|24': { hits: 70, total: 100, effectiveSamples: 100 } };
const matchingCalibration = {
  pooled: {},
  detailed: { 'crypto|1|24|9': { correct: 90, total: 100, effectiveSamples: 100 } }
};
const setupPublished = mod.gateBoardsBySignalConfidence(setupBoards, 'crypto', setupReliability, matchingCalibration, undefined, setupRangeReliability);
check('matching direction, horizon, score bucket, calibration, and asset record preserve the call', setupPublished.breakout[0].dir === 1 && setupPublished.breakout[0].confidence && setupPublished.breakout[0].confidence.conservative_edge > 0, JSON.stringify(setupPublished.breakout[0]));
const pooledSetupCalibration = {
  pooled: { 9: { correct: 95, total: 100, effectiveSamples: 100 } },
  detailed: {}
};
const pooledSetupWithheld = mod.gateBoardsBySignalConfidence(setupBoards, 'crypto', setupReliability, pooledSetupCalibration, undefined, setupRangeReliability);
check('a strong pooled score bucket cannot replace matching class, direction, and horizon calibration', pooledSetupWithheld.breakout[0].dir === 0 && pooledSetupWithheld.breakout[0].horizon === null && pooledSetupWithheld.breakout[0].range === null, JSON.stringify(pooledSetupWithheld.breakout[0]));
const mismatchedCalibration = {
  pooled: {},
  detailed: { 'crypto|-1|24|9': { correct: 90, total: 100, effectiveSamples: 100 } }
};
const setupWithheld = mod.gateBoardsBySignalConfidence(setupBoards, 'crypto', setupReliability, mismatchedCalibration, undefined, setupRangeReliability);
check('evidence from the wrong direction cannot launder this setup into a call', setupWithheld.breakout[0].dir === 0 && setupWithheld.breakout[0].horizon === null && setupWithheld.breakout[0].range === null, JSON.stringify(setupWithheld.breakout[0]));
check('per-setup withholding carries an explicit reason', setupWithheld.breakout[0].abstained && setupWithheld.breakout[0].abstained.reason === 'unproven-current-setup');
const wrongSideReliability = { 24: { 'crypto|BTC|composite|-1': { correct: 95, total: 100, effectiveSamples: 100 } }, 168: {} };
const wrongSideWithheld = mod.gateBoardsBySignalConfidence(setupBoards, 'crypto', wrongSideReliability, matchingCalibration, undefined, setupRangeReliability);
check('the asset\'s opposite-side record cannot authorize this direction', wrongSideWithheld.breakout[0].dir === 0);
const overwideRange = { 'crypto|BTC|24': { hits: 98, total: 100, effectiveSamples: 100 } };
const uncalibratedRangeWithheld = mod.gateBoardsBySignalConfidence(setupBoards, 'crypto', setupReliability, matchingCalibration, undefined, overwideRange);
check('a near-always-hit band is rejected as uncalibrated/too broad rather than advertised as precise', uncalibratedRangeWithheld.breakout[0].dir === 0);
check('range calibration reports both coverage and the declared nominal target', mod.rangeCalibrationEvidence(setupRangeReliability['crypto|BTC|24']).qualified === true && mod.rangeCalibrationEvidence(setupRangeReliability['crypto|BTC|24']).nominalCoverage === 0.68);

const sanitizedOldPayload = mod.sanitizePayloadForPublication({
  classSkill: { crypto: { proven: true } },
  crypto: { breakout: [{ ...setupRow, confidence: { calibration_source: 'pooled', asset_effective_samples: 999, calibration_effective_samples: 999 } }] },
  stocks: {}, highAccuracy: [{ symbol: 'BTC', dir: 1, horizon: { days: 1 }, range: { low: 1, high: 2 } }],
  dayRange: { 'crypto|BTC': { entry: { side: 'short', target: 90 }, side: 'short', target: 90 } }
});
check('publication sanitizer strips stale cached calls that lack exact evidence', sanitizedOldPayload.crypto.breakout[0].dir === 0 && sanitizedOldPayload.crypto.breakout[0].horizon === null && sanitizedOldPayload.crypto.breakout[0].range === null);
check('publication sanitizer strips trade fields from track-record and measurement-only panels', !Object.hasOwn(sanitizedOldPayload.highAccuracy[0], 'dir') && !Object.hasOwn(sanitizedOldPayload.dayRange['crypto|BTC'], 'entry') && !Object.hasOwn(sanitizedOldPayload.dayRange['crypto|BTC'], 'side'));

console.log('\n== api: KV populated by the "Action" (mirrors what build-signals.mjs writes) ==');
const warmEnv = { FCS_CACHE: new MockKV() };
await warmEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify(built));
const warm = await worker.fetch(new Request('https://x.com/signals/api/signals'), warmEnv, ctx);
check('warm marked hit', warm.headers.get('x-fcs-cache') === 'hit', warm.headers.get('x-fcs-cache'));
const warmBody = await warm.json();
check('warm returns the stored payload', warmBody.generated_at === built.generated_at);

console.log('\n== api: stale KV (Action missed a cycle) still serves, just flagged ==');
const staleEnv = { FCS_CACHE: new MockKV() };
await staleEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify({ ...built, generated_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString() }));
const stale = await worker.fetch(new Request('https://x.com/signals/api/signals'), staleEnv, ctx);
check('serves stale cache, marked "stale"', stale.headers.get('x-fcs-cache') === 'stale', stale.headers.get('x-fcs-cache'));
check('stale response body still has real data', (await stale.json()).crypto.breakout.length > 0);

console.log('\n== api: /api/scalp — current measurement-only contract ==');
const scalpApiEnv = { FCS_CACHE: new MockKV() };
await scalpApiEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify(scalpPayload));
await scalpApiEnv.FCS_CACHE.put(mod.LIVE_PRICE_CACHE_KEY, JSON.stringify({ ...scalpLive, crypto: { BTC: { price: 107, at: Date.now() } }, generated_at: new Date().toISOString() }));
await scalpApiEnv.FCS_CACHE.put('signals:session-extremes', JSON.stringify({...scalpSession,date:new Date().toISOString().slice(0,10)}));
const scalpApi = await worker.fetch(new Request('https://x.com/signals/api/scalp'), scalpApiEnv, ctx);
const scalpApiBody = await scalpApi.json();
check('scalp endpoint is never browser/CDN cached', scalpApi.headers.get('cache-control') === 'no-store', scalpApi.headers.get('cache-control'));
check('scalp endpoint serves assets plus both freshness timestamps', scalpApiBody.assets && scalpApiBody.assets.length === 1 && scalpApiBody.generated_at && scalpApiBody.prices_generated_at, JSON.stringify(scalpApiBody));
check('scalp endpoint exposes measurements without a directional call',
  scalpApiBody.assets.every((x) => !Object.hasOwn(x, 'dir') && !Object.hasOwn(x, 'confidence') && !Object.hasOwn(x, 'target') && !Object.hasOwn(x, 'peaked') && !Object.hasOwn(x, 'bottomed')),
  JSON.stringify(scalpApiBody.assets));
const scalpApiJson = JSON.stringify(scalpApiBody);
check('scalp endpoint has no nested side, entry, or target escape hatch', !scalpApiJson.includes('"side":') && !scalpApiJson.includes('"entry":') && !scalpApiJson.includes('"target":'), scalpApiJson);
const scalpApiEmpty = await worker.fetch(new Request('https://x.com/signals/api/scalp'), { FCS_CACHE: new MockKV() }, ctx);
check('scalp endpoint with no model cache fails closed with an error body', scalpApiEmpty.status === 200 && typeof (await scalpApiEmpty.json()).error === 'string');

console.log('\n== api: /api/intraday — deprecated route fails closed even with stale directional KV ==');
const intradayEmptyEnv = { FCS_CACHE: new MockKV() };
const intradayEmpty = await worker.fetch(new Request('https://x.com/signals/api/intraday'), intradayEmptyEnv, ctx);
const intradayEmptyBody = await intradayEmpty.json();
check('deprecated route stays 200 but explicitly publishes no call', intradayEmpty.status === 200 && intradayEmptyBody.deprecated === true && intradayEmptyBody.direction === null && intradayEmptyBody.horizon === null && intradayEmptyBody.target === null);

const intradayPayload = {
  generated_at: new Date().toISOString(),
  watchlist: [
    { symbol: 'BTC', assetClass: 'crypto', price: 65000, dir: 1, peaked: false, bottomed: false, horizonMinutes: 15, horizonLabel: '15m', basis: 'methodology', confidence: null }
  ],
  trackRecord: { crypto: { wins: 6, losses: 4, total: 10, winRate: 0.6, avgReturnPct: 3.2 } }
};
const intradayWarmEnv = { FCS_CACHE: new MockKV() };
await intradayWarmEnv.FCS_CACHE.put(mod.INTRADAY_CACHE_KEY, JSON.stringify(intradayPayload));
const intradayWarm = await worker.fetch(new Request('https://x.com/signals/api/intraday'), intradayWarmEnv, ctx);
const intradayBody = await intradayWarm.json();
check('old directional KV is ignored rather than republished', intradayWarm.headers.get('x-fcs-cache') === 'disabled' && !Object.hasOwn(intradayBody, 'watchlist') && intradayBody.direction === null);
const intradayBodyStr = JSON.stringify(intradayBody).toLowerCase();
check('no leverage field anywhere in the served payload', !intradayBodyStr.includes('leverage'));
check('no liquidation field anywhere in the served payload', !intradayBodyStr.includes('liquidat'));
check('no position-size/margin field anywhere in the served payload', !intradayBodyStr.includes('margin') && !intradayBodyStr.includes('positionsize') && !intradayBodyStr.includes('position_size'));

const intradayStaleEnv = { FCS_CACHE: new MockKV() };
await intradayStaleEnv.FCS_CACHE.put(mod.INTRADAY_CACHE_KEY, JSON.stringify({ ...intradayPayload, generated_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() }));
const intradayStale = await worker.fetch(new Request('https://x.com/signals/api/intraday'), intradayStaleEnv, ctx);
check('stale directional cache is also disabled and never served', intradayStale.headers.get('x-fcs-cache') === 'disabled' && (await intradayStale.json()).direction === null);

console.log('\n== api: live prices (between-build ticks, real fetch, symbols only from KV) ==');
const pricesEmptyEnv = { FCS_CACHE: new MockKV() };
const pricesEmpty = await worker.fetch(new Request('https://x.com/signals/api/prices'), pricesEmptyEnv, ctx);
check('no build yet: still 200 with an error body, not a crash', pricesEmpty.status === 200 && typeof (await pricesEmpty.json()).error === 'string');

const pricesEnv = { FCS_CACHE: new MockKV() };
await pricesEnv.FCS_CACHE.put(mod.CACHE_KEY, JSON.stringify(built));
const pricesResp = await worker.fetch(new Request('https://x.com/signals/api/prices'), pricesEnv, ctx);
check('live prices route never browser/CDN-cached (always no-store)', pricesResp.headers.get('cache-control') === 'no-store', pricesResp.headers.get('cache-control'));
check('first call is a live-price cache miss (nothing cached yet)', pricesResp.headers.get('x-fcs-live-cache') === 'miss', pricesResp.headers.get('x-fcs-live-cache'));
const pricesBody = await pricesResp.json();
const displayedCryptoSymbols = new Set(built.crypto.breakout.concat(built.crypto.breakdown).map(r => r.symbol));
const displayedStockSymbols = new Set(built.stocks.breakout.concat(built.stocks.breakdown).map(r => r.symbol));
check('crypto live prices keyed by ticker symbol, not CoinGecko id', [...displayedCryptoSymbols].some(sym => pricesBody.crypto[sym] && typeof pricesBody.crypto[sym].price === 'number'));
const solRow = built.crypto.breakout.concat(built.crypto.breakdown).find(r => r.symbol === 'SOL');
check('an asset rejected for missing trustworthy daily history is not reintroduced by the live-price layer', !solRow && !pricesBody.crypto.SOL);
check('stock live prices keyed by symbol with numeric price + chg24h', [...displayedStockSymbols].every(sym => pricesBody.stocks[sym] && typeof pricesBody.stocks[sym].price === 'number' && typeof pricesBody.stocks[sym].chg24h === 'number'));

console.log('\n== api: live prices say where they came from and how old they are (2026-12-20) ==');
{
  const row = (symbol, id, price) => ({ symbol, id, price, chg24h: 1 });
  const BUILT = '2026-12-20T16:52:59.896Z';
  const base = { generated_at: BUILT, binanceSpotSymbols: ['BTC', 'ETH', 'ORCA'], stocks: { breakout: [row('AAPL', null, 200)] },
    crypto: { breakout: [row('BTC', 'bitcoin', 64000), row('ETH', 'ethereum', 1890), row('LINK', 'chainlink', 14)], breakdown: [], favorites: [] } };
  const real = globalThis.fetch;
  const run = async (payload, routes) => {
    globalThis.fetch = (u) => { const k = Object.keys(routes).find((x) => String(u).includes(x)); return k ? Promise.resolve({ ok: true, status: 200, json: async () => routes[k] }) : Promise.reject(new Error('down')); };
    try { return await mod.buildLivePrices({}, payload); } finally { globalThis.fetch = real; }
  };
  const tick = (s, last, open) => ({ symbol: s + 'USDT', lastPrice: String(last), openPrice: String(open), closeTime: Date.now() });
  const sec = Math.floor(Date.now() / 1000);
  const good = await run(base, { 'data-api.binance.vision': [tick('BTC', 64100, 62000), tick('ETH', 1900, 1920)], '/simple/price': { chainlink: { usd: 14.35, usd_24h_change: 2, last_updated_at: sec } } });
  check('Binance serves the coins the build matched to it, CoinGecko the rest', good.crypto.BTC.price === 64100 && good.crypto.LINK.price === 14.35 && good.feed.live === 3 && good.feed.binance === 2, JSON.stringify(good.feed));
  check('the 24h change comes from the same ticker', Math.abs(good.crypto.BTC.chg24h - (64100 / 62000 - 1) * 100) < 1e-9);
  check('a live feed is stamped now', Date.now() - Date.parse(good.generated_at) < 60000 && good.feed.copied.length === 0);
  const down = await run(base, {});
  check('with every source down the prices are the build\'s, and so is their time', down.generated_at === BUILT && down.crypto.BTC.price === 64000 && down.crypto.BTC.copied_from === BUILT && down.feed.live === 0, JSON.stringify(down.feed));
  check('a failed fetch is still remembered as a fetch, so a struggling source is not hit on every request', mod.isLivePriceFresh(down) && !mod.isLivePriceFresh({ ...down, fetched_at: new Date(Date.now() - 90000).toISOString() }));
  check('copied prices never become today\'s high or low', Object.keys(mod.updateSessionExtremes(null, down, '2026-12-20T17:52:00Z').bySymbol).length === 0);
  const merged = mod.mergeLivePrices(base, down);
  const newer = { ...base, generated_at: '2026-12-20T17:53:00.000Z', crypto: { breakout: [row('BTC', 'bitcoin', 65000)], breakdown: [] } };
  const over = mod.mergeLivePrices(newer, down).crypto.breakout[0];
  check('a copy from the last build never replaces the price of a newer one', over.price === 65000 && over.price_at === newer.generated_at, JSON.stringify(over));
  const stopped = mod.mergeLivePrices(newer, { crypto: { BTC: { price: 64100, chg24h: 1 } }, stocks: {}, generated_at: BUILT }).crypto.breakout[0];
  check('nor does a price layer that stopped an hour before the build', stopped.price === 65000, JSON.stringify(stopped));
  const tenBefore = Date.parse(newer.generated_at) - 600_000;
  const rolled = mod.mergeLivePrices(newer, { crypto: { BTC: { price: 64100, chg24h: 1, at: tenBefore } }, stocks: {}, generated_at: new Date(tenBefore + 1000).toISOString() }).crypto.breakout[0];
  check('nor a quote ten minutes older than the board', rolled.price === 65000 && rolled.price_at === newer.generated_at, JSON.stringify(rolled));
  const midnight = '2026-12-21T00:02:00.000Z', late = Date.parse('2026-12-20T23:59:30Z');
  const opened = mod.updateSessionExtremes(null, { crypto: { BTC: { price: 1, at: late }, ETH: { price: 2, at: late + 60_000 } }, stocks: { AAPL: { price: 3, traded_at: late - 3 * 3_600_000 }, SPY: { price: 4 } } }, midnight).bySymbol;
  check("yesterday's last trade is not part of today's high and low", Object.keys(opened).sort().join() === 'crypto|ETH,stock|SPY', JSON.stringify(opened));
  check('a copied price keeps its own time on the row', merged.crypto.breakout[0].price_at === BUILT && merged.prices_generated_at === BUILT);
  const part = await run(base, { 'data-api.binance.vision': [tick('BTC', 64100, 62000), tick('ETH', 1900, 1920)] });
  check('one missing coin is marked without ageing the rest', part.crypto.LINK.copied_from === BUILT && part.feed.copied.join() === 'LINK' && Date.now() - Date.parse(part.generated_at) < 60000);
  const orca = { ...base, crypto: { breakout: [row('ORCA', 'orca', 0.99), row('BTC', 'bitcoin', 64000)], breakdown: [] } };
  const odd = await run(orca, { 'data-api.binance.vision': [tick('ORCA', 0, 1), tick('BTC', 6410, 6400)], '/simple/price': { orca: { usd: 1.01, last_updated_at: sec }, bitcoin: { usd: 64050, last_updated_at: sec } } });
  check('a zero price and a price ten times off are both refused, and CoinGecko answers by id', odd.crypto.ORCA.price === 1.01 && odd.crypto.BTC.price === 64050, JSON.stringify(odd.crypto));
  const jump = { ...base, crypto: { breakout: [row('BTC', 'bitcoin', 64000), row('LINK', 'chainlink', 14)], breakdown: [] } };
  const alone = await run(jump, { 'data-api.binance.vision': [tick('BTC', 640, 640)], '/simple/price': { bitcoin: { usd: 130000, last_updated_at: sec }, chainlink: { usd: 30, last_updated_at: sec } } });
  check('CoinGecko cannot double a price on its own word either', alone.crypto.BTC.copied_from === BUILT && alone.crypto.LINK.copied_from === BUILT, JSON.stringify(alone.crypto));
  const both = await run(jump, { 'data-api.binance.vision': [tick('BTC', 131000, 64000)], '/simple/price': { bitcoin: { usd: 130000, last_updated_at: sec }, chainlink: { usd: 14, last_updated_at: sec } } });
  check('a real jump is shown once both sources agree on it', both.crypto.BTC.price === 130000 && both.crypto.BTC.copied_from === undefined, JSON.stringify(both.crypto));
  const hourAgo = Date.now() - 3_600_000;
  const stale = await run(jump, { 'data-api.binance.vision': [{ ...tick('BTC', 64100, 62000), closeTime: hourAgo }], '/simple/price': { bitcoin: { usd: 64200, last_updated_at: Math.floor(hourAgo / 1000) }, chainlink: { usd: 14.1, last_updated_at: Math.floor(Date.now() / 1000) } } });
  for (const [label, closeTime] of [['no time', undefined], ["tomorrow's time", Date.now() + 86_400_000]]) {
    const r = await run(jump, { 'data-api.binance.vision': [{ ...tick('BTC', 64100, 62000), closeTime }] });
    check(`a quote with ${label} is not a live price either`, r.crypto.BTC.copied_from === BUILT && r.feed.live === 0, JSON.stringify(r.crypto));
  }
  const thin = await run(jump, { 'data-api.binance.vision': [{ ...tick('BTC', 64100, 62000), count: 40 }], '/simple/price': { bitcoin: { usd: 64200, last_updated_at: sec } } });
  check('a pair that hardly trades is not asked for a live price', thin.crypto.BTC.price === 64200 && thin.feed.binance === 0, JSON.stringify(thin));
  check('a quote that is old by its own clock is not a live price', stale.crypto.BTC.copied_from === BUILT && stale.crypto.LINK.price === 14.1, JSON.stringify(stale.crypto));
  const CARRIED = '2026-12-20T11:00:00.000Z';
  const carried = await run({ ...base, crypto: { ...base.crypto, carriedForward: { from: CARRIED } } }, {});
  check('a board carried over from an earlier build is as old as that build', carried.generated_at === CARRIED && carried.crypto.BTC.copied_from === CARRIED && carried.stocks.AAPL.copied_from === BUILT, JSON.stringify(carried));
  const clash = { ...base, binanceSpotSymbols: ['BTC', 'AERO'], crypto: { breakout: [row('BTC', 'bitcoin', 64000), row('AERO', 'aero', 0.41)], breakdown: [row('AERO', 'other-aero', 0.415), row('BTC', 'bitcoin', 64000)] } };
  let clashAsked = '', clashed;
  globalThis.fetch = (u) => { clashAsked += decodeURIComponent(String(u)); return Promise.reject(new Error('down')); };
  try { clashed = await mod.buildLivePrices({}, clash); } finally { globalThis.fetch = real; }
  check('two coins with one ticker get no live price at all, however close they trade', !('AERO' in clashed.crypto) && !/AERO|aero/.test(clashAsked), JSON.stringify(clashed.crypto));
  check('a coin on two boards is one coin, and is asked for once', clashAsked.split('BTCUSDT').length === 2 && 'BTC' in clashed.crypto, clashAsked);
  const kept = mod.mergeLivePrices(clash, clashed);
  check('and each keeps its own hourly price', kept.crypto.breakout[1].price === 0.41 && kept.crypto.breakdown[0].price === 0.415, JSON.stringify([kept.crypto.breakout[1], kept.crypto.breakdown[0]]));
  const ranged = { ...base, crypto: { ...base.crypto, favorites: [row('BTC', 'bitcoin', 64000)] }, dailyRange: built.dailyRange };
  const session = { date: BUILT.slice(0, 10), bySymbol: { 'crypto|BTC': { open: 60000, high: 64500, low: 59000 } } };
  const reads = (live) => Object.keys(mod.attachDayRange(ranged, live, session).dayRange || {});
  check('a copied or missing price gives no reading of where the day stands', !reads(down).length && !reads({ crypto: {}, stocks: {} }).length, JSON.stringify(reads(down)));
  const zone = { date: '2026-12-20', bySymbol: { BTC: { open: 60000, top: 63000, bottom: 50000, upLog: 0.05, downLog: 0.05 } } };
  check('an old copied price cannot fire a near-high push', mod.dueDayZoneAlerts(zone, { BTC: { price: 64000 } }, '2026-12-20T19:00:00Z').length === 1 && mod.dueDayZoneAlerts(zone, { BTC: { price: 64000, copied_from: BUILT } }, '2026-12-20T19:00:00Z').length === 0);
}
check('the build lists only coins whose Binance series it matched', Array.isArray(built.binanceSpotSymbols));

console.log('\n== api: live prices, second call within the window reuses the cache (CoinGecko/Yahoo rate-limit guard) ==');
const pricesResp2 = await worker.fetch(new Request('https://x.com/signals/api/prices'), pricesEnv, ctx);
check('second call within the TTL is a cache hit', pricesResp2.headers.get('x-fcs-live-cache') === 'hit', pricesResp2.headers.get('x-fcs-live-cache'));
const pricesBody2 = await pricesResp2.json();
check('cache hit serves the identical previously-fetched body (same generated_at)', pricesBody2.generated_at === pricesBody.generated_at);
check('response never leaks a raw CoinGecko id key', Object.keys(pricesBody.crypto).every(k => displayedCryptoSymbols.has(k)));

console.log('\n== api: live prices cover every DISPLAYED crypto section, not just the two ranked boards ==');
// A pinned favorite usually is NOT in a top 10 — that is the whole reason the
// section exists — and before this it got no tick at all: an hour-old build
// price on screen, and no contribution to the session extremes attachDayRange
// divides by dailyRange, so its day-range read never formed.
const pinnedEnv = { FCS_CACHE: new MockKV() };
const pinnedPayload = {
  ...built,
  crypto: {
    ...built.crypto,
    breakout: built.crypto.breakout.filter(r => r.symbol !== 'BTC'),
    breakdown: built.crypto.breakdown.filter(r => r.symbol !== 'BTC'),
    favorites: built.crypto.favorites.filter(r => r.symbol === 'BTC'),
    longTermPotential: built.crypto.breakout.filter(r => r.symbol === 'LINK')
  }
};
const pinnedLive = await mod.buildLivePrices(pinnedEnv, pinnedPayload);
check('a favorite on neither ranked board still gets a live tick', pinnedLive.crypto.BTC && typeof pinnedLive.crypto.BTC.price === 'number', JSON.stringify(Object.keys(pinnedLive.crypto)));
check('the long-term-potential section is covered too, on the same "it is on screen" reasoning', pinnedLive.crypto.LINK && typeof pinnedLive.crypto.LINK.price === 'number', JSON.stringify(Object.keys(pinnedLive.crypto)));
check('and it feeds the session extremes the day-range read is built from', mod.updateSessionExtremes(null, pinnedLive, new Date(pinnedLive.crypto.BTC.at).toISOString()).bySymbol['crypto|BTC'] != null);
check('still no symbol the payload does not display anywhere', Object.keys(pinnedLive.crypto).every(s => ['BTC', 'ETH', 'LINK'].includes(s)), JSON.stringify(Object.keys(pinnedLive.crypto)));
check('an asset rejected for untrustworthy daily history is still not reintroduced by the wider section sweep', !pinnedLive.crypto.SOL && !pinnedLive.crypto.XLM);

console.log('\n== techniqueBreakdown: every technique\'s own accuracy for one asset, not just the best ==');
const breakdownReliability = {
  'BTC|rsi': { correct: 18, accuracy: 0.9, total: 20 },
  'BTC|macd': { correct: 8, accuracy: 0.4, total: 20 },
  'BTC|momentum': { correct: 5, accuracy: 0.5, total: 10 } // below MIN_RELIABILITY_SAMPLES(20) -> excluded
};
const breakdownByHorizon = { 24: { 'BTC|rsi': { correct: 19, total: 20 } }, 168: { 'BTC|rsi': { correct: 12, total: 20 } } };
const breakdown = mod.techniqueBreakdown(breakdownReliability, breakdownByHorizon, 'BTC');
check('includes every technique with enough samples, not just the top one', breakdown.some(t => t.id === 'rsi') && breakdown.some(t => t.id === 'macd'), JSON.stringify(breakdown));
check('excludes a technique below MIN_RELIABILITY_SAMPLES', !breakdown.some(t => t.id === 'momentum'));
check('sorted by accuracy, best first', breakdown[0].id === 'rsi' && breakdown[0].accuracy === 0.9);
check('carries the measured per-horizon split (an empirically-measured leading/lagging read) when it exists', breakdown[0].byHorizon && breakdown[0].byHorizon[24].accuracy === 0.95 && breakdown[0].byHorizon[168].accuracy === 0.6, JSON.stringify(breakdown[0]));
check('a technique with no per-horizon data at MIN_RELIABILITY_SAMPLES omits byHorizon rather than fabricating it', breakdown.find(t => t.id === 'macd').byHorizon === undefined);
check('empty input: empty array, not an error', mod.techniqueBreakdown(null, null, 'BTC').length === 0);

console.log('\n== api: /api/asset/:symbol — per-asset drill-down, a deliberate narrow exception to "Worker only reads KV" ==');
// 35 snapshot rows, not 2: the drift calc compares the trailing 30 against
// the full history, so a fixture with 30 or fewer rows can never show any
// drift at all (both windows would be identical) — this needs to exceed
// 30 to actually exercise "recent window differs from all-time."
const snapshotRows = [];
for (let i = 0; i < 30; i++) snapshotRows.push({ symbol: 'BTC', snapshot_date: `2026-08-${String(30 - i).padStart(2, '0')}`, score: 96, samples: 40 }); // 30 recent days at 96
for (let i = 0; i < 5; i++) snapshotRows.push({ symbol: 'BTC', snapshot_date: `2026-06-${String(25 - i).padStart(2, '0')}`, score: 50, samples: 20 }); // 5 older days at 50, pulling the all-time average down
const expectedRecentAvg = 96;
const expectedAllTimeAvg = (30 * 96 + 5 * 50) / 35;
const expectedDrift = Math.round(expectedRecentAvg - expectedAllTimeAvg);
const assetSeed = {
  technique_reliability: [
    { symbol: 'BTC', technique_id: 'rsi', horizon_hours: 24, correct: 19, total: 20, accuracy: 0.95 },
    { symbol: 'BTC', technique_id: 'macd', horizon_hours: 168, correct: 8, total: 20, accuracy: 0.4 }
  ],
  range_reliability: [{ symbol: 'BTC', horizon_hours: 24, hits: 18, total: 20, accuracy: 0.9 }],
  asset_score_snapshots: snapshotRows
};
const d1Env = { FCS_CACHE: new MockKV(), FCS_DB: new MockD1(assetSeed) };
const assetResp = await worker.fetch(new Request('https://x.com/signals/api/asset/btc'), d1Env, ctx);
const assetBody = await assetResp.json();
check('200 with the requested symbol uppercased', assetResp.status === 200 && assetBody.symbol === 'BTC', JSON.stringify(assetBody));
check('carries every technique for this symbol, not just the best one', assetBody.techniques.length === 2, JSON.stringify(assetBody.techniques));
check('a known technique_id carries its TECHNIQUE_META leading/lagging classification', assetBody.techniques.find(t => t.id === 'rsi').leading === true);
check('range-prediction hit rate present', assetBody.range.length === 1 && assetBody.range[0].hits === 18);
check('score history present, most-recent-first', assetBody.scoreHistory.length === 35 && assetBody.scoreHistory[0].date === '2026-08-30');
check('drift computed correctly: recent-30 average vs. the full all-time average', assetBody.drift === expectedDrift, `got ${assetBody.drift}, expected ${expectedDrift}`);

const noD1Resp = await worker.fetch(new Request('https://x.com/signals/api/asset/BTC'), emptyEnv, ctx);
const noD1Body = await noD1Resp.json();
check('D1 not bound: graceful message, not a crash', noD1Resp.status === 200 && typeof noD1Body.error === 'string', JSON.stringify(noD1Body));

const unknownSymbolResp = await worker.fetch(new Request('https://x.com/signals/api/asset/NOPE'), d1Env, ctx);
const unknownSymbolBody = await unknownSymbolResp.json();
check('unknown symbol: empty arrays, not an error (no data yet, not a failure)', unknownSymbolBody.techniques.length === 0 && unknownSymbolBody.range.length === 0 && unknownSymbolBody.drift === null, JSON.stringify(unknownSymbolBody));

console.log('\n== api: /api/asset/:symbol is rate-limited per IP (marginal defense-in-depth only — see the code comment on why the real fix is a zone-level Cloudflare rule) ==');
const rlRequest = (ip) => new Request('https://x.com/signals/api/asset/BTC', { headers: { 'CF-Connecting-IP': ip } });
let lastRlResp;
for (let i = 0; i < 40; i++) lastRlResp = await worker.fetch(rlRequest('203.0.113.5'), d1Env, ctx);
check('the 40th request from one IP within the window still succeeds', lastRlResp.status === 200, lastRlResp.status);
const rl41st = await worker.fetch(rlRequest('203.0.113.5'), d1Env, ctx);
check('the 41st request from the same IP within the window is rate-limited (429)', rl41st.status === 429, rl41st.status);
check('rate-limit response includes Retry-After', rl41st.headers.get('retry-after') === '60');
const rlDifferentIp = await worker.fetch(rlRequest('203.0.113.9'), d1Env, ctx);
check('a different IP is not affected by another IP\'s rate limit', rlDifferentIp.status === 200, rlDifferentIp.status);

console.log('\n== api: /api/feed — RSS feed of every notification actually sent (2026-08-24, "a sort of rss feed on the side for the news and notifications") ==');
const feedSeed = {
  technique_reliability: [], range_reliability: [], asset_score_snapshots: [],
  notification_log: [
    { kind: 'hack', symbol: 'BTC', title: 'URGENT: BTC hacked', message: 'BTC: "Some & <Weird> Exchange" -- $1.2M, "exploit", 2026-08-23.', click_url: 'https://frontiercapitalsignals.com/signals/', sent_at: '2026-08-24T01:00:00.000Z' },
    { kind: 'reversal', symbol: 'ETH', title: 'ETH bottomed', message: 'ETH (crypto) flagged a bottomed reversal near 2400.', click_url: 'https://frontiercapitalsignals.com/signals/', sent_at: '2026-08-23T12:00:00.000Z' }
  ]
};
const feedEnv = { FCS_CACHE: new MockKV(), FCS_DB: new MockD1(feedSeed) };
const feedIp = '198.51.100.20'; // fresh IP, unrelated to the /api/asset/ rate-limit tests above (isRateLimited's tracking is shared/global across all routes, not per-route)
const feedResp = await worker.fetch(new Request('https://x.com/signals/api/feed', { headers: { 'CF-Connecting-IP': feedIp } }), feedEnv, ctx);
const feedBody = await feedResp.text();
check('served as RSS XML with the right content-type', feedResp.status === 200 && (feedResp.headers.get('content-type') || '').includes('application/rss+xml'), feedResp.headers.get('content-type'));
check('valid RSS 2.0 envelope (channel title/link/description present)', feedBody.includes('<rss version="2.0">') && feedBody.includes('<channel>') && feedBody.includes('<title>Frontier Capital Signals'), feedBody.slice(0, 200));
check('both seeded notifications appear as items, most recent first', feedBody.indexOf('BTC hacked') < feedBody.indexOf('ETH bottomed') && feedBody.indexOf('ETH bottomed') !== -1);
check('XML-escapes special characters in title/message (a raw & or < would produce invalid, unparseable XML)', feedBody.includes('Some &amp; &lt;Weird&gt; Exchange') && !feedBody.includes('Some & <Weird>'), feedBody.includes('Some & <Weird>'));
check('each item carries a stable, non-permalink guid and a real pubDate', feedBody.includes('<guid isPermaLink="false">fcs-hack-BTC-') && feedBody.includes('<pubDate>'));
check('feed link auto-discovery tag present in the dashboard page head', pageText.includes('rel="alternate"') && pageText.includes('type="application/rss+xml"') && pageText.includes('/signals/api/feed'));
check('visible feed link present on the dashboard', pageText.includes('rss-link') && pageText.includes('Alerts RSS feed'));

const feedNoD1Resp = await worker.fetch(new Request('https://x.com/signals/api/feed', { headers: { 'CF-Connecting-IP': '198.51.100.21' } }), emptyEnv, ctx);
check('D1 not bound: graceful 503, not a crash', feedNoD1Resp.status === 503);

const feedEmptyEnv = { FCS_CACHE: new MockKV(), FCS_DB: new MockD1({ technique_reliability: [], range_reliability: [], asset_score_snapshots: [], notification_log: [] }) };
const feedEmptyResp = await worker.fetch(new Request('https://x.com/signals/api/feed', { headers: { 'CF-Connecting-IP': '198.51.100.22' } }), feedEmptyEnv, ctx);
const feedEmptyBody = await feedEmptyResp.text();
check('no notifications sent yet: still a valid, well-formed empty feed, not an error', feedEmptyResp.status === 200 && feedEmptyBody.includes('<channel>') && feedEmptyBody.includes('</channel>'), feedEmptyBody.slice(0, 200));

console.log('\n== selectIntradayWatchlist: curated day-trading watchlist, liquidity-proxied by open interest ==');
const wlCrypto = [
  { symbol: 'BTC', id: 'bitcoin' },
  { symbol: 'ETH', id: 'ethereum' },
  { symbol: 'SOL', id: 'solana' },
  { symbol: 'NOFUNDING', id: 'no-funding-coin' } // qualifying crypto, but no matched perp market
];
const wlFunding = {
  BTC: { openInterest: 7000e6 },
  ETH: { openInterest: 4400e6 },
  SOL: { openInterest: 650e6 }
  // NOFUNDING deliberately absent — no real USDT perpetual for it
};
const wlStocks = ['AAPL', 'MSFT', 'NVDA', 'GOOGL', 'AMZN', 'META', 'TSLA', 'AVGO', 'JPM', 'GS'];
const watchlist = selectIntradayWatchlist(wlCrypto, wlFunding, wlStocks);
const wlCryptoOut = watchlist.filter(w => w.assetClass === 'crypto');
const wlStockOut = watchlist.filter(w => w.assetClass === 'stock');
check('crypto without a matched funding-map entry (no real perp market) is excluded', !wlCryptoOut.find(w => w.symbol === 'NOFUNDING'));
check('crypto sorted by open interest, highest first', wlCryptoOut.map(w => w.symbol).join(',') === 'BTC,ETH,SOL');
check('crypto entries carry the CoinGecko id (needed for coingeckoSimplePrice, not just the symbol)', wlCryptoOut[0].id === 'bitcoin');
check('equities: fixed 10 — SPY/QQQ plus the first 8 of the given stock watchlist, JPM/GS excluded (past the cap)', wlStockOut.map(w => w.symbol).join(',') === 'SPY,QQQ,AAPL,MSFT,NVDA,GOOGL,AMZN,META,TSLA,AVGO');
check('crypto watchlist respects CRYPTO_WATCHLIST_SIZE even with fewer qualifying coins than the cap (no padding/fabrication)', wlCryptoOut.length === 3 && wlCryptoOut.length <= CRYPTO_WATCHLIST_SIZE);
const manyCrypto = Array.from({ length: 40 }, (_, i) => ({ symbol: 'C' + i, id: 'coin' + i }));
const manyFunding = Object.fromEntries(manyCrypto.map((c, i) => [c.symbol, { openInterest: 40 - i }]));
const cappedWatchlist = selectIntradayWatchlist(manyCrypto, manyFunding, []);
check('crypto watchlist caps at CRYPTO_WATCHLIST_SIZE when more than enough qualify', cappedWatchlist.filter(w => w.assetClass === 'crypto').length === CRYPTO_WATCHLIST_SIZE);
check('empty funding map: no crypto qualifies, equities still populate', selectIntradayWatchlist(wlCrypto, {}, wlStocks).filter(w => w.assetClass === 'crypto').length === 0);

console.log('\n== parseBinanceKlines: real response shape, no network ==');
// Real Binance klines shape (confirmed live against api.binance.us):
// [openTime, open, high, low, close, volume, closeTime, quoteAssetVolume,
// trades, takerBuyBaseVol, takerBuyQuoteVol, ignore] — price/volume fields
// as strings, times as epoch ms.
const rawKlineFixture = [
  [1700000000000, '50000.00', '50500.50', '49800.25', '50250.75', '123.456', 1700003599999, '6180000.00', 5000, '60.0', '3020000.0', '0'],
  [1700003600000, '50250.75', '50900.00', '50100.00', '50800.10', '98.765', 1700007199999, '4980000.00', 4200, '45.0', '2260000.0', '0']
];
const parsedKlines = parseBinanceKlines(rawKlineFixture);
check('parses every row', parsedKlines.length === 2);
check('ts is a real ISO string derived from openTime (ms)', parsedKlines[0].ts === new Date(1700000000000).toISOString(), parsedKlines[0].ts);
check('close/high/low/volume parsed as real numbers, not strings', parsedKlines[0].close === 50250.75 && parsedKlines[0].high === 50500.50 && parsedKlines[0].low === 49800.25 && parsedKlines[0].volume === 123.456);
check('second row parses independently and correctly', parsedKlines[1].close === 50800.10 && parsedKlines[1].ts === new Date(1700003600000).toISOString());
check('non-array input: empty array, not a crash', parseBinanceKlines(null).length === 0 && parseBinanceKlines(undefined).length === 0 && parseBinanceKlines({}).length === 0);
check('empty array input: empty output', parseBinanceKlines([]).length === 0);

console.log('\n== nearestTick: nearest-within-tolerance lookup for irregularly-spaced ticks ==');
const T0 = new Date('2026-08-16T12:00:00Z').getTime();
const irregularTicks = [
  { tick_at: new Date(T0 - 42 * 60000).toISOString(), price: 100 },
  { tick_at: new Date(T0 - 31 * 60000).toISOString(), price: 101 }, // nearest to the -30min target below
  { tick_at: new Date(T0 - 12 * 60000).toISOString(), price: 105 },
  { tick_at: new Date(T0 - 3 * 60000).toISOString(), price: 108 }
];
check('finds the nearest tick within tolerance, not just the first candidate', mod.nearestTick(irregularTicks, T0 - 30 * 60000, 10 * 60000).price === 101);
check('a target with nothing within tolerance returns null, not a distant fallback', mod.nearestTick(irregularTicks, T0 - 90 * 60000, 10 * 60000) === null);
check('empty tick array: null, not a crash', mod.nearestTick([], T0, 10 * 60000) === null);
check('exact match wins over a slightly-off one', mod.nearestTick(irregularTicks, T0 - 3 * 60000, 10 * 60000).price === 108);

console.log('\n== firstTickAtOrAfter: intraday maturity never shortens the labeled horizon ==');
const oneSidedTarget = T0;
const oneSidedTicks = [
  { tick_at: new Date(oneSidedTarget + 7 * 60000).toISOString(), price: 107 },
  { tick_at: new Date(oneSidedTarget - 1 * 60000).toISOString(), price: 999 }, // closer, but before target
  { tick_at: new Date(oneSidedTarget + 2 * 60000).toISOString(), price: 102 }
];
const firstPostTarget = firstTickAtOrAfter(oneSidedTicks, oneSidedTarget, 10 * 60000);
check('chooses the first tick at/after target even when a pre-target tick is closer',
  firstPostTarget && firstPostTarget.price === 102 && firstPostTarget.tick_at === new Date(oneSidedTarget + 2 * 60000).toISOString(),
  JSON.stringify(firstPostTarget));
check('a pre-target tick by itself cannot score a matured horizon',
  firstTickAtOrAfter([{ tick_at: new Date(oneSidedTarget - 1).toISOString(), price: 100 }], oneSidedTarget, 10 * 60000) === null);
check('a post-target tick beyond tolerance is withheld rather than relabeled',
  firstTickAtOrAfter([{ tick_at: new Date(oneSidedTarget + 10 * 60000 + 1).toISOString(), price: 100 }], oneSidedTarget, 10 * 60000) === null);
check('invalid and non-positive prices cannot become maturity observations',
  firstTickAtOrAfter([
    { tick_at: new Date(oneSidedTarget).toISOString(), price: 0 },
    { tick_at: new Date(oneSidedTarget + 1000).toISOString(), price: 'bad' }
  ], oneSidedTarget, 10 * 60000) === null);

console.log('\n== intradaySignal: 2-of-2 momentum confluence off price-only ticks, deadband + day-extreme aware ==');
const mkTicks = (pricesAgoMin) => pricesAgoMin.map(([minAgo, price]) => ({ tick_at: new Date(T0 - minAgo * 60000).toISOString(), price }));
const upTrend = mkTicks([[65, 100], [60, 100], [16, 100], [15, 100], [1, 103]]); // +3% over both windows, clears the 0.3% crypto deadband, agrees in sign
const sigUp = mod.intradaySignal(upTrend, new Date(T0).toISOString(), 'crypto');
check('sustained up move over both windows: fires bullish', sigUp.dir === 1, JSON.stringify(sigUp));
const downTrend = mkTicks([[65, 100], [60, 100], [16, 100], [15, 100], [1, 97]]);
const sigDown = mod.intradaySignal(downTrend, new Date(T0).toISOString(), 'crypto');
check('sustained down move over both windows: fires bearish', sigDown.dir === -1, JSON.stringify(sigDown));
const disagreeing = mkTicks([[65, 100], [60, 100], [16, 100], [15, 97], [1, 100]]); // down over 15min, flat over 60min: windows disagree
const sigDisagree = mod.intradaySignal(disagreeing, new Date(T0).toISOString(), 'crypto');
check('windows disagree in sign: neutral (0), not a fabricated direction', sigDisagree.dir === 0, JSON.stringify(sigDisagree));
const tinyMove = mkTicks([[65, 100], [60, 100], [16, 100], [15, 100.1], [1, 100.15]]); // real but under the crypto deadband
const sigTiny = mod.intradaySignal(tinyMove, new Date(T0).toISOString(), 'crypto');
check('move too small to clear the deadband: neutral (0), not noise treated as signal', sigTiny.dir === 0, JSON.stringify(sigTiny));
const missingWindow = mkTicks([[16, 100], [1, 103]]); // no tick near -60min at all
const sigMissing = mod.intradaySignal(missingWindow, new Date(T0).toISOString(), 'crypto');
check('missing a momentum window entirely: abstains (null), not a guess off partial data', sigMissing.dir === null && sigMissing.peaked === null && sigMissing.bottomed === null, JSON.stringify(sigMissing));
check('empty ticks array: abstains, not a crash', mod.intradaySignal([], new Date(T0).toISOString(), 'crypto').dir === null);
const sigEquityTiny = mod.intradaySignal(mkTicks([[65, 100], [60, 100], [16, 100], [15, 100.05], [1, 100.08]]), new Date(T0).toISOString(), 'stock');
check('equities use a tighter deadband than crypto (same-sized move that would fire for crypto does not for a stock)', sigEquityTiny.dir === 0, JSON.stringify(sigEquityTiny));

// Peaked/bottomed: current price sits within INTRADAY_EXTREME_PROXIMITY_PCT
// of the rolling day high/low AND the directional call agrees (bearish
// near the high = peaked, bullish near the low = bottomed). Each case
// includes a far-outside-the-momentum-windows anchor tick that sets the
// OPPOSITE day extreme unambiguously, so the proximity check can't pass
// by degenerate accident (e.g. the current tick happening to also be the
// dataset's min/max just because the array is short).
const peakedCase = [
  { tick_at: new Date(T0 - 300 * 60000).toISOString(), price: 85 }, // unambiguous day low, far outside both momentum windows
  ...mkTicks([[65, 100.5], [60, 100.5], [16, 100.3], [15, 100.2], [1, 99.8]]) // downtrend ending near the day high (100.5)
];
const sigPeaked = mod.intradaySignal(peakedCase, new Date(T0).toISOString(), 'crypto');
check('bearish call landing within the day-high proximity band: flags peaked', sigPeaked.dir === -1 && sigPeaked.peaked === true, JSON.stringify(sigPeaked));
check('a peaked call does not also claim bottomed', sigPeaked.bottomed === false, JSON.stringify(sigPeaked));
const bottomedCase = [
  { tick_at: new Date(T0 - 300 * 60000).toISOString(), price: 115 }, // unambiguous day high, far outside both momentum windows
  ...mkTicks([[65, 89.5], [60, 89.5], [16, 89.8], [15, 89.9], [1, 90.2]]) // uptrend ending near the day low (89.5)
];
const sigBottomed = mod.intradaySignal(bottomedCase, new Date(T0).toISOString(), 'crypto');
check('bullish call landing within the day-low proximity band: flags bottomed', sigBottomed.dir === 1 && sigBottomed.bottomed === true, JSON.stringify(sigBottomed));
check('a bottomed call does not also claim peaked', sigBottomed.peaked === false, JSON.stringify(sigBottomed));
check('a directional call far from either day extreme flags neither', sigUp.peaked === false && sigUp.bottomed === false, JSON.stringify(sigUp));

console.log('\n== replayIntradaySignal: backtests intradaySignal against history, bounded windows, no live pipeline changes ==');
const mkReplayTicks = (startIso, prices) => {
  const startMs = new Date(startIso).getTime();
  return prices.map((price, i) => ({ tick_at: new Date(startMs + i * 15 * 60000).toISOString(), price }));
};

const risingPrices = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(1.005, i)); // +0.5%/15min tick, well clear of the 0.3% crypto deadband even one tick at a time
const risingTicks = mkReplayTicks('2026-01-01T00:00:00.000Z', risingPrices);
const risingResults = mod.replayIntradaySignal(risingTicks, 'crypto', [15, 30, 60]);
check('steadily rising series: fires plenty of scoreable bullish calls', risingResults[15].total > 50, JSON.stringify(risingResults[15]));
check('steadily rising series: high accuracy at 15min (correctly predicts continuation)', (risingResults[15].correct / risingResults[15].total) > 0.9, JSON.stringify(risingResults[15]));
check('steadily rising series: high accuracy at 60min too', (risingResults[60].correct / risingResults[60].total) > 0.9, JSON.stringify(risingResults[60]));

const flatPrices = Array.from({ length: 200 }, (_, i) => 100 + 0.05 * Math.sin(i)); // deterministic, tiny oscillation well under the 0.3% deadband
const flatTicks = mkReplayTicks('2026-01-01T00:00:00.000Z', flatPrices);
const flatResults = mod.replayIntradaySignal(flatTicks, 'crypto', [15, 30, 60]);
check('flat/noisy series under the deadband: mostly abstains, very few scoreable calls', flatResults[15].total < 10, JSON.stringify(flatResults[15]));

// Oscillating (period 6: 3 ticks up +0.6%, 3 ticks down -0.6%, repeating):
// the 60-min horizon (4 ticks ahead) is longer than half the cycle, so a
// call fired mid-trend is almost always scored against the OPPOSITE
// phase — a genuine, reliably-reproducible reversal-right-after-signal
// scenario (a single one-off reversal in an otherwise long trending
// series gets diluted by all the correctly-scored calls either side of
// it; a short, repeating cycle doesn't have that escape hatch). Proves
// the scoring genuinely penalizes a call that turned out wrong, not just
// counts how many calls fired.
const oscPrices = [100];
for (let cycle = 0; cycle < 40; cycle++) {
  for (let i = 0; i < 3; i++) oscPrices.push(oscPrices[oscPrices.length - 1] * 1.006);
  for (let i = 0; i < 3; i++) oscPrices.push(oscPrices[oscPrices.length - 1] * 0.994);
}
const oscTicks = mkReplayTicks('2026-01-01T00:00:00.000Z', oscPrices);
const oscResults = mod.replayIntradaySignal(oscTicks, 'crypto', [60]);
check('an oscillation shorter than the scoring horizon: fires plenty of scoreable calls', oscResults[60].total > 20, JSON.stringify(oscResults[60]));
check('a genuine reversal right after signal produces sharply worse accuracy than clean continuation (proves wrong calls are penalized, not just counted)', (oscResults[60].correct / oscResults[60].total) < 0.15, JSON.stringify(oscResults[60]));
check('a genuine reversal is bucketed as wrongOpposite, not wrongFlat — the whole point of the 3-way split (the market DID move, just not the way the signal called)', oscResults[60].wrongOpposite / oscResults[60].total > 0.8, JSON.stringify(oscResults[60]));
check('correct + wrongOpposite + wrongFlat always sums to total', oscResults[60].correct + oscResults[60].wrongOpposite + oscResults[60].wrongFlat === oscResults[60].total);
check('every scored call is recorded as an {date, outcome} observation for later pooling/half-split', oscResults[60].observations.length === oscResults[60].total && oscResults[60].observations.every(o => /^\d{4}-\d{2}-\d{2}$/.test(o.date) && ['correct', 'wrongOpposite', 'wrongFlat'].includes(o.outcome)), JSON.stringify(oscResults[60].observations.slice(0, 3)));

// A single sharp jump (well clear of both momentum windows, so a call
// genuinely fires) followed by a long flat plateau: the call is real, but
// the market never moves again — must land in wrongFlat, not wrongOpposite.
const stepPrices = [...Array(60).fill(100), 102, ...Array(60).fill(102)];
const stepTicks = mkReplayTicks('2026-01-01T00:00:00.000Z', stepPrices);
const stepResults = mod.replayIntradaySignal(stepTicks, 'crypto', [60]);
check('a genuine call scored against a subsequently flat market lands in wrongFlat, not wrongOpposite or correct', stepResults[60].total > 0 && stepResults[60].wrongFlat === stepResults[60].total, JSON.stringify(stepResults[60]));

check('steadily rising series: correct calls dominate wrongOpposite (continuation genuinely wins here)', risingResults[15].correct > risingResults[15].wrongOpposite, JSON.stringify(risingResults[15]));

check('empty ticks: every horizon returns {correct:0, total:0}, not a crash', Object.values(mod.replayIntradaySignal([], 'crypto', [15, 30, 60])).every(r => r.correct === 0 && r.total === 0));
check('a single tick: nothing to score', Object.values(mod.replayIntradaySignal([{ tick_at: '2026-01-01T00:00:00.000Z', price: 100 }], 'crypto', [15])).every(r => r.total === 0));

console.log('\n== twoSampleZTest: two-sample mean comparison, same normal-approximation philosophy as isReliabilitySignificant ==');
check('too few samples: z is null, not a fabricated number', mod.twoSampleZTest([1], [1, 2, 3]).z === null);
check('empty samples: z is null, not a crash', mod.twoSampleZTest([], []).z === null);
const identicalA = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const identicalB = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
check('identical distributions: z is essentially 0 (no real difference)', Math.abs(mod.twoSampleZTest(identicalA, identicalB).z) < 0.01, mod.twoSampleZTest(identicalA, identicalB).z);
const shiftedA = identicalA.map(v => v + 100); // huge, unambiguous mean shift, same variance
const zResult = mod.twoSampleZTest(shiftedA, identicalB);
check('a clear, large mean shift: z clears the significance bar', Math.abs(zResult.z) >= mod.RELIABILITY_SIGNIFICANCE_Z, zResult.z);
check('effectSize reflects the real mean difference (100)', Math.abs(zResult.effectSize - 100) < 0.01);

console.log('\n== volumeSurgeSeries: trailing baseline, never looks ahead ==');
const volBars = Array.from({ length: 30 }, (_, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, volume: 1000 }));
volBars[25].volume = 3000; // a real surge on day 26
const surges = mod.volumeSurgeSeries(volBars, 20);
check('too little trailing history: the first `lookbackDays` entries are skipped', !surges.find(s => s.date === '2026-01-05'));
const surgeDay = surges.find(s => s.date === volBars[25].date);
check('a real volume surge computes the correct ratio vs the trailing baseline', surgeDay && Math.abs(surgeDay.surgeRatio - 3) < 0.01, JSON.stringify(surgeDay));
const normalDay = surges.find(s => s.date === volBars[21].date);
check('a normal day (no surge) has a ratio near 1', normalDay && Math.abs(normalDay.surgeRatio - 1) < 0.01, JSON.stringify(normalDay));

console.log('\n== forwardReturns: bar-index-based forward % return, multiple horizons ==');
const retBars = [
  { date: '2026-01-01', close: 100 },
  { date: '2026-01-02', close: 102 },
  { date: '2026-01-03', close: 105 },
  { date: '2026-01-04', close: 99 }
];
const fwd = mod.forwardReturns(retBars, [1, 3]);
check('1-day forward return computed correctly', Math.abs(fwd['2026-01-01'][1] - 2) < 0.01, JSON.stringify(fwd['2026-01-01']));
check('3-day forward return computed correctly', Math.abs(fwd['2026-01-01'][3] - (-1)) < 0.01, JSON.stringify(fwd['2026-01-01']));
check('a horizon with no future bar available is simply omitted, not fabricated', fwd['2026-01-03'] && fwd['2026-01-03'][3] === undefined, JSON.stringify(fwd['2026-01-03']));
check('a date with no horizon reachable at all is omitted from the output entirely', fwd['2026-01-04'] === undefined);

console.log('\n== chronologicalHalfSplit: even split at the midpoint, deduped ==');
const splitResult = mod.chronologicalHalfSplit(['2026-01-03', '2026-01-01', '2026-01-01', '2026-01-02', '2026-01-04']);
check('deduplicates repeated dates before splitting', splitResult.firstHalf.size + splitResult.secondHalf.size === 4, JSON.stringify([...splitResult.firstHalf, ...splitResult.secondHalf]));
check('splits chronologically, not by input order', splitResult.firstHalf.has('2026-01-01') && splitResult.secondHalf.has('2026-01-04'));

console.log('\n== correlation-research guardrail: the actual point of this phase — noise must not look significant, a real injected relationship must ==');
const addDays = (startIso, n) => new Date(new Date(startIso).getTime() + n * 86400000).toISOString().slice(0, 10);

// Noise: volume follows one deterministic pattern, forward returns follow
// a completely unrelated deterministic pattern — no real relationship.
const noiseDates = Array.from({ length: 300 }, (_, i) => addDays('2026-01-01', i));
const noiseBars = noiseDates.map((date, i) => ({ date, close: 100 + Math.sin(i / 3) * 2, volume: 1000 + (i % 7) * 200 }));
const noiseSurges = mod.volumeSurgeSeries(noiseBars, 20);
const noiseFwd = mod.forwardReturns(noiseBars, [1]);
const noiseSurgeSample = noiseSurges.filter(s => s.surgeRatio >= 2).map(s => noiseFwd[s.date]?.[1]).filter(v => v != null);
const noiseNormalSample = noiseSurges.filter(s => s.surgeRatio < 2).map(s => noiseFwd[s.date]?.[1]).filter(v => v != null);
const noiseTest = mod.twoSampleZTest(noiseSurgeSample, noiseNormalSample);
check('pure noise: does NOT trigger a significant result (the actual guardrail this phase exists to prove)', noiseTest.z === null || Math.abs(noiseTest.z) < mod.RELIABILITY_SIGNIFICANCE_Z, JSON.stringify(noiseTest));

// Signal: a real volume surge every 15 days, deliberately followed by a
// real +5% next-day return; tiny deterministic noise (+-0.1%) otherwise.
const signalDates = Array.from({ length: 300 }, (_, i) => addDays('2026-01-01', i));
const signalVolumes = signalDates.map((_, i) => (i % 15 === 0 && i >= 20) ? 3000 : 1000);
const signalCloses = [100];
for (let i = 1; i < 300; i++) {
  const wasSurgeYesterday = signalVolumes[i - 1] === 3000;
  const move = wasSurgeYesterday ? 1.05 : (1 + (i % 3 === 0 ? 0.001 : -0.001));
  signalCloses.push(signalCloses[i - 1] * move);
}
const signalBars = signalDates.map((date, i) => ({ date, close: signalCloses[i], volume: signalVolumes[i] }));
const signalSurges = mod.volumeSurgeSeries(signalBars, 20);
const signalFwd = mod.forwardReturns(signalBars, [1]);
const signalSurgeSample = signalSurges.filter(s => s.surgeRatio >= 2).map(s => signalFwd[s.date]?.[1]).filter(v => v != null);
const signalNormalSample = signalSurges.filter(s => s.surgeRatio < 2).map(s => signalFwd[s.date]?.[1]).filter(v => v != null);
const signalTest = mod.twoSampleZTest(signalSurgeSample, signalNormalSample);
check('a real, deliberately injected relationship DOES trigger significance', signalTest.z !== null && Math.abs(signalTest.z) >= mod.RELIABILITY_SIGNIFICANCE_Z, JSON.stringify(signalTest));

console.log('\n== sentimentExtremeForwardReturns: buckets forward returns by that day\'s Fear & Greed reading ==');
const sefrBars = [
  { date: '2026-01-01', close: 100 },
  { date: '2026-01-02', close: 110 }, // +10% from day1 (extreme-low sentiment day)
  { date: '2026-01-03', close: 99 },  // -10% from day2 (extreme-high sentiment day)
  { date: '2026-01-04', close: 103 }  // from day3 (normal sentiment day)
];
const sefrSentiment = { '2026-01-01': 15, '2026-01-02': 90, '2026-01-03': 50 };
const sefrResult = mod.sentimentExtremeForwardReturns(sefrBars, sefrSentiment, [1]);
check('extreme-low day (fg=15) bucketed with the correct forward return', sefrResult[1].low.length === 1 && Math.abs(sefrResult[1].low[0].value - 10) < 1e-9, JSON.stringify(sefrResult[1].low));
check('extreme-high day (fg=90) bucketed with the correct forward return', sefrResult[1].high.length === 1 && Math.abs(sefrResult[1].high[0].value - (-10)) < 1e-9, JSON.stringify(sefrResult[1].high));
check('normal-range day (fg=50) bucketed separately from the extremes', sefrResult[1].normal.length === 1 && sefrResult[1].normal[0].date === '2026-01-03', JSON.stringify(sefrResult[1].normal));
check('a date missing from sentimentByDate is skipped entirely, not fabricated into a bucket', sefrResult[1].low.length + sefrResult[1].high.length + sefrResult[1].normal.length === 3);

console.log('\n== timeOfDaySentimentSplit: the compound "00:00 EST"-style question — same clock slot, split by that day\'s sentiment ==');
const todsBars = [];
const todsSentiment = {};
for (let d = 0; d < 10; d++) {
  const date = addDays('2026-02-01', d);
  const fg = d % 2 === 0 ? 10 : 50; // alternating extreme-low / normal sentiment days
  todsSentiment[date] = fg;
  const base = 100 + d;
  const moveFactor = fg === 10 ? 1.02 + (d % 3) * 0.001 : 1.001 + (d % 3) * 0.0003; // deliberately bigger move on extreme days, tiny jitter so variance isn't exactly zero
  todsBars.push({ ts: `${date}T00:00:00.000Z`, close: base });
  todsBars.push({ ts: `${date}T01:00:00.000Z`, close: base * moveFactor });
  todsBars.push({ ts: `${date}T12:00:00.000Z`, close: base }); // off-slot bar — must be ignored entirely
}
const todsResult = mod.timeOfDaySentimentSplit(todsBars, todsSentiment, 'hour_utc_00', 1);
check('only bars in the target slot are scored, split 5 extreme / 5 normal', todsResult.extreme.length === 5 && todsResult.normal.length === 5, JSON.stringify(todsResult));
check('extreme-sentiment days show the larger injected move (~2%)', todsResult.extreme.every(p => p.value > 1.5), JSON.stringify(todsResult.extreme));
check('normal-sentiment days show the smaller injected move (~0.1%)', todsResult.normal.every(p => p.value < 0.5), JSON.stringify(todsResult.normal));
const todsSignalTest = mod.twoSampleZTest(todsResult.extreme.map(p => p.value), todsResult.normal.map(p => p.value));
check('a real injected sentiment-conditional time-of-day difference DOES trigger significance', todsSignalTest.z !== null && Math.abs(todsSignalTest.z) >= mod.RELIABILITY_SIGNIFICANCE_Z, JSON.stringify(todsSignalTest));

// Noise: same slot, but the move is an unrelated deterministic wiggle with
// no real connection to that day's sentiment bucket.
const todsNoiseBars = [];
const todsNoiseSentiment = {};
for (let d = 0; d < 60; d++) {
  const date = addDays('2026-03-01', d);
  const fg = d % 2 === 0 ? 10 : 50;
  todsNoiseSentiment[date] = fg;
  const move = 1 + Math.sin(d) * 0.005;
  todsNoiseBars.push({ ts: `${date}T00:00:00.000Z`, close: 100 });
  todsNoiseBars.push({ ts: `${date}T01:00:00.000Z`, close: 100 * move });
}
const todsNoiseResult = mod.timeOfDaySentimentSplit(todsNoiseBars, todsNoiseSentiment, 'hour_utc_00', 1);
const todsNoiseTest = mod.twoSampleZTest(todsNoiseResult.extreme.map(p => p.value), todsNoiseResult.normal.map(p => p.value));
check('no real sentiment-conditional difference: does NOT trigger a significant result', todsNoiseTest.z === null || Math.abs(todsNoiseTest.z) < mod.RELIABILITY_SIGNIFICANCE_Z, JSON.stringify(todsNoiseTest));

// ---- peg detection (2026-08-31) --------------------------------------------
// The bug this replaces: USDG, a $1 stablecoin, was ranked #3 on the
// breakdown board carrying a "⏳ Consolidating ↓" badge — a peg cannot
// consolidate, and the T27 accum technique fires on it unconditionally
// because a peg ALWAYS has squeezed bands and |chg7d| < 5%.
console.log('\n== peg detection: behaviour beats the ticker list ==');
const flatSeries = Array.from({ length: 168 }, (_, i) => 1 + Math.sin(i) * 0.00008);
const goldSeries = Array.from({ length: 168 }, (_, i) => 4500 * (1 + Math.sin(i / 9) * 0.02));
const movingSeries = Array.from({ length: 168 }, (_, i) => 0.09 * (1 + Math.sin(i / 5) * 0.09));
check('a flat $1 series is detected as a peg', mod.pegBehaviour(flatSeries).pegged);
check('gold-like low-vol but real movement is NOT a peg', !mod.pegBehaviour(goldSeries).pegged, JSON.stringify(mod.pegBehaviour(goldSeries)));
check('an ordinary volatile alt is NOT a peg', !mod.pegBehaviour(movingSeries).pegged);
check('too few points abstains rather than guessing', mod.pegBehaviour(flatSeries.slice(0, 10)).pegged === false && mod.pegBehaviour(flatSeries.slice(0, 10)).medianPct === null);

// USDG's actual identity: nothing about the strings "USDG" or "Global
// Dollar" says "peg", which is exactly why a ticker list alone let it
// through for months.
const usdg = { symbol: 'USDG', id: 'global-dollar', name: 'Global Dollar' };
check('USDG is caught (it is now on the known list)', mod.isStableValueAsset(usdg));
check('a yen stablecoin is a stable-value asset, not a crypto low (JPYC ranked 4th on 2026-09-23)', mod.isStableValueAsset({ symbol: 'JPYC', id: 'jpyc', name: 'JPYC' }) && mod.isStableValueAsset({ symbol: 'EURCV', id: 'societe-generale-forge-eurcv', name: 'EUR CoinVertible' }));
check('the fiat list matches whole symbols only: JUP, EURO-named tokens and BRETT are untouched', !mod.isStableValueAsset({ symbol: 'JUP', name: 'Jupiter' }) && !mod.isStableValueAsset({ symbol: 'BRETT', name: 'Brett' }) && !mod.isStableValueAsset({ symbol: 'EUROC2', name: 'Euro Coin 2' }));
check('an UNKNOWN peg is still caught, by behaviour alone', mod.isNonDirectionalAsset({ symbol: 'NEWPEG', id: 'newpeg', name: 'Frontier Reserve Unit' }, flatSeries));
check('an unknown peg with no history is NOT guessed at', !mod.isNonDirectionalAsset({ symbol: 'NEWPEG', id: 'newpeg', name: 'Frontier Reserve Unit' }, []));

// The false positive found while calibrating: the token literally named
// "Stable" (id stable-2) is an ordinary directional asset, and a naive
// name ban would have silently deleted it from the boards.
check('a MOVING asset named "Stable" survives the name heuristic', !mod.isNonDirectionalAsset({ symbol: 'STABLE', id: 'stable-2', name: 'Stable' }, movingSeries));
check('a FLAT asset named "…Dollar" is excluded', mod.isNonDirectionalAsset({ symbol: 'ZZD', id: 'zz-dollar', name: 'Zephyr Dollar' }, flatSeries));
check('PAX Gold is not treated as a peg by name', !mod.looksLikePegByName({ symbol: 'PAXG', name: 'PAX Gold' }));

// pegAnchorDeviationPct must work off the asset's OWN anchor, not an
// assumed $1 — the excluded set includes tokenized T-bill funds trading
// near $11 and $106, which a hardcoded dollar would score as thousands of
// percent depegged.
const highAnchor = Array.from({ length: 168 }, () => 106.25);
check('a healthy peg reads ~0% deviation at a $1 anchor', mod.pegAnchorDeviationPct(Array.from({ length: 168 }, () => 1), 0.9998) < 0.05);
check('a healthy peg reads ~0% deviation at a $106 anchor too', mod.pegAnchorDeviationPct(highAnchor, 106.22) < 0.05, String(mod.pegAnchorDeviationPct(highAnchor, 106.22)));
check('a real depeg is reported at its true size', Math.abs(mod.pegAnchorDeviationPct(Array.from({ length: 168 }, () => 1), 0.94) - 6) < 0.2);
check('no series means no deviation claim', mod.pegAnchorDeviationPct([], 1) === null);

// The archive's long-term-bottom scan feeds DAILY closes into the same
// threshold the hourly sparkline uses. Verified against real 365-day
// history rather than assumed: pegs stay pinned as the bar length grows
// while real assets scale up, so the two populations separate further,
// not closer (see pegBehaviour's docs for the measured figures).
const dailyPeg = Array.from({ length: 365 }, (_, i) => 1 + Math.sin(i * 1.7) * 0.00012);
const dailyReal = Array.from({ length: 365 }, (_, i) => 100 * Math.exp(Math.sin(i * 0.7) * 0.06 + i * 0.001));
check('a peg is still detected on DAILY bars', mod.pegBehaviour(dailyPeg).pegged, JSON.stringify(mod.pegBehaviour(dailyPeg)));
check('a real asset on DAILY bars is not swept up', !mod.pegBehaviour(dailyReal).pegged, JSON.stringify(mod.pegBehaviour(dailyReal)));

// Regression for the bug widening the blocklist introduced in
// correlation-research.mjs: its depeg deviation assumed a $1 anchor,
// which was fine while the list held only dollar stablecoins but not once
// it also held T-bill funds trading near $11 and $106. Those would have
// read ~1019% and ~10522% depegged on every bar, dominating the daily
// maximum, pushing every date past the 0.25% stress threshold and
// emptying the normal-day bucket — killing the test silently rather than
// answering it wrongly.
console.log('\n== depeg deviation is anchor-relative, not dollar-relative ==');
const dollarPeg = Array.from({ length: 400 }, () => 1.0);
const tbillFund = Array.from({ length: 400 }, () => 106.25);
check('a healthy $1 peg still reads a tiny deviation', mod.pegAnchorDeviationPct(dollarPeg, 0.9994) < 0.25);
check('a real $1 depeg still reads its true size', Math.abs(mod.pegAnchorDeviationPct(dollarPeg, 0.94) - 6) < 0.01);
check('a $106 fund reads ~0%, not ~10522%', mod.pegAnchorDeviationPct(tbillFund, 106.22) < 0.25, String(mod.pegAnchorDeviationPct(tbillFund, 106.22)));

// ---- CoinGecko 429 retry (2026-09-01) -------------------------------------
// A single un-retried 429 took the Signals Daily job down on both
// 2026-08-31 and 2026-09-01: daily-refresh calls getCryptoMarkets first,
// so one rate-limited response aborted the run before any of the work
// behind it could start.
console.log('\n== getCryptoMarkets 429 retry ==');
{
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; return calls <= 2
    ? { ok: false, status: 429, json: async () => ({}) }
    : { ok: true, status: 200, json: async () => ({ recovered: true }) }; };
  const recovered = await mod.fetchJsonRetryingTransient('https://example.test/a', [5, 5, 5]);
  check('a transient 429 is retried and recovers', recovered && recovered.recovered === true && calls === 3, `calls=${calls}`);

  calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 404, json: async () => ({}) }; };
  let threw = false;
  try { await mod.fetchJsonRetryingTransient('https://example.test/b', [5, 5, 5]); } catch { threw = true; }
  check('a 404 is NOT retried — it will not fix itself', threw && calls === 1, `calls=${calls}`);

  calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 429, json: async () => ({}) }; };
  threw = false;
  try { await mod.fetchJsonRetryingTransient('https://example.test/c', [5, 5]); } catch { threw = true; }
  check('a persistent 429 gives up rather than looping forever', threw && calls === 3, `calls=${calls}`);

  // ---- widened 2026-09-20 -------------------------------------------------
  // "Not 429" was being treated as "the server answered and meant it", so a
  // 502 from CoinGecko's edge or a dropped connection aborted the whole daily
  // job on its very first call, with no retry at all.
  calls = 0;
  global.fetch = async () => { calls++; return calls <= 2
    ? { ok: false, status: 503, json: async () => ({}) }
    : { ok: true, status: 200, json: async () => ({ recovered: true }) }; };
  const after5xx = await mod.fetchJsonRetryingTransient('https://example.test/d', [5, 5, 5]);
  check('a transient 5xx is retried and recovers', after5xx && after5xx.recovered === true && calls === 3, `calls=${calls}`);

  calls = 0;
  global.fetch = async () => { calls++; if (calls <= 2) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ recovered: true }) }; };
  const afterReset = await mod.fetchJsonRetryingTransient('https://example.test/e', [5, 5, 5]);
  check('a dropped connection is retried and recovers', afterReset && afterReset.recovered === true && calls === 3, `calls=${calls}`);

  calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 401, json: async () => ({}) }; };
  threw = false;
  try { await mod.fetchJsonRetryingTransient('https://example.test/f', [5, 5, 5]); } catch { threw = true; }
  check('a 401 is NOT retried — a bad credential is not transient', threw && calls === 1, `calls=${calls}`);

  check('the retry predicate classifies by status class, not by exact code',
    mod.isRetryableFetchError(new Error('HTTP 502 x')) === true
    && mod.isRetryableFetchError(new Error('HTTP 429 x')) === true
    && mod.isRetryableFetchError(new TypeError('fetch failed')) === true
    && mod.isRetryableFetchError(new Error('HTTP 404 x')) === false
    && mod.isRetryableFetchError(new Error('HTTP 400 x')) === false);
  global.fetch = realFetch;
}

// ---- retrospective (2026-08-31) --------------------------------------------
console.log('\n== retrospective: episode anchoring and miss classification ==');
// A retroQuiet run-in, then a volume retroSurge into a rising bar, then the move.
// The unanchored version of this search picked the FIRST 3x hour anywhere
// in the series, which fired on BTC and ETH just as readily as on ARB —
// hence findMoveEpisode running first.
const retroQuiet = Array.from({ length: 60 }, (_, i) => ({
  openTime: new Date(Date.UTC(2026, 7, 20, i)).toISOString(),
  open: 100, high: 100.4, low: 99.6, close: 100 + (i % 3) * 0.05, volume: 1000, quoteVolume: 100000, trades: 500
}));
const retroSurge = [];
for (let i = 0; i < 14; i++) {
  const base = 100 + i * 2.2;
  retroSurge.push({
    openTime: new Date(Date.UTC(2026, 7, 22, 12 + i)).toISOString(),
    open: base, high: base + 2.4, low: base - 0.4, close: base + 2.0,
    volume: 9000, quoteVolume: 900000, trades: 4200
  });
}
const retroBars = [...retroQuiet, ...retroSurge];
const retroEp = mod.findMoveEpisode(retroBars);
check('findMoveEpisode locates the real run', retroEp && retroEp.gainPct > 15, JSON.stringify(retroEp));
const retroDescribed = mod.describeMissedMove(retroBars);
check('the move is reported as detectable in advance', retroDescribed && retroDescribed.detected === true);
check('the tell lands at or before the peak', retroDescribed && new Date(retroDescribed.detectableAt) <= new Date(retroDescribed.peakAt));
check('a meaningful gain was still available from the tell', retroDescribed && retroDescribed.gainToPeakPct > 5, JSON.stringify(retroDescribed && retroDescribed.gainToPeakPct));
check('a flat, uneventful series produces no episode at all', mod.describeMissedMove(retroQuiet) === null);
check('retrospective episode search is bounded to the exact outcome window',
  mod.describeMissedMove(retroBars, {
    windowStartAt: '2026-08-21T00:00:00.000Z',
    windowEndAt: '2026-08-21T23:00:00.000Z'
  }) === null);

// The PROM case: a -16% day whose bull trap the upside-only search would
// otherwise have reported as a confident long entry.
const retroDownside = mod.describeMissedMove(retroBars, { moveDir: -1 });
check('a downside move is NOT reported as a detectable long', retroDownside && retroDownside.detected === false && retroDownside.reason === 'downside-analysis-not-implemented');

check('out-of-universe is classified', mod.classifyMiss({ inUniverse: false, passedFloors: true, onBoard: false, moveDir: 1 }) === 'out-of-universe');
check('filtered-out is distinguished from never-fetched', mod.classifyMiss({ inUniverse: false, passedFloors: false, onBoard: false, moveDir: 1 }) === 'filtered-out');
check('scored-but-unranked is classified', mod.classifyMiss({ inUniverse: true, passedFloors: true, onBoard: false, moveDir: 1 }) === 'unranked');
check('an evidence-gated surfaced row is classified withheld', mod.classifyMiss({ inUniverse: true, withheld: true, onBoard: false, moveDir: 1 }) === 'withheld');
check('simultaneous opposite publications are classified conflicted', mod.classifyMiss({ inUniverse: true, boardDirections: [-1, 1], onBoard: true, moveDir: 1 }) === 'conflicted');
check('a backwards call is classified wrong-side', mod.classifyMiss({ inUniverse: true, passedFloors: true, onBoard: true, boardSide: -1, moveDir: 1 }) === 'wrong-side');
check('a correct, timely call is classified caught', mod.classifyMiss({ inUniverse: true, passedFloors: true, onBoard: true, boardSide: 1, moveDir: 1, scoredAt: '2026-08-30T10:00:00Z', detectableAt: '2026-08-30T14:00:00Z' }) === 'caught');
check('a call made only after the tell is classified late', mod.classifyMiss({ inUniverse: true, passedFloors: true, onBoard: true, boardSide: 1, moveDir: 1, scoredAt: '2026-08-31T20:00:00Z', detectableAt: '2026-08-30T14:00:00Z' }) === 'late');
check('every cause emitted is in the declared vocabulary', mod.MISS_CAUSES.includes(mod.classifyMiss({ inUniverse: true, passedFloors: true, onBoard: false, moveDir: 1 })));

const publicationSnapshots = buildPublicationSnapshots({
  generated_at: '2026-09-08T11:00:00.000Z',
  crypto: {
    breakout: [{ symbol: 'BTC', dir: 1, score: 91 }],
    breakdown: [],
    favorites: [{ symbol: 'PEPE', dir: 0, score: 82, abstained: { reason: 'unproven-current-setup' } }],
    longTermPotential: []
  },
  stocks: { breakout: [], breakdown: [], favorites: [], longTermPotential: [] }
}, [
  { asset_class: 'crypto', symbol: 'PEPE', price: 1 },
  { asset_class: 'crypto', symbol: 'BTC', price: 2 },
  { asset_class: 'stock', symbol: 'NVDA', price: 3 }
], '2026-09-08T11:00:00.000Z');
check('publication snapshots freeze the complete scored universe',
  JSON.stringify(publicationSnapshots[0].universe) === JSON.stringify(['BTC', 'PEPE']));
check('publication snapshots preserve post-gate abstention exactly',
  publicationSnapshots[0].boards.some((row) => row.symbol === 'PEPE' && row.dir === 0 && row.abstainedReason === 'unproven-current-setup'));

// ---- forward surge scanning (2026-09-01) -----------------------------------
// The measured finding these encode: mean forward return falls
// MONOTONICALLY as a volume spike grows, so a big spike is an exhaustion
// marker and not an entry. Only the exhaustion configuration survived both
// the significance bar and the chronological-half split; the two
// long-side candidates failed the split and must stay silent until their
// own live record earns them in.
console.log('\n== forward surge scanning ==');
const mkSurgeBars = (n, { spikeAt = null, spikeMult = 30, spikeBarPct = 8 } = {}) =>
  Array.from({ length: n }, (_, i) => {
    const isSpike = spikeAt != null && i === spikeAt;
    const open = 100;
    return {
      openTime: new Date(Date.UTC(2026, 8, 1, i)).toISOString(),
      open, high: open * 1.02, low: open * 0.99,
      close: isSpike ? open * (1 + spikeBarPct / 100) : open * 1.001,
      volume: 1000, quoteVolume: isSpike ? 100000 * spikeMult : 100000,
      trades: isSpike ? 500 * 6 : 500
    };
  });

const exhaustionCfg = mod.SURGE_CONFIGS.find((c) => c.id === 'exhaustion20');
check('only the two exhaustion configurations are proven at discovery',
  mod.SURGE_CONFIGS.filter((c) => c.proven).map((c) => c.id).sort().join() === 'exhaustion20,exhaustion_calibrated');
check('every proven one predicts DOWN, not up — a warning, not an entry', mod.SURGE_CONFIGS.filter((c) => c.proven).every((c) => c.dir === -1));
check('the long-side candidates are explicitly unproven', mod.SURGE_CONFIGS.filter((c) => c.dir === 1).every((c) => !c.proven));

// Cast on the last CLOSED bar, never the forming one.
const spikeBars = mkSurgeBars(80, { spikeAt: 78 });
const hits = mod.scanSurgeConfigs(spikeBars);
check('a 30x spike on a +8% bar fires the exhaustion configuration', hits.some((h) => h.config.id === 'exhaustion20'), JSON.stringify(hits.map(h => h.config.id)));
check('the forming final bar is not scanned', mod.scanSurgeConfigs(mkSurgeBars(80, { spikeAt: 79 })).every((h) => h.config.id !== 'exhaustion20'));

// ---- per-coin calibrated exhaustion (2026-09-26) ---------------------------
// 800 hours of ordinary noise, a 24h run, then one hour that is extreme FOR THIS
// COIN: 10x its usual volume on a +3% bar against ~0.2% hourly moves.
{
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
  const mkCal = ({ n = 800, base = 100000, run = true, spike = true, slideFirst = false } = {}) => {
    const out = [];
    let px = 100;
    for (let i = 0; i < n; i++) {
      const open = px;
      let close = open * (1 + 0.004 * rnd());
      if (run && i >= n - 26 && i < n - 2) close = open * 1.005;          // the 24h run into the print
      if (slideFirst && i >= n - 26 && i < n - 2) close = open * 0.9988;  // a slide the spike only recovers
      let qv = base * (1 + 0.4 * rnd());
      if (spike && i === n - 2) { close = open * 1.03; qv = base * 10; }  // the print, last CLOSED bar
      out.push({ openTime: new Date(Date.UTC(2026, 7, 1, i)).toISOString(), open, high: Math.max(open, close) * 1.001,
        low: Math.min(open, close) * 0.999, close, volume: qv / close, quoteVolume: qv, trades: 500 });
      px = close;
    }
    return out;
  };
  const fired = (bars) => mod.scanSurgeConfigs(bars).map((h) => h.config.id);
  const thin = mkCal();
  const f2 = mod.surgeFeatures(thin, thin.length - 2);
  check('calibrated features are extreme for the print', f2.volZ > 10 && f2.barZ > 5 && f2.run24Z > 1.5 && f2.liquidity30d < 400000, JSON.stringify(f2));
  check('a smaller coin\'s climax fires the per-coin rule', fired(thin).includes('exhaustion_calibrated'), JSON.stringify(fired(thin)));
  check('the same shape on a deep book does not: majors showed no effect', !fired(mkCal({ base: 1e6 })).includes('exhaustion_calibrated'));
  // run24Z includes the print itself (as the research did), so "no run" means
  // a spike that only claws back a slide, leaving the day roughly flat.
  check('a volume spike that only recovers a slide is not exhaustion', !fired(mkCal({ run: false, slideFirst: true })).includes('exhaustion_calibrated'));
  check('an ordinary hour fires nothing', !fired(mkCal({ spike: false, run: false })).includes('exhaustion_calibrated'));
  const short = mkCal({ n: 300 });
  const fs = mod.surgeFeatures(short, short.length - 2);
  check('without 15 days of history the calibrated features abstain', fs && fs.volZ === null && fs.barZ === null && !fired(short).includes('exhaustion_calibrated'));
  check('the fixed 20x rule is unchanged by the new fields', mod.scanSurgeConfigs(mkSurgeBars(80, { spikeAt: 78 })).some((h) => h.config.id === 'exhaustion20'));
}

// A spike that has NOT yet run is not exhaustion — this is the filter that
// took alert volume from 20.6/day to 4.4/day and doubled the effect.
check('a 30x spike on a flat bar does NOT fire exhaustion', mod.scanSurgeConfigs(mkSurgeBars(80, { spikeAt: 78, spikeBarPct: 0.2 })).every((h) => h.config.id !== 'exhaustion20'));
check('an ordinary quiet series fires nothing', mod.scanSurgeConfigs(mkSurgeBars(80)).length === 0);

console.log('\n== surge alerts are judged against the same-window market, not a coin flip (2026-09-24) ==');
{
  const t0 = '2026-09-10T12:00:00.000Z';
  // 40 coins over one window: 30 rose ~5%, 10 fell ~2%.
  const closes = {}, now = {};
  for (let i = 0; i < 40; i++) { closes[`C${i}`] = new Map([[t0, 100]]); now[`C${i}`] = i < 30 ? 105 : 98; }
  const mw = mod.marketWindow(closes, t0, now, 1);
  check('the market window is the equal-weighted move of every coin with both prices', mw && Math.abs(mw.marketMovePct - (30 * 5 - 10 * 2) / 40) < 1e-9 && mw.n === 40);
  check('and the base rate is the share that went the called way beyond the deadband', Math.abs(mw.baseRate - 0.75) < 1e-9 && Math.abs(mod.marketWindow(closes, t0, now, -1).baseRate - 0.25) < 1e-9);
  check('too few coins, no baseline', mod.marketWindow({ A: new Map([[t0, 1]]) }, t0, { A: 2 }, 1) === null);

  // A rally: a long call that is "right" 75% of the time while the market rose
  // just as much must not graduate -- the September 2026 failure.
  const rally = [], exhaust = [];
  for (let d = 0; d < 20; d++) {
    const day = `2026-09-${String(d + 1).padStart(2, '0')}T10:00:00Z`;
    for (let k = 0; k < 3; k++) {
      const move = (k + d) % 4 === 0 ? -2 : 5;
      rally.push({ dir: 1, move_pct: move + ((d % 3) - 1) * 0.3, market_move_pct: 3.25, base_rate: 0.74, outcome: move > 0 ? 'correct' : 'wrong', cast_at: day });
      exhaust.push({ dir: -1, move_pct: -1 + ((k + d) % 3 - 1), market_move_pct: 3, base_rate: 0.3, outcome: 'correct', cast_at: day });
    }
  }
  const drift = mod.surgeExcessRecord(rally);
  const longCfg = { id: 'accum_quiet', dir: 1, proven: false };
  check('a long call that only matches a rising market has no excess', drift.days === 20 && drift.hitRate > 0.7 && Math.abs(drift.meanExcessPct) < 0.5, JSON.stringify(drift));
  check('and does not graduate, however high its raw hit rate', mod.surgeNotifyGate(longCfg, drift).allowed === false && /does not beat the market/.test(mod.surgeNotifyGate(longCfg, drift).why));
  const beats = mod.surgeExcessRecord(rally.map((r) => ({ ...r, move_pct: r.move_pct + 3 + (r.cast_at.charCodeAt(9) % 3) * 0.2 })));
  check('one that beats the same-window market in its direction does graduate', mod.surgeNotifyGate(longCfg, beats).allowed === true, JSON.stringify(beats));
  const exh = mod.surgeExcessRecord(exhaust);
  check('a weakness warning that falls while the market rises beats it', exh.meanExcessPct > 3 && mod.surgeNotifyGate(exhaustionCfg, exh).allowed === true);
  const turned = mod.surgeExcessRecord(exhaust.map((r) => ({ ...r, move_pct: 6 + (r.cast_at.charCodeAt(9) % 3) * 0.3 })));
  check('a proven configuration whose live record trails the market is demoted', mod.surgeNotifyGate(exhaustionCfg, turned).allowed === false && /demoted/.test(mod.surgeNotifyGate(exhaustionCfg, turned).why));
  check('casts on one day count as one observation, not many', mod.surgeExcessRecord(rally.slice(0, 3)).days === 1);
  check('too little data: unproven stays silent, proven keeps notifying',
    mod.surgeNotifyGate(longCfg, mod.surgeExcessRecord(rally.slice(0, 9))).allowed === false
    && mod.surgeNotifyGate(exhaustionCfg, mod.surgeExcessRecord(exhaust.slice(0, 9))).allowed === true);
  check('casts scored before the baseline existed are ignored, not counted as zero', mod.surgeExcessRecord([{ ...rally[0], market_move_pct: null }]).casts === 0);

  // 2026-10-01: one squeeze counts at most SURGE_EXCESS_CAP_PCT against a rule,
  // in either direction; the uncapped figure is still reported.
  const squeeze = mod.surgeExcessRecord([{ dir: -1, move_pct: 141, market_move_pct: 1, outcome: 'wrong', cast_at: '2026-09-26T22:00:00Z' }]);
  check('a +140% squeeze counts as -20% against an exhaustion warning, and the raw figure is kept',
    squeeze.meanExcessPct === -mod.SURGE_EXCESS_CAP_PCT && Math.abs(squeeze.rawMeanExcessPct + 140) < 1e-9, JSON.stringify(squeeze));
  const withSqueezes = mod.surgeExcessRecord([...exhaust.slice(0, 36),
    ...['2026-09-21', '2026-09-22', '2026-09-23'].map((d) => ({ dir: -1, move_pct: 140, market_move_pct: 1, outcome: 'wrong', cast_at: `${d}T10:00:00Z` }))]);
  check('three squeeze days do not wipe out twelve days of a working warning',
    withSqueezes.meanExcessPct > -2 && withSqueezes.rawMeanExcessPct < -5 && mod.surgeNotifyGate(exhaustionCfg, withSqueezes).allowed === true, JSON.stringify(withSqueezes));
  check('the gate note says each cast is capped', /each counted at most ±20%/.test(mod.surgeNotifyGate(exhaustionCfg, withSqueezes).why), mod.surgeNotifyGate(exhaustionCfg, withSqueezes).why);
}

console.log('\n== what each asset is used for (utility-tags.js, 2026-10-01) ==');
{
  const ids = (xs) => xs.map((t) => t.id).join(',');
  check('a coin is tagged by its CoinGecko id', ids(utilityTagsFor('BTC', 'bitcoin')) === 'money,payments,mining');
  check('Moonriver is tagged as having no current function', ids(utilityTagsFor('MOVR', 'moonriver')) === 'legacy'
    && /shut down/.test(utilityTagsFor('MOVR', 'moonriver')[0].title));
  check('a stock is tagged by ticker and has no CoinGecko id', ids(utilityTagsFor('NVDA')) === 'chips,ai' && utilityTagsFor('NVDA')[0].label === 'Chips');
  check('a coin never borrows a stock\'s tags through a shared ticker', utilityTagsFor('C', 'some-coin-called-c').length === 0 && utilityTagsFor('C').length > 0);
  check('an unknown asset gets no tags rather than a guess', utilityTagsFor('ZZZZ').length === 0 && utilityTagsFor('ZZZZ', 'zzzz').length === 0);
  check('every crypto tag has a label', Object.values(CRYPTO_UTILITY).every((ts) => ts.length && ts.every((t) => UTILITY_LABELS[t])));
  check('every stock tag has a label', Object.values(STOCK_UTILITY).every((ts) => ts.length && ts.every((t) => STOCK_LABELS[t])));
  check('every stock on the watchlist is tagged', mod.STOCK_WATCHLIST.every((s) => STOCK_UTILITY[s]), mod.STOCK_WATCHLIST.filter((s) => !STOCK_UTILITY[s]).join(','));
  check('no tag text carries an em dash', !JSON.stringify([UTILITY_LABELS, STOCK_LABELS]).includes('\u2014'));
}

console.log('\n== the per-coin exhaustion rule stays off large coins that trade thin on Binance (2026-10-01) ==');
{
  const cal = mod.SURGE_CONFIGS.find((c) => c.id === 'exhaustion_calibrated');
  const f = { ratio: 3, tradeRatio: 3, rising: true, barPct: 6, liquidity: 50_000, volZ: 4.5, barZ: 4, run24Z: 2, liquidity30d: 26_000 };
  check('a thin small coin still matches', mod.surgeConfigMatches(cal, { ...f, marketCap: 20e6 }) === true);
  check('a $1B coin with a thin Binance book does not (QNT, 2026-09-26)', mod.surgeConfigMatches(cal, { ...f, marketCap: 1e9 }) === false);
  check('an unknown market cap passes: outside the top 250 means small', mod.surgeConfigMatches(cal, { ...f, marketCap: null }) === true
    && mod.surgeConfigMatches(cal, f) === true);
  check('the 20x rule has no ceiling: large coins still get its caution', mod.SURGE_CONFIGS.find((c) => c.id === 'exhaustion20').maxMarketCap == null);
}

// Abstain rather than assume when the venue reports no trade counts.
const noTrades = mkSurgeBars(80, { spikeAt: 78 }).map((b) => ({ ...b, trades: null }));
check('a missing trade count abstains instead of passing the test', mod.scanSurgeConfigs(noTrades).every((h) => h.config.id !== 'exhaustion20'));

const f = mod.surgeFeatures(spikeBars, 78);
check('surgeFeatures reports the ratio against the trailing median', f && Math.abs(f.ratio - 30) < 0.01, JSON.stringify(f));
check('surgeFeatures reports liquidity as the median hourly quote volume', f && Math.abs(f.liquidity - 100000) < 1);

// Directional scoring: a -1 call is correct when price FALLS.
check('a down-call is correct when price falls', mod.scoreSurgeCast(-1, 100, 92).outcome === 'correct');
check('a down-call is wrong when price rises', mod.scoreSurgeCast(-1, 100, 108).outcome === 'wrong');
check('a flat market credits neither side', mod.scoreSurgeCast(-1, 100, 100.4).outcome === 'flat');
check('an up-call is correct when price rises', mod.scoreSurgeCast(1, 100, 108).outcome === 'correct');


console.log('\n== excursion evidence: side-aware entry/exit measurement ==');
// One long row: best price +6% at 6h of a 24h window, worst -2%, closed +1%.
const longExcursion = {
  asset_class: 'crypto', symbol: 'SOL', dir: 1, horizon_hours: 24, n: 40,
  sum_mfe: 6 * 40, sum_mae: -2 * 40, sum_minutes_to_peak: 360 * 40,
  sum_signed_return: 1 * 40, n_favorable_first: 10,
  n_wrong: 12, sum_wrong_mae: -3 * 12
};
const [longSummary] = summarizeExcursionEvidence([longExcursion]);
check('the best available price and its timing are reported as measured', longSummary
  && Math.abs(longSummary.mfePct - 6) < 1e-9 && Math.abs(longSummary.hoursToPeak - 6) < 1e-9, JSON.stringify(longSummary));
check('the peak is placed at its real share of the declared horizon', longSummary && Math.abs(longSummary.peakShare - 0.25) < 1e-9);
// The whole point: holding to maturity gave back 5 of the 6 points offered.
check('give-back is the best price minus what maturity actually returned', longSummary && Math.abs(longSummary.giveBackPct - 5) < 1e-9);
check('the worst excursion against the call is preserved with its sign', longSummary && Math.abs(longSummary.maePct + 2) < 1e-9);
check('wrong-call margin of error is conditioned on a qualified losing sample', longSummary
  && longSummary.wrongN === 12 && Math.abs(longSummary.wrongMaePct + 3) < 1e-9,
  JSON.stringify(longSummary));
check('thin wrong-call subsets are withheld rather than presented as reliable',
  summarizeExcursionEvidence([{ ...longExcursion, n_wrong: 9, sum_wrong_mae: -45 }])[0].wrongMaePct === null);
check('adverse-first is the complement of favorable-first', longSummary && Math.abs(longSummary.adverseFirstRate - 0.75) < 1e-9);
check('the adverse-first rate carries a conservative lower bound below it', longSummary
  && longSummary.adverseFirstLower > 0 && longSummary.adverseFirstLower < longSummary.adverseFirstRate,
  JSON.stringify(longSummary && longSummary.adverseFirstLower));

// A short's favorable extreme is the path LOW. The SQL flips the sign, so a
// short that fell 6% must read exactly like the long that rose 6% — getting
// this backwards would report every profitable short as a maximum loss.
const [shortSummary] = summarizeExcursionEvidence([{ ...longExcursion, symbol: 'DOGE', dir: -1 }]);
check('a short is summarized on the same scale as a long', shortSummary
  && Math.abs(shortSummary.mfePct - 6) < 1e-9 && Math.abs(shortSummary.maePct + 2) < 1e-9);

// Sample floor: thin records do not exist rather than being shown thin.
check('a record below the sample floor is withheld entirely',
  summarizeExcursionEvidence([{ ...longExcursion, n: EXCURSION_MIN_SAMPLES - 1 }]).length === 0);
check('the floor is exactly the declared minimum, not one above it',
  summarizeExcursionEvidence([{ ...longExcursion, n: EXCURSION_MIN_SAMPLES }]).length === 1);

// Give-back is a difference between two points on the SAME measured path, so
// it can never be negative; a maturity price above the window's own high would
// mean the path was mis-measured, not that holding beat the peak.
const impossible = summarizeExcursionEvidence([{ ...longExcursion, sum_signed_return: 9 * 40 }]);
check('a maturity return above the measured peak cannot produce negative give-back',
  impossible.length === 1 && impossible[0].giveBackPct === 0);

// Ordering is the actionable part: the worst exit timing sorts first.
const ordered = summarizeExcursionEvidence([
  { ...longExcursion, symbol: 'A', sum_signed_return: 5 * 40 },
  { ...longExcursion, symbol: 'B', sum_signed_return: 0 },
  { ...longExcursion, symbol: 'C', sum_signed_return: 3 * 40 }
]);
check('assets held longest past their own peak are listed first',
  ordered.map((r) => r.symbol).join('') === 'BCA', ordered.map((r) => r.symbol).join(''));

check('a non-directional record is never summarized',
  summarizeExcursionEvidence([{ ...longExcursion, dir: 0 }]).length === 0);
check('a zero-length horizon is rejected rather than dividing by it',
  summarizeExcursionEvidence([{ ...longExcursion, horizon_hours: 0 }]).length === 0);

// The loader's own degenerate-path exclusion is in SQL, so assert the query
// actually carries it: without this clause every window whose only known
// point was its own entry would read as "no give-back, no heat".
check('the loader excludes windows carrying no path information at all',
  /path_high_pct > 0 OR path_low_pct < 0/.test(reliabilitySource));
check('the loader only aggregates independent, version-matched composite outcomes',
  /series_key = 'composite'/.test(reliabilitySource) && /aggregated = 1/.test(reliabilitySource)
  && /model_version = \? AND label_version = \?/.test(reliabilitySource));

check('registry shows no z-score for a tiny out-of-sample (n=3, z=12.1)', publishableOosZ(3, 12.1) === null);
check('registry shows no z-score just below the engine floor', publishableOosZ(QUANT_OOS_MIN_SAMPLE - 1, 5) === null);
check('registry keeps the z-score at the engine floor', publishableOosZ(QUANT_OOS_MIN_SAMPLE, 2.5) === 2.5);
check('registry z-score stays null when there is none', publishableOosZ(100, null) === null && publishableOosZ(undefined, 3) === null);
check('the registry floor matches discovery.mjs MIN_OOS_SAMPLE',
  new RegExp(`MIN_OOS_SAMPLE = ${QUANT_OOS_MIN_SAMPLE};`).test(readFileSync(join(__dirname, 'scripts', 'discovery.mjs'), 'utf8')));

console.log(failures === 0 ? '\nWORKER INTEGRATION OK\n' : `\n${failures} CHECK(S) FAILED\n`);
{
  const bars = Array.from({ length: 49 }, (_, i) => ({
    openTime: new Date(Date.UTC(2026, 11, 1, i)).toISOString(),
    open: 100, close: i === 48 ? 106 : 100, quoteVolume: i === 48 ? 1000 : i < 24 ? 100 : 300
  }));
  check('early-move bar on ISO timestamps uses the midpoint median', mod.earliestAlertBar(bars)?.ratio === 5);
  bars[48].openTime = new Date(Date.UTC(2026, 11, 1, 80)).toISOString();
  check('early-move volume from before a long data gap cannot trigger a retrospective warning', mod.earliestAlertBar(bars) === null);
}
process.exit(failures === 0 ? 0 : 1);
