// The futures gap: how far each coin's Binance perpetual trades from spot at the close of every hour (the premium index).
//
// Owner decision L42 (d), 2026-12-11, lab E056: at an exhaustion alert, futures at least 0.69% below spot means futures
// traders do not believe the spike, and they have usually been right. Lower three days later 76-84% of the time against
// 65-73% (2023 to Oct 2026), and 89% against 69% on live alerts the rule had not seen.
//
// live-scan grades its alerts on GitHub's runners, where fapi.binance.com answers HTTP 451. So the bot host reads the gap
// (fcs-futures-gap.timer, 20 seconds after each hour) and leaves it in one D1 row per hour for live-scan to pick up.
// Public data only. No orders, no pushes. About 515 requests an hour over 90 seconds (measured on the host 2026-12-11),
// and it waits for the next minute when the address has used over 1,500 of Binance's 2,400 a minute: the trading bots
// share that allowance and come first.
import { pathToFileURL } from 'node:url';

export const HOUR = 3_600_000;
export const KEEP_DAYS = 14;
// Fewer coins than this is a failed read, not a small market: store nothing.
export const MIN_COINS = 100;
export const WEIGHT_CEILING = 1500;

export function perpBases(info) {
  return (info?.symbols || [])
    .filter((s) => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && (s.underlyingType ?? 'COIN') === 'COIN')
    .map((s) => String(s.symbol))
    .filter((s) => /^[A-Z0-9]+USDT$/.test(s))
    .map((s) => s.slice(0, -4));
}

// The premium index at the close of the hour that opened at hourMs, as a fraction (-0.01 = futures 1% below spot).
export function closedGap(rows, hourMs) {
  const r = (Array.isArray(rows) ? rows : []).find((x) => Number(x[0]) === hourMs);
  const v = r == null || r[4] == null || r[4] === '' ? NaN : Number(r[4]);
  return Number.isFinite(v) && Math.abs(v) < 1 ? v : null;
}

// Some perpetuals are quoted per 1,000 or 1,000,000 coins (1000PEPE for PEPE). The gap is a fraction either way.
export const CONTRACT_PREFIXES = Object.freeze(['', '1000', '1000000', '1M']);
export function futuresGapFor(gaps, symbol) {
  for (const pre of CONTRACT_PREFIXES) {
    const v = gaps?.[pre + symbol];
    if (Number.isFinite(v)) return v;
  }
  return null;
}

export async function collectGaps({ fetchJson, nowMs, concurrency = 2, paceMs = 60, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const hourMs = Math.floor(nowMs / HOUR) * HOUR - HOUR;
  const queue = perpBases(await fetchJson('/fapi/v1/exchangeInfo'));
  const gaps = {};
  let failed = 0, stop = null;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length && !stop) {
      const base = queue.shift();
      try {
        const v = closedGap(await fetchJson('/fapi/v1/premiumIndexKlines', { symbol: `${base}USDT`, interval: '1h', startTime: hourMs, endTime: hourMs + HOUR - 1, limit: 1 }), hourMs);
        if (v != null) gaps[base] = Math.round(v * 1e6) / 1e6;
      } catch (e) {
        failed++;
        // Never push on against a rate limit: the trading bot shares this address.
        if ([418, 429].includes(e.status)) stop = e;
      }
      await sleep(paceMs);
    }
  }));
  if (stop) throw new Error(`stopped by Binance (${stop.message}) after ${Object.keys(gaps).length} coins`);
  return { hour: new Date(hourMs).toISOString(), gaps, n: Object.keys(gaps).length, failed };
}

export async function storeGaps({ hour, gaps, n }, { env, query, nowMs }) {
  if (n < MIN_COINS) throw new Error(`only ${n} coins read; nothing stored`);
  await query(env, `INSERT INTO futures_gap_hourly (hour, n, gaps_json, created_at) VALUES (?,?,?,?)
    ON CONFLICT(hour) DO UPDATE SET n=excluded.n, gaps_json=excluded.gaps_json, created_at=excluded.created_at`,
  [hour, n, JSON.stringify(gaps), new Date(nowMs).toISOString()]);
  await query(env, 'DELETE FROM futures_gap_hourly WHERE hour < ?', [new Date(nowMs - KEEP_DAYS * 24 * HOUR).toISOString()]);
}

// live-scan's side: the gaps for the hours its alerts are about, keyed by the bar's open time. Waits a little for an hour
// the host has not written yet. A failure only costs the alert its futures point.
export async function loadGaps(hours, { env, query, nowMs = Date.now(), tries = 3, waitMs = 15_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  const want = [...new Set(hours)];
  const out = {};
  if (!want.length) return out;
  for (let k = 0; k < tries; k++) {
    try {
      const rows = await query(env, `SELECT hour, gaps_json FROM futures_gap_hourly WHERE hour IN (${want.map(() => '?').join(',')})`, want);
      for (const r of rows) out[r.hour] = JSON.parse(r.gaps_json);
    } catch (e) {
      log(`futures gap: unavailable (${e.message || e})`);
      return out;
    }
    // Only a fresh hour is worth waiting for: a halted coin's last bar can be days old.
    const missing = want.filter((h) => !out[h]);
    if (!missing.some((h) => nowMs - Date.parse(h) < 3 * HOUR)) break;
    if (k < tries - 1) await sleep(waitMs);
  }
  const missing = want.filter((h) => !out[h]);
  if (missing.length) log(`futures gap: no reading for ${missing.join(', ')}`);
  return out;
}

async function main() {
  const { d1 } = await import('./d1-client.mjs');
  const base = (process.env.BINANCE_FAPI_BASE || 'https://fapi.binance.com').replace(/\/$/, '');
  const fetchJson = async (path, params = {}) => {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${base}${path}${qs ? `?${qs}` : ''}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${path}`), { status: res.status });
    const j = await res.json();
    if (Number(res.headers.get('x-mbx-used-weight-1m')) > WEIGHT_CEILING) await new Promise((r) => setTimeout(r, 60_500 - (Date.now() % 60_000)));
    return j;
  };
  const nowMs = Date.now();
  const r = await collectGaps({ fetchJson, nowMs });
  await storeGaps(r, { env: process.env, query: d1, nowMs });
  const below = Object.values(r.gaps).filter((v) => v <= -0.00686).length;
  console.log(`futures gap ${r.hour}: ${r.n} coins, ${r.failed} failed, ${below} well below spot, ${((Date.now() - nowMs) / 1000).toFixed(0)}s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error('futures-gap failed:', e.message || e); process.exit(1); });
}
