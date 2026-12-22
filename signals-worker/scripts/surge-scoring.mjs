// How a volume call is scored, and which coins it is for. Import-safe, so both
// are tested without running a scan.
import { scoreSurgeCast, marketWindow, FAVORITE_SYMBOLS } from '../worker.js';
import { FOLLOWED } from '../push-policy.js';
import { chunk, forEachConcurrent } from './d1-client.mjs';

const HOUR = 3_600_000;

// Only consecutive venue hours ending in the current forming bar may
// feed a new call. A historical gap shortens the usable history instead
// of turning a 49-hour stretch into a 48-hour baseline.
export function currentSurgeBars(bars, nowMs) {
  if (!Array.isArray(bars) || !Number.isFinite(nowMs)) return [];
  let t = Math.floor(nowMs / HOUR) * HOUR;
  for (let i=bars.length-1; i>=0; i--, t-=HOUR) {
    const b=bars[i];
    if (Date.parse(b?.openTime)!==t ||
        ![b.open,b.high,b.low,b.close].every(v=>Number.isFinite(v) && v>0) ||
        b.low>Math.min(b.open,b.close) || b.high<Math.max(b.open,b.close) ||
        !Number.isFinite(b.quoteVolume) || b.quoteVolume<0 ||
        !Number.isSafeInteger(b.trades) || b.trades<0 ||
        (b.trades===0)!==(b.quoteVolume===0) ||
        (b.trades===0 && (b.high!==b.low || i===bars.length-2))) {
      // If the timestamp is duplicated, neither copy is authoritative.
      const skip=Date.parse(b?.openTime)===t+HOUR ? 2 : 1;
      return bars.slice(i+skip);
    }
  }
  return bars;
}

// A cast is stamped with the OPEN time of its hour and entered at that hour's
// CLOSE. The window therefore ends at the close of the hour that opened
// `horizon` hours later: 25 hours after the stamp for a 24-hour call. Until
// 2026-12-21 it was scored 24 hours after the stamp against whatever the price
// was at that run, about 23 hours in, and days late when runs were missed
// (Codex audit, finding 2).
export function surgeExitAt(castAt, horizonHours) {
  return new Date(Date.parse(castAt) + horizonHours * HOUR).toISOString();
}

// closesBySymbol: { SYM: Map(hour open ISO -> close) }. Returns null while the
// hour is still open, or when its candle is missing: an open row is honest, a
// row scored on the wrong hour is not.
export function scoreCast(row, closesBySymbol, nowMs) {
  const issued=Date.parse(row.cast_at);
  if (!Number.isSafeInteger(issued) || issued%HOUR || !Number.isFinite(nowMs) ||
      !Number.isSafeInteger(row.horizon_hours) || row.horizon_hours<=0 ||
      ![-1,1].includes(row.dir) || !Number.isFinite(row.entry_price) || row.entry_price<=0) return null;
  const end=issued+row.horizon_hours*HOUR;
  if (!Number.isSafeInteger(end) || end+HOUR>nowMs) return null;
  const at = surgeExitAt(row.cast_at, row.horizon_hours);
  const exit = closesBySymbol[row.symbol]?.get(at);
  const r = Number.isFinite(exit) && exit > 0 ? scoreSurgeCast(row.dir, row.entry_price, exit, 1) : null;
  if (!Number.isFinite(r?.pct)) return null;
  // What every scanned coin did over the same hours: the bar a call has to
  // beat, not a coin flip.
  const exits = {}, start = new Date(issued).toISOString();
  for (const [sym, closes] of Object.entries(closesBySymbol)) {
    const from = closes.get(start), to = closes.get(at);
    if (Number.isFinite(from) && from>0 && Number.isFinite(to) && to>0 && Number.isFinite((to/from-1)*100)) exits[sym]=to;
  }
  return { ...r, exit, market: marketWindow(closesBySymbol, row.cast_at, exits, row.dir) };
}

export async function scoreMatured({ nowIso, closesBySymbol, env, query, log = console.log }) {
  const due = await query(env, `
    SELECT id, config_id, symbol, dir, cast_at, entry_price, horizon_hours
      FROM surge_signal_log
     WHERE outcome IS NULL
       AND datetime(cast_at, '+' || (horizon_hours + 1) || ' hours') <= datetime(?)`, [nowIso]);
  if (!due.length) { log('no casts matured this run'); return 0; }
  let scored = 0;
  await forEachConcurrent(chunk(due, 15), 3, async (batch) => {
    for (const row of batch) {
      const r = scoreCast(row, closesBySymbol, Date.parse(nowIso));
      if (!r) continue;
      await query(env, `UPDATE surge_signal_log SET outcome = ?, exit_price = ?, move_pct = ?, scored_at = ?,
          market_move_pct = ?, base_rate = ?, market_n = ? WHERE id = ? AND outcome IS NULL`,
      [r.outcome, r.exit, r.pct, nowIso, r.market?.marketMovePct ?? null, r.market?.baseRate ?? null, r.market?.n ?? null, row.id]);
      scored++;
    }
  });
  log(`scored ${scored} matured cast(s)${due.length > scored ? `; ${due.length - scored} left open, their closing hour is not in the candles` : ''}`);
  return scored;
}

// `watch` is public: it picks the coins the page lists. `held` is private: the
// coins with an open long right now, from the futures account's hourly
// snapshot. It is never logged or stored, and a snapshot over six hours old is
// not a holding. Before 2026-12-21 "you hold it" came from the fill history of
// a spot account that is closed.
export const HELD_MAX_AGE_HOURS = 6;
export async function loadCoinSets({ env, query, nowMs = Date.now(), log = console.log }) {
  const watch = new Set([...FAVORITE_SYMBOLS, ...FOLLOWED]);
  const held = new Set();
  try {
    const rows = await query(env, 'SELECT symbol, position_amt, observed_at FROM account_journal_current_positions');
    for (const r of rows) {
      const age = nowMs - Date.parse(r.observed_at);
      const amount = typeof r.position_amt === 'string' && /^-?\d+(?:\.\d+)?$/.test(r.position_amt)
        ? Number(r.position_amt) : r.position_amt;
      if (Number.isFinite(amount) && amount > 0 && age >= 0 && age <= HELD_MAX_AGE_HOURS * HOUR) {
        held.add(String(r.symbol || '').toUpperCase().replace(/(USDT|USDC)$/, '').replace(/^(1000000|1000|1M)(?=[A-Z])/, ''));
      }
    }
    held.delete('');
  } catch (e) {
    log(`open positions unavailable (${e.message || e}); no warning will say "you hold it"`);
  }
  return { watch, held };
}
