// Is what the models read as new as it should be?
//
// The daily job used to report "ok" whenever its own steps ran, whatever the
// suppliers had sent. On 2026-12-23 that hid three things: no stock had a close
// for 12-22, the 2-year yield had ended on 11-27, and a live signal had voted
// on that yield every day since. Each problem found here joins the list of
// failed parts in the daily report, and the data watch on the host already
// tells the phone about that list (docs/DATA_WATCH.md).
import { chunk, d1 } from './d1-client.mjs';

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

// Newest date per table, and how many days behind today it may be when the
// daily job ends. Weekday-only series get room for a long weekend.
export const INPUT_FEEDS = Object.freeze([
  { name: 'open interest history', days: 2, sql: 'SELECT MAX(date) AS newest FROM derivatives_daily' },
  { name: 'funding rates', days: 2, sql: "SELECT MAX(date) AS newest FROM funding_rate_daily WHERE symbol = 'BTC' AND funding_rate IS NOT NULL" },
  { name: 'order-book depth', days: 3, sql: "SELECT MAX(date) AS newest FROM asset_liquidity_daily WHERE symbol = 'BTC'" },
  { name: 'coin supply', days: 2, sql: 'SELECT MAX(date) AS newest FROM asset_supply_snapshot_daily' },
  { name: 'chain and stablecoin totals', days: 3, sql: "SELECT MAX(date) AS newest FROM chain_metrics_daily WHERE metric = 'stablecoin_mcap'" },
  { name: 'the 2-year Treasury yield', days: 6, sql: "SELECT MAX(date) AS newest FROM asset_daily_bars WHERE symbol = 'UST2Y'" },
  { name: 'the yield spread', days: 6, sql: "SELECT MAX(date) AS newest FROM asset_daily_bars WHERE symbol = 'SPREAD:2s10s'" }
]);
// The longest normal gap: Friday's session, seen on Tuesday after a holiday.
export const SESSION_MAX_DAYS = 4;
export const STOCK_SHARE = 0.9;   // 287 of 290 on a normal day: three tickers were renamed or delisted

// session: the newest finished US session; held: how many stocks have it.
export function inputProblems({ feeds, stocks }, nowMs = Date.now()) {
  const out = [], age = (date) => (date ? Math.round((Date.parse(iso(nowMs)) - Date.parse(date)) / DAY) : NaN);
  for (const f of feeds) {
    const days = age(f.newest);
    if (!(days >= 0 && days <= f.days)) out.push(f.newest ? (days < 0 ? `${f.name} (dated ${f.newest}, in the future)` : `${f.name} (nothing after ${f.newest})`) : `${f.name} (could not be read)`);
  }
  if (!(age(stocks?.session) <= SESSION_MAX_DAYS)) out.push(`stock prices (${stocks?.session ? `the calendar ends ${stocks.session}, so` : ''} the last session could not be checked)`.replace('( ', '('));
  else if (stocks.held < stocks.total * STOCK_SHARE) out.push(`stock prices (${stocks.held} of ${stocks.total} have the ${stocks.session} close)`);
  return out;
}

// Yahoo lists a session even on a day it sends no close for it, so the dates
// alone say which sessions happened. No holiday calendar to keep.
export function lastSession(timestamps, nowMs = Date.now()) {
  const today = iso(nowMs);
  return (timestamps || []).map((t) => iso(t * 1000)).filter((d) => d < today).sort().at(-1) || null;
}

export async function checkModelInputs(env, { symbols, sessions, query = d1, nowMs = Date.now() }) {
  const feeds = await Promise.all(INPUT_FEEDS.map(async (f) => {
    try { return { ...f, newest: (await query(env, f.sql))[0]?.newest || null }; }
    catch (e) { console.error(`input check, ${f.name}:`, e.message); return { ...f, newest: null }; }
  }));
  let stocks = null;
  try {
    const session = lastSession(await sessions(), nowMs);
    let held = 0;
    if (session) for (const group of chunk(symbols, 90)) {
      held += (await query(env, `SELECT COUNT(*) AS n FROM asset_daily_bars WHERE date = ? AND symbol IN (${group.map(() => '?').join(',')})`, [session, ...group]))[0].n;
    }
    stocks = { session, held, total: symbols.length };
  } catch (e) { console.error('input check, stock sessions:', e.message); }
  return { problems: inputProblems({ feeds, stocks }, nowMs), newest: Object.fromEntries(feeds.map((f) => [f.name, f.newest])), stocks };
}
