// Are the scores about the coin they name?
//
// The weekly identity audit (crypto-archive-audit.mjs) repairs wrong daily
// prices, but scores already built from them stayed: 11,000 of 351,000 crypto
// scores on 2026-12-21, across 16 coins. HOT's typical day read 15.9% instead of
// 3.5%, and one "ONE" score compared two different coins (+3,615%). Those
// numbers set the width of live ranges. This runs right after that audit and
// moves such scores, with every technique, pair and range scored on the same
// run, into forecast_outcomes_removed. Nothing is lost and nothing is guessed.
//
// A big move is never a reason by itself: only a price that disagrees with the
// coin's own archived candle for that day, or a date before the ticker belonged
// to this coin.
//
// Usage: node scripts/outcome-audit.mjs [--apply] [--max-share=0.005]
import { pathToFileURL } from 'node:url';
import { d1, d1Batch, chunk } from './d1-client.mjs';
import { refreshRollups } from './replay-history.mjs';

export const REPLAY_TOLERANCE = 0.05;   // a replay entered at the archived close itself; more than this off, the close has been corrected since
export const LIVE_TOLERANCE = 0.35;     // a live price must sit near the day's own low-to-high range
export const LIVE_TOLERANCE_NO_RANGE = 2; // where the archive has only a close, three times off
export const MAX_SHARE = 0.005;         // more than this in one run means the archive, not the scores, needs looking at
export const HORIZONS = [1440, 10080];

const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

// bars: Map(date -> { close, high, low }). since: the first day the ticker is this coin, or null.
// Returns why the score cannot be about this coin, or null. No candle for either day: no verdict.
export function judgeOutcome(o, bars, since = null) {
  const day = o.run_at.slice(0, 10);
  if (since && day < since) return 'before the ticker was this coin';
  const end = new Date(Date.parse(o.run_at) + o.horizon_minutes * 60_000).toISOString().slice(0, 10);
  const sides = [[day, o.entry_price], [end, o.exit_price]];
  if (sides.some(([d, p]) => !(p > 0) || !(bars.get(d)?.close > 0))) return null;
  for (const [d, price] of sides) {
    const bar = bars.get(d);
    if (o.provenance === 'replay') {
      if (Math.abs(price / bar.close - 1) > REPLAY_TOLERANCE) return 'the archived close has been corrected since';
      continue;
    }
    // A build runs at any hour, and suppliers cut the day at different times: the day on either side counts too.
    const near = [-1, 0, 1].map((n) => bars.get(shift(d, n))).filter((b) => b?.close > 0);
    const ranged = near.every((b) => b.high > 0 && b.low > 0);
    const hi = Math.max(...near.map((b) => Math.max(b.close, b.high || 0))), lo = Math.min(...near.map((b) => (b.low > 0 ? Math.min(b.close, b.low) : b.close)));
    const f = 1 + (ranged ? LIVE_TOLERANCE : LIVE_TOLERANCE_NO_RANGE);
    if (price > hi * f || price < lo / f) return 'the price is another coin\'s';
  }
  return null;
}

const COLUMNS = ['run_at', 'asset_class', 'symbol', 'horizon_minutes', 'series_kind', 'series_key', 'dir', 'actual_dir', 'correct', 'score', 'regime',
  'return_pct', 'target_at', 'observed_at', 'entry_price', 'exit_price', 'path_high_pct', 'path_low_pct', 'minutes_to_high', 'minutes_to_low',
  'model_version', 'label_version', 'evaluated_at', 'aggregated', 'provenance'];

// Copy first, then delete only what is in the copy. Safe to run again after a failure at any point.
export function removalStatements({ symbol, horizon, reason, runs }, nowIso) {
  const where = `asset_class = 'crypto' AND symbol = ? AND horizon_minutes = ? AND run_at IN (${runs.map(() => '?').join(',')})`;
  return [
    { sql: `INSERT OR IGNORE INTO forecast_outcomes_removed (id, removed_at, reason, row_json)
        SELECT id, ?, ?, json_object(${COLUMNS.map((c) => `'${c}', ${c}`).join(', ')}) FROM forecast_outcomes INDEXED BY idx_forecast_outcomes_unique WHERE ${where}`,
      params: [nowIso, reason, symbol, horizon, ...runs] },
    { sql: `DELETE FROM forecast_outcomes WHERE id IN (SELECT id FROM forecast_outcomes INDEXED BY idx_forecast_outcomes_unique WHERE ${where})
        AND id IN (SELECT id FROM forecast_outcomes_removed)`, params: [symbol, horizon, ...runs] }
  ];
}

