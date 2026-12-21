// Forward-looking surge scanner: the "tell me BEFORE it moves" half of the
// 2026-09-01 request, built to the evidence rather than to the hope.
//
// Read worker.js's SURGE_CONFIGS docs first. The short version: the naive
// reading of the retrospective's volume tell — big spike means get in — is
// not weak, it is inverted. Measured over 176K hourly observations, mean
// forward return falls monotonically as the spike grows, reaching roughly
// -3% at 20x. The only configuration that survived both the significance
// bar and the chronological-half split is an EXHAUSTION warning, and that
// is the only one allowed to notify on day one.
//
// The other two configurations are unproven and deliberately kept anyway.
// They are cast, logged and scored on live forward data every hour, and
// they stay silent until their own real record clears the bar. That is the
// "learn from all findings automatically" part of the request done
// honestly: a candidate earns the right to interrupt you, it is not
// granted it because a backtest liked it.
//
// Notification gate (surgeNotifyGate, worker.js), in order:
//   proven at discovery                  -> notifies, until its live record
//                                           trails the same-window market
//                                           (day-clustered t <= -2)
//   beats the same-window market in its
//     called direction, t >= 2 over >= 30
//     casts and >= 10 days               -> notifies (graduated)
//   otherwise                             -> logged, silent
// Until 2026-09-24 the bar was a coin flip, which a rally clears for any
// long call: two configurations graduated on market drift (MISSED_MOVES.md).
//
// Required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID
// Optional env: NTFY_TOPIC, LIVE_SCAN_SYMBOLS, LIVE_SCAN_MAX_ALERTS
// Invoked hourly by .github/workflows/signals-live-scan.yml.
import { d1, chunk, forEachConcurrent, readAllRows } from './d1-client.mjs';
import {
  binanceGlobalTradablePairs, binanceGlobalKlines,
  SURGE_CONFIGS, scanSurgeConfigs, scoreSurgeCast, lowerConfidenceBound,
  marketWindow, surgeExcessRecord, surgeNotifyGate, FAVORITE_SYMBOLS, coingeckoHeaders
} from '../worker.js';
import {
  recentPrints, latestReading, marketGauge, describeGauge, exhaustionAlertBody, hourLabel, tierOf, matchMarketCaps, tokenizedStockSymbols,
  EXHAUSTION_PATH_RISK, STRENGTH_EVIDENCE, marketMedian24, exhaustionStrength, strengthLabel, strengthShort
} from './exhaustion-gauge.mjs';
import { loadGaps, futuresGapFor } from './futures-gap.mjs';
import { formatPct, formatPrice } from './price-change.mjs';
import { combinePushes } from './push-batch.mjs';
import { deliverSurgeBatch, loadPushedBars, markQuiet, sendPush, surgeBarKey } from './live-scan-delivery.mjs';
import { runDecouplingWatch } from './decoupling-watch-io.mjs';
import { runCoinRotation } from './coin-rotation-io.mjs';
import { runExhaustionFollowups } from './exhaustion-followup.mjs';
import { followupToPhone, warningToPhone } from '../push-policy.js';

const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, NTFY_TOPIC } = process.env;
for (const [name, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID })) {
  if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
}
const env = { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID, NTFY_TOPIC };
// LIVE_SCAN_DRY_RUN=1 reads everything and writes nothing: no casts, no
// scoring, no gauge row, no pushes. What it would have sent is printed.
const DRY_RUN = process.env.LIVE_SCAN_DRY_RUN === '1';

// How many symbols to scan. Wider than the ranked universe on purpose:
// the retrospective's standing finding is that ~80% of missed moves were
// assets never fetched at all, and this scanner is not bound by the
// CoinGecko page size that causes it.
const MAX_SYMBOLS = Number(process.env.LIVE_SCAN_SYMBOLS || 500);
// 1000 hours: the per-coin calibration needs 30 days (720h) behind the bar it
// scores, plus the last day of bars the gauge reads, plus slack. One request
// per coin either way; Binance serves up to 1000 bars per call.
const BARS = 1000;
const FETCH_CONCURRENCY = 4;
// A per-coin print on a coin you do not hold is announced only when it is this
// extreme AND the 20x rule did not already cover it: about 1.6 new alerts a
// day across the market, measured at -3.2% vs the market over 24h.
const CALIBRATED_BROADCAST_VOLZ = 4;
// A cap on how much this can interrupt you in one run, worst case. The
// proven configuration fires on well under 1% of bars, but a market-wide
// blowoff could light up many symbols at once, and forty pushes in a
// minute is indistinguishable from no alerting at all.
const MAX_ALERTS = Number(process.env.LIVE_SCAN_MAX_ALERTS || 6);
// Graduation thresholds live with the gate: SURGE_MIN_BASELINE_* in worker.js.
const PACING_MS = 120;

async function notify({ title, message, priority = 'default', tags = [] }) {
  if (DRY_RUN) { console.log(`\n[dry run] would push (${priority}) ${title}\n${message}\n`); return false; }
  const result = await sendPush({ title, message, priority, tags }, {
    topic: NTFY_TOPIC,
    log: outcome => console.log(`ntfy endpoint delivery: ${JSON.stringify(outcome)}`)
  });
  return result.accepted;
}

// Score every cast whose horizon has elapsed, against the price now. Runs
// before casting so a config's record is as current as possible when the
// notification gate reads it.
async function scoreMatured(nowIso, priceBySymbol, closesBySymbol) {
  const due = await d1(env, `
    SELECT id, config_id, symbol, dir, cast_at, entry_price, horizon_hours
      FROM surge_signal_log
     WHERE outcome IS NULL
       AND datetime(cast_at, '+' || horizon_hours || ' hours') <= datetime(?)`, [nowIso]);
  if (!due.length) { console.log('no casts matured this run'); return 0; }
  let scored = 0;
  await forEachConcurrent(chunk(due, 15), 3, async (batch) => {
    for (const row of batch) {
      const exit = priceBySymbol[row.symbol];
      // No current price means the symbol stopped trading or was not in
      // this run's scan set. Leave it unscored rather than inventing an
      // exit — it will resolve on a later run, or stay honestly open.
      if (!exit) continue;
      const r = scoreSurgeCast(row.dir, row.entry_price, exit, 1);
      if (!r) continue;
      // What every scanned coin did over the same hours: the bar a call has
      // to beat, not a coin flip.
      const mw = marketWindow(closesBySymbol, row.cast_at, priceBySymbol, row.dir);
      await d1(env, `UPDATE surge_signal_log SET outcome = ?, exit_price = ?, move_pct = ?, scored_at = ?,
          market_move_pct = ?, base_rate = ?, market_n = ? WHERE id = ?`,
        [r.outcome, exit, r.pct, nowIso, mw?.marketMovePct ?? null, mw?.baseRate ?? null, mw?.n ?? null, row.id]);
      scored++;
    }
  });
  console.log(`scored ${scored} matured cast(s)`);
  return scored;
}

// A configuration's own live, forward-tested record. Deliberately NOT the
// backtest — the backtest is what has to be proven, not what proves.
async function loadLiveRecords() {
  const rows = await d1(env, `
    SELECT config_id,
           SUM(outcome = 'correct') AS correct,
           SUM(outcome = 'wrong')   AS wrong,
           SUM(outcome = 'flat')    AS flat,
           COUNT(*)                 AS total,
           AVG(move_pct)            AS avg_move
      FROM surge_signal_log
     WHERE outcome IS NOT NULL
     GROUP BY config_id`);
  const scored = await readAllRows(env, `SELECT config_id, dir, move_pct, market_move_pct, base_rate, outcome, cast_at
      FROM surge_signal_log WHERE outcome IS NOT NULL ORDER BY id`);
  const out = {};
  for (const r of rows) {
    const decided = (r.correct || 0) + (r.wrong || 0);
    const acc = decided ? r.correct / decided : null;
    out[r.config_id] = {
      correct: r.correct || 0, wrong: r.wrong || 0, flat: r.flat || 0,
      total: r.total, decided, accuracy: acc, avgMove: r.avg_move,
      // The project's existing one-sided Wilson lower bound, reused rather
      // than reimplemented — the same "prove it, do not merely look good"
      // test assetPredictionScore already applies to every other call.
      lowerBound: decided ? lowerConfidenceBound(r.correct, decided) : null,
      excess: surgeExcessRecord(scored.filter((x) => x.config_id === r.config_id))
    };
  }
  return out;
}