export async function runOutcomeAudit({ env, query = d1, batch = d1Batch, apply = false, maxShare = MAX_SHARE, nowIso = new Date().toISOString(), log = console.log }) {
  const symbols = (await query(env, "SELECT DISTINCT symbol FROM technique_reliability WHERE asset_class = 'crypto' ORDER BY symbol")).map((r) => r.symbol);
  const since = new Map((await query(env, "SELECT symbol, MAX(date) AS d FROM asset_bar_quarantine WHERE asset_class = 'crypto' AND reason = 'level-shift' GROUP BY symbol")).map((r) => [r.symbol, r.d]));
  let judged = 0;
  const bad = [], coins = new Map();
  for (const group of chunk(symbols, 8)) {
    const marks = group.map(() => '?').join(',');
    const rows = await query(env, `SELECT run_at, symbol, horizon_minutes, entry_price, exit_price, provenance FROM forecast_outcomes INDEXED BY idx_forecast_outcomes_latest
      WHERE asset_class = 'crypto' AND symbol IN (${marks}) AND horizon_minutes IN (${HORIZONS.join(',')}) AND series_kind = 'market' AND series_key = 'market'`, group);
    if (!rows.length) continue;
    const bars = new Map(group.map((s) => [s, new Map()]));
    for (const b of await query(env, `SELECT symbol, date, close, high, low FROM asset_daily_bars WHERE asset_class = 'crypto' AND symbol IN (${marks})`, group)) bars.get(b.symbol)?.set(b.date, b);
    for (const o of rows) {
      judged++;
      const reason = judgeOutcome(o, bars.get(o.symbol) || new Map(), since.get(o.symbol) || null);
      if (reason) { bad.push({ ...o, reason }); coins.set(o.symbol, (coins.get(o.symbol) || 0) + 1); }
    }
  }
  const share = judged ? bad.length / judged : 0;
  const named = [...coins].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(', ');
  log(`outcome audit: ${judged} crypto scores judged, ${bad.length} not about the coin they name (${(share * 100).toFixed(2)}%)${named ? `: ${named}` : ''}`);
  const report = { judged, bad: bad.length, share, coins: Object.fromEntries(coins), removed: 0 };
  if (judged < 1000) throw new Error(`only ${judged} scores could be read; nothing judged`);
  if (share > maxShare) throw Object.assign(new Error(`${(share * 100).toFixed(2)}% of scores flagged, over the ${(maxShare * 100).toFixed(2)}% limit: look at the archive before removing any`), { report });
  if (!apply) return report;
  const groups = new Map();
  for (const o of bad) { const k = JSON.stringify([o.symbol, o.horizon_minutes, o.reason]); groups.set(k, [...(groups.get(k) || []), o.run_at]); }
  for (const [k, runs] of groups) {
    const [symbol, horizon, reason] = JSON.parse(k);
    for (const part of chunk(runs, 40)) await batch(env, removalStatements({ symbol, horizon, reason, runs: part }, nowIso));
  }
  report.removed = (await query(env, 'SELECT COUNT(*) AS n FROM forecast_outcomes_removed WHERE removed_at = ?', [nowIso]))[0]?.n ?? 0;
  log(`moved ${report.removed} rows into forecast_outcomes_removed`);
  return report;
}

export async function heartbeat(source, status, detail, { env, query = d1, nowIso = new Date().toISOString() }) {
  await query(env, 'INSERT OR REPLACE INTO data_health (source, checked_at, status, detail_json) VALUES (?, ?, ?, ?)', [source, nowIso, status, JSON.stringify(detail)]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID: process.env.FCS_D1_DATABASE_ID };
  const apply = process.argv.includes('--apply'), share = Number(process.argv.find((a) => a.startsWith('--max-share='))?.slice(12));
  try {
    const report = await runOutcomeAudit({ env, apply, ...(share > 0 ? { maxShare: share } : {}) });
    if (report.removed) await refreshRollups(); // the summary tables count the same scores
    if (apply) await heartbeat('score-audit', 'ok', report, { env });
  } catch (e) {
    console.error('outcome audit failed:', e.message || e);
    if (apply) await heartbeat('score-audit', 'failed', { ...(e.report || {}), error: String(e.message || e).slice(0, 200) }, { env }).catch(() => {});
    process.exit(1);
  }
}