function mayNotify(cfg, rec) {
  return surgeNotifyGate(cfg, rec?.excess);
}

// Coins you hold or always track. Favorites are fixed in worker.js; anything
// the spot bot has bought is added from its own fill log, so a coin it holds
// gets a sell warning without anyone having to remember to list it.
async function loadWatchSet() {
  const watch = new Set(FAVORITE_SYMBOLS);
  try {
    const rows = await d1(env, 'SELECT DISTINCT symbol FROM spot_bot_fills');
    for (const r of rows) watch.add(String(r.symbol || '').toUpperCase().replace(/USDT$/, ''));
  } catch (e) {
    console.log(`watch set: spot-bot fills unavailable (${e.message}); favorites only`);
  }
  watch.delete('');
  return watch;
}

// Market caps for the coins the scan can see, so a coin that is large but thin
// on Binance is judged as large (SURGE_CONFIGS maxMarketCap, tierOf). One
// CoinGecko page covers every coin above ~$130M, which is all the $500M
// ceiling needs. Cheapest source first, and none of it writes anything:
//   1. CoinGecko keyless              free, but CI IPs are sometimes throttled
//   2. CoinGecko with the Demo key    only if 1 failed; at most ~720 calls a
//                                     month of the build's monthly budget
//   3. D1 asset_supply_daily, latest day, scaled to today's price
//                                     ~131 indexed rows; fixed set, stale
// A match must agree with the Binance price, so a small coin that shares a
// ticker with a different large one is never mistaken for it. A coin missing
// from the result is treated as small: SURGE_CONFIGS lets an unknown cap pass.
async function fetchCoinGeckoTop(headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1',
      { headers: { Accept: 'application/json', ...headers }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) throw new Error('empty');
    return rows;
  } finally { clearTimeout(timer); }
}

// Tokenized stocks to leave out (exhaustion-gauge.mjs KNOWN_TOKENIZED_STOCKS).
// Keyless only: a failure costs nothing but falls back to the known list.
async function loadTokenizedStocks() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=tokenized-stock&per_page=250&page=1',
      { headers: { Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const set = tokenizedStockSymbols(await res.json());
    console.log(`tokenized stocks: ${set.size} known (CoinGecko list + fallback)`);
    return set;
  } catch (e) {
    console.log(`tokenized stocks: CoinGecko unavailable (${e.message || e}); using the known list`);
    return tokenizedStockSymbols([]);
  } finally { clearTimeout(timer); }
}

async function loadMarketCaps(priceBySymbol) {
  const key = coingeckoHeaders();
  for (const [label, headers] of [['keyless', {}], ...(Object.keys(key).length ? [['demo key', key]] : [])]) {
    try {
      const caps = matchMarketCaps(await fetchCoinGeckoTop(headers), priceBySymbol);
      console.log(`market caps: CoinGecko ${label}, ${Object.keys(caps).length} scanned coins matched`);
      return caps;
    } catch (e) {
      console.log(`market caps: CoinGecko ${label} unavailable (${e.message || e})`);
    }
  }
  try {
    // Supply barely moves day to day, so the stored cap is carried to today's
    // price. The wider tolerance allows for weeks of drift since that day.
    const rows = await d1(env, `SELECT symbol, market_cap, price_used FROM asset_supply_daily INDEXED BY idx_asset_supply_daily_date
      WHERE date = (SELECT MAX(date) FROM asset_supply_daily) AND market_cap > 0`);
    const caps = matchMarketCaps(rows, priceBySymbol, { priceKey: 'price_used', tolerance: 0.8, rescale: true });
    console.log(`market caps: D1 snapshot fallback, ${Object.keys(caps).length} scanned coins matched`);
    return caps;
  } catch (e) {
    console.log(`market caps: none this run (${e.message || e}); every coin judged on Binance liquidity alone`);
    return {};
  }
}

async function fetchAllBars(pairs) {
  const out = {};
  await forEachConcurrent(pairs, FETCH_CONCURRENCY, async (sym) => {
    try { out[sym] = await binanceGlobalKlines(sym, '1h', BARS); }
    catch { /* a coin the venue would not serve this run simply sits it out */ }
    await new Promise((r) => setTimeout(r, PACING_MS));
  });
  return out;
}

async function main() {
  const nowIso = new Date().toISOString();
  const tradable = new Set(await binanceGlobalTradablePairs());
  const stocks = await loadTokenizedStocks();
  const pairs = [...tradable]
    .filter((s) => !/^(USD|BUSD|TUSD|FDUSD|EUR|DAI|GBP|AEUR)/.test(s))
    .filter((s) => /^[A-Z0-9]+$/.test(s))
    .filter((s) => !stocks.has(s))
    .slice(0, MAX_SYMBOLS);
  console.log(`live-scan: ${pairs.length} symbols on Binance global`);
  const watch = await loadWatchSet();

  const barsBySymbol = await fetchAllBars(pairs);
  const priceBySymbol = {};
  const closesBySymbol = {};
  const printsBySymbol = {};
  const fired = [];
  for (const [sym, bars] of Object.entries(barsBySymbol)) {
    if (!bars.length) continue;
    priceBySymbol[sym] = bars[bars.length - 1].close;
    closesBySymbol[sym] = new Map(bars.map((b) => [b.openTime, b.close]));
  }
  const capBySymbol = await loadMarketCaps(priceBySymbol);
  for (const [sym, bars] of Object.entries(barsBySymbol)) {
    if (!bars.length) continue;
    const marketCap = capBySymbol[sym] ?? null;
    for (const hit of scanSurgeConfigs(bars, SURGE_CONFIGS, 48, { marketCap })) fired.push({ symbol: sym, ...hit });
    printsBySymbol[sym] = recentPrints(sym, bars, { marketCap });
  }
  const scanned = Object.keys(priceBySymbol).length;
  console.log(`live-scan: scanned ${scanned}, ${fired.length} configuration hit(s)`);

  if (!DRY_RUN) await scoreMatured(nowIso, priceBySymbol, closesBySymbol);
  const records = await loadLiveRecords();

  // How many of the five warning signs each exhaustion cast carries (L42). The
  // futures reading comes from the bot host; without it the grade is out of 4.
  const exhaustionHits = fired.filter((f) => f.config.dir === -1);
  try {
    const gaps = await loadGaps(exhaustionHits.map((f) => f.features.at), { env, query: d1 });
    const market = {};
    for (const f of exhaustionHits) {
      const at = f.features.at;
      if (!(at in market)) market[at] = marketMedian24(barsBySymbol, at);
      f.futuresGap = futuresGapFor(gaps[at], f.symbol);
      f.marketMove24 = market[at];
      f.strength = exhaustionStrength(f.features, { marketMove24: f.marketMove24, futuresGap: f.futuresGap });
    }
  } catch (e) {
    console.error('strength grade failed (alerts go out without it):', e.message || e);
  }

  // Log every cast, proven or not. This IS the learning loop — an unproven
  // configuration can only ever earn its way in by accumulating a real
  // forward record, and it cannot accumulate one if it is not cast.
  if (fired.length && !DRY_RUN) {
    await forEachConcurrent(chunk(fired, 10), 3, async (batch) => {
      for (const f of batch) {
        await d1(env, `
          INSERT INTO surge_signal_log
            (config_id, symbol, dir, cast_at, entry_price, horizon_hours, ratio, trade_ratio, bar_pct, liquidity, notified,
             vol_z, bar_z, run24_z, liquidity_30d, market_cap, strength, futures_gap, market_median24)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(config_id, symbol, cast_at) DO NOTHING`,
          [f.config.id, f.symbol, f.config.dir, f.features.at, f.features.close, f.config.horizonHours,
           f.features.ratio, f.features.tradeRatio, f.features.barPct, f.features.liquidity, 0,
           f.features.volZ, f.features.barZ, f.features.run24Z, f.features.liquidity30d, f.features.marketCap,
           f.strength?.score ?? null, f.futuresGap ?? null, f.marketMove24 ?? null]);
      }
    });
  }

  // The market-wide reading and the recent prints behind it, for the
  // dashboard. Never an alert: see exhaustion-gauge.mjs for why.
  try {
    const gauge = marketGauge(barsBySymbol, printsBySymbol);
    const state = describeGauge(gauge);
    const prints = Object.values(printsBySymbol).flat()
      .filter((p) => p.configs.length)
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : (b.volZ ?? 0) - (a.volZ ?? 0)))
      .slice(0, 60)
      .map((p) => ({ ...p, moveSincePct: priceBySymbol[p.symbol] && p.close > 0 ? (priceBySymbol[p.symbol] / p.close - 1) * 100 : null }));
    const watchRows = [...watch].sort().map((sym) => {
      const bars = barsBySymbol[sym];
      if (!bars || !bars.length) return { symbol: sym, onVenue: false };
      const marketCap = capBySymbol[sym] ?? null;
      const reading = latestReading(sym, bars, { marketCap });
      const last = recentPrints(sym, bars, { lookback: 72, marketCap }).find((p) => p.configs.length) || null;
      return { ...reading, onVenue: true, lastPrint: last, moveSinceLastPrintPct: last && last.close > 0 ? (bars[bars.length - 1].close / last.close - 1) * 100 : null };
    });
    if (DRY_RUN) console.log('[dry run] gauge', JSON.stringify(gauge), JSON.stringify(state), `\n[dry run] ${prints.length} prints, e.g.`, JSON.stringify(prints.slice(0, 3)), '\n[dry run] watch', JSON.stringify(watchRows));
    else await d1(env, `
      INSERT INTO market_exhaustion_log
        (at, scanned, index_coins, breadth, prints_24h, agg_volume_z, market_run72_z, market_ret24_pct, state, prints_json, watch_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(at) DO UPDATE SET scanned=excluded.scanned, index_coins=excluded.index_coins, breadth=excluded.breadth,
        prints_24h=excluded.prints_24h, agg_volume_z=excluded.agg_volume_z, market_run72_z=excluded.market_run72_z,
        market_ret24_pct=excluded.market_ret24_pct, state=excluded.state, prints_json=excluded.prints_json,
        watch_json=excluded.watch_json, created_at=excluded.created_at`,
      [gauge.at, gauge.scanned, gauge.indexCoins, gauge.breadth, gauge.prints24h, gauge.aggVolumeZ, gauge.marketRun72Z,
       gauge.marketRet24Pct, state.state, JSON.stringify(prints), JSON.stringify(watchRows), nowIso]);
    console.log(`market gauge at ${gauge.at}: ${state.state} — breadth ${gauge.breadth != null ? (gauge.breadth * 100).toFixed(1) + '%' : 'n/a'} of ${gauge.scanned}, `
      + `aggregate volume z ${gauge.aggVolumeZ?.toFixed(2) ?? 'n/a'}, market 72h run z ${gauge.marketRun72Z?.toFixed(2) ?? 'n/a'}; ${prints.length} recent print(s); watching ${watchRows.length}`);
  } catch (e) {
    console.error('market gauge failed (casts and alerts unaffected):', e.message || e);
  }

  // Notify, gated. The 20x rule behaves exactly as before. The per-coin rule
  // speaks for coins you hold or always track, and elsewhere only for the most
  // extreme prints the 20x rule did not already cover, so one hour never
  // produces two pushes for the same coin.
  let sent = 0;
  // A second run inside the same hour sees the same closed bar: the GitHub
  // schedule fallback (:25) is often delivered late, after the clock-aligned
  // dispatch already ran (2026-10-12: the 14:00 RED/CTK/GTC batch went out at
  // 15:03 and again at 15:43). A coin already pushed for this bar, under any
  // configuration, is not pushed again.
  const alreadyPushed = await loadPushedBars(fired, { env, query: d1 });
  if (alreadyPushed.size) console.log(`  coin/bar pairs already pushed in an earlier run: ${[...alreadyPushed].sort().join(', ')}`);
  // Phone: coins he holds or follows, and the strongest class on a coin with
  // futures (push-policy.js). The rest are recorded and on the page.
  const rings = (cfg, h) => cfg.dir !== -1 || warningToPhone({ symbol: h.symbol, strength: h.strength, held: watch.has(h.symbol) });
  const pending = [];                    // this run's alerts: one push for all of them (push-batch.mjs)
  const bases = new Map();
  const byConfig = {};
  for (const f of fired) (byConfig[f.config.id] ??= []).push(f);
  const e20Syms = new Set((byConfig.exhaustion20 || []).map((h) => h.symbol));
  const calSyms = new Set((byConfig.exhaustion_calibrated || []).map((h) => h.symbol));
  for (const cfg of SURGE_CONFIGS) {
    let hits = (byConfig[cfg.id] || []).filter((h) => !alreadyPushed.has(surgeBarKey(h.symbol, h.features.at)));
    const gate = mayNotify(cfg, records[cfg.id]);
    if (cfg.id === 'exhaustion_calibrated') {
      hits = hits.filter((h) => !e20Syms.has(h.symbol) && (watch.has(h.symbol) || h.features.volZ >= CALIBRATED_BROADCAST_VOLZ));
    }
    console.log(`  ${cfg.id.padEnd(21)} ${String((byConfig[cfg.id] || []).length).padStart(3)} hit(s), ${String(hits.length).padStart(3)} eligible  ${gate.allowed ? 'NOTIFY' : 'silent'} — ${gate.why}`);
    if (!gate.allowed || !hits.length) continue;
    // Coins you hold first, then the most extreme print.
    const key = (h) => (watch.has(h.symbol) ? 1e9 : 0) + (cfg.id === 'exhaustion_calibrated' ? (h.features.volZ ?? 0) : h.features.ratio);
    // The cap never drops one meant for the phone behind ones that stay on the page.
    const room = Math.max(0, MAX_ALERTS - pending.length);
    const top = hits.sort((a, b) => key(b) - key(a)).filter((h, i) => i < room || rings(cfg, h));
    for (const h of top) {
      const bars = barsBySymbol[h.symbol];
      const exhaustion = cfg.dir === -1;
      const message = exhaustion && bars
        ? exhaustionAlertBody(h, bars, gate.why, {
            rulesFired: [e20Syms.has(h.symbol) && 'exhaustion20', calSyms.has(h.symbol) && 'exhaustion_calibrated'].filter(Boolean),
            strength: h.strength
          })
        : `${h.symbol} just printed ${h.features.ratio.toFixed(1)}x its 48h median hourly volume`
          + `${h.features.tradeRatio != null ? ` on ${h.features.tradeRatio.toFixed(1)}x the trades` : ''}`
          + `; the ${hourLabel(h.features.at)} closed ${formatPct(h.features.barPct)} (open to close).\n\n`
          + `Read: strength ahead over ~${cfg.horizonHours}h. ${cfg.note}\n\nBasis: ${gate.why}. Not financial advice.`;
      const held = watch.has(h.symbol);
      // A large coin's print is a caution, not a sell warning: the evidence on
      // coins that size is weak (exhaustionAlertBody says so and why).
      const caution = exhaustion && tierOf(h.features.liquidity30d, h.features.marketCap) === 'major';
      const last = bars && bars.length ? bars[bars.length - 1].close : null;
      const role = exhaustion ? (caution ? 'caution (large coin)' : held ? 'SELL WARNING, you hold it' : 'warning') : `strength ahead ~${cfg.horizonHours}h`;
      pending.push({
        symbol: h.symbol, cfg, h,
        line: `${h.symbol}${last ? ` ${formatPrice(last)}` : ''}: ${cfg.label.toLowerCase()}, ${h.strength ? `${strengthShort(h.strength)}, ` : ''}${role}. The ${hourLabel(h.features.at)} closed ${formatPct(h.features.barPct)}`
          + `${Number.isFinite(h.features.volZ) ? ` on volume ${h.features.volZ.toFixed(1)} sd above its 30-day norm` : ''} (${h.features.ratio.toFixed(1)}x its 48h median).`,
        push: {
          title: `${h.symbol}: ${exhaustion ? (caution ? 'caution, ' : held ? 'sell warning, ' : '') + cfg.label.toLowerCase() : cfg.label}${h.strength ? `, ${strengthLabel(h.strength)}` : ''}`,
          message,
          priority: exhaustion && !caution ? 'high' : 'default',
          tags: [exhaustion ? 'warning' : 'chart_with_upwards_trend']
        }
      });
      bases.set(cfg.label, gate.why);
    }
  }
  const loud = pending.filter((p) => rings(p.cfg, p.h));
  const quiet = pending.filter((p) => !loud.includes(p));
  if (quiet.length && !DRY_RUN) await markQuiet(quiet, { env, query: d1 });
  console.log(`phone: ${loud.length} sent on, ${quiet.length} kept to the page (${quiet.map((p) => `${p.h.symbol} ${p.h.strength ? `${p.h.strength.score}/${p.h.strength.max}` : 'no strength'}`).join(', ') || 'none'})`);
  if (loud.length) {
    const exhaustionOnly = loud.every(p => p.cfg.dir === -1);
    const push = combinePushes(loud, {
      noun: exhaustionOnly ? 'Volume exhaustion' : 'Volume signals',
      footer: [
        exhaustionOnly ? 'Read: weakness ahead over about a day on mid-size and thin coins; on the largest coins only a caution. Every print is listed under Recent exhaustion prints on the signals page.' : '',
        loud.some((p) => p.h.strength)
          ? `Strength counts the warning signs an alert carries. An ordinary hour is lower three days later ${Math.round(STRENGTH_EVIDENCE.ordinaryLower72 * 100)}% of the time. At every strength about ${Math.round(STRENGTH_EVIDENCE.run20 * 10)} in 10 still traded 20% higher at some point within two weeks.`
          : '',
        // The caution a single alert carries must survive batching (Codex audit 2026-10-12).
        loud.some((p) => p.cfg.dir === -1)
          ? `Not a short entry: upside can continue. In pooled historical research, about ${Math.round(EXHAUSTION_PATH_RISK.all.ran85 * 10)} in 10 eligible signals saw the futures MARK price at least 8.5% above a modeled perpetual entry at the open 5 minutes after the signal hour closed, at some point in the following 24 hours. This measures an any-time excursion, not whether it preceded a decline or movement from this notification's current price.`
          : '',
        ...[...bases].filter(([label]) => loud.some((p) => p.cfg.label === label)).map(([label, why]) => `${label} basis: ${why}.`),
        'Not financial advice.'
      ].filter(Boolean).join('\n')
    });
    sent = await deliverSurgeBatch(loud, push, { notify, env, query: d1 });
  }

  // One hour after each pushed exhaustion alert: what the first hour did and what
  // followed past alerts in that state (scripts/exhaustion-followup.mjs). Alerts
  // pushed in this run wait for the next one. A failure never touches the scan.
  let followed = 0;
  try {
    const fu = await runExhaustionFollowups({
      env, query: d1, barsBySymbol, nowMs: Date.now(), notify, dryRun: DRY_RUN, phoneFor: followupToPhone,
      skip: new Set(pending.map((p) => JSON.stringify([p.h.symbol, p.h.features.at])))
    });
    followed = fu.sent;
    console.log(`exhaustion follow-ups: ${fu.due} due, ${fu.sent} sent, ${fu.late} too late or unreadable`);
  } catch (e) {
    console.error('exhaustion follow-up failed (scan unaffected):', e.message || e);
  }

  // Roll up each configuration's standing so the dashboard and any human
  // reading D1 can see what is proving out and what is not.
  for (const cfg of DRY_RUN ? [] : SURGE_CONFIGS) {
    const r = records[cfg.id];
    const gate = mayNotify(cfg, r);
    await d1(env, `
      INSERT INTO surge_config_status
        (config_id, label, dir, horizon_hours, proven_at_discovery, correct, wrong, flat, decided, accuracy, lower_bound, avg_move_pct, notifying, status_note, updated_at,
         excess_pct, excess_t, excess_days, base_rate)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(config_id) DO UPDATE SET
        label=excluded.label, dir=excluded.dir, horizon_hours=excluded.horizon_hours,
        proven_at_discovery=excluded.proven_at_discovery, correct=excluded.correct, wrong=excluded.wrong,
        flat=excluded.flat, decided=excluded.decided, accuracy=excluded.accuracy, lower_bound=excluded.lower_bound,
        avg_move_pct=excluded.avg_move_pct, notifying=excluded.notifying, status_note=excluded.status_note,
        updated_at=excluded.updated_at, excess_pct=excluded.excess_pct, excess_t=excluded.excess_t,
        excess_days=excluded.excess_days, base_rate=excluded.base_rate`,
      [cfg.id, cfg.label, cfg.dir, cfg.horizonHours, cfg.proven ? 1 : 0,
       r ? r.correct : 0, r ? r.wrong : 0, r ? r.flat : 0, r ? r.decided : 0,
       r ? r.accuracy : null, r ? r.lowerBound : null, r ? r.avgMove : null,
       gate.allowed ? 1 : 0, gate.why, nowIso,
       r?.excess?.meanExcessPct ?? null, r?.excess?.t ?? null, r?.excess?.days ?? null, r?.excess?.baseRate ?? null]);
  }

  // The decoupling watch (scripts/decoupling-watch.mjs): a large coin pulling
  // away from the market on volume of its own. Its own history, record and push
  // budget; a failure here never touches the scan above.
  let decoupled = 0;
  try {
    const dw = await runDecouplingWatch({ env, nowMs: Date.now(), tradable, dryRun: DRY_RUN, notify });
    decoupled = dw.pushed;
  } catch (e) {
    console.error('decoupling watch failed (scan unaffected):', e.message || e);
  }

  // The coin rotation on paper (scripts/coin-rotation.mjs): the day's cohorts
  // from the bars already fetched above. Its own record and push; a failure
  // here never touches the scan above.
  let rotated = 0;
  try {
    const cr = await runCoinRotation({ env, nowMs: Date.now(), barsBySymbol, dryRun: DRY_RUN, notify });
    rotated = cr.pushed;
  } catch (e) {
    console.error('coin rotation failed (scan unaffected):', e.message || e);
  }

  console.log(`\nlive-scan: ${fired.length} cast(s) ${DRY_RUN ? "found (dry run: nothing written)" : "logged"}, ${sent + followed + decoupled + rotated} notification(s) sent`);
}

main().catch((e) => { console.error('live-scan failed:', e); process.exit(1); });
