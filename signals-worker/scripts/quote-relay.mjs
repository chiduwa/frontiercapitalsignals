// Quote relay: every minute the trading host stores Binance's spot prices in D1, where the site's Worker reads them.
//
// Why: data-api.binance.vision answers HTTP 403 to Cloudflare's network. Measured 2026-12-20: about 280 of the 288 scheduled
// looks a day had failed on every day checked, back to 12-13, so the near-low "Buy watch" push had no prices at all and the
// site's live prices fell back to Binance.US last trades, up to 11% off. This host reaches Binance, and the Worker reaches D1.
//
// Three rows in live_quotes (migration 0067), each with the time just before its data was asked for:
//   spot-quotes  { quotes: { SYM: [price, 24h change %, time of the quote] } } for every USDT pair that trades often enough
//   spot-bars    { bars: { SYM: [[open time, low, last, quote volume, trades], ...] } } 5-minute bars since 00:00 UTC, Buy watch coins
//   spot-days    { days: { SYM: [[open time, low, close], ...] } } completed days, twice an hour, to score past Buy watch pushes
//
// It reads public prices and writes those rows. No orders, no pushes; data-watch.mjs reports it when it stops.
import { pathToFileURL } from 'node:url';

// Must equal DAY_ZONE_SYMBOLS and BINANCE_LIVE_MIN_TRADES_24H in worker.js (test-quote-relay.mjs), which is too large to load every minute.
export const RELAY_COINS = Object.freeze(['BTC', 'ETH', 'XRP', 'SOL', 'HYPE', 'XLM', 'HBAR', 'ARB', 'NEAR']);
export const RELAY_MIN_TRADES_24H = 500;
const BASE = 'https://data-api.binance.vision/api/v3', DAY = 86_400_000;

export function packQuotes(tickers) {
  const out = {};
  for (const t of Array.isArray(tickers) ? tickers : []) {
    if (!/^[A-Z0-9]+USDT$/.test(t.symbol || '') || !(t.count >= RELAY_MIN_TRADES_24H)) continue;
    const price = Number(t.lastPrice), open = Number(t.openPrice);
    if (price > 0 && Number.isSafeInteger(t.closeTime)) out[t.symbol.slice(0, -4)] = [price, open > 0 ? Math.round((price / open - 1) * 1e4) / 100 : null, t.closeTime];
  }
  return out;
}
export const packBars = (rows) => rows.map((k) => [k[0], Number(k[3]), Number(k[4]), Math.round(Number(k[7])), k[8]]);
export const packDays = (rows, now) => rows.filter((k) => k[0] + DAY <= now).map((k) => [k[0], Number(k[3]), Number(k[4])]);

const UPSERT = `INSERT INTO live_quotes (name, observed_at, body) VALUES (?, ?, ?)
  ON CONFLICT(name) DO UPDATE SET observed_at = excluded.observed_at, body = excluded.body WHERE excluded.observed_at > live_quotes.observed_at`;

export async function runRelay({ fetchJson, write, now = Date.now(), withDays = new Date(now).getUTCMinutes() % 30 === 3, log = console.log }) {
  const at = new Date(now).toISOString(), start = Math.floor(now / DAY) * DAY, failed = [];
  const each = async (url, pack) => Object.fromEntries((await Promise.all(RELAY_COINS.map(async (coin) => {
    try {
      const rows = await fetchJson(url(coin));
      if (!Array.isArray(rows) || !rows.length) throw new Error('no bars');
      return [coin, pack(rows)];
    } catch (e) { failed.push(`${coin}: ${String(e?.message || e).slice(0, 60)}`); return null; }
  }))).filter(Boolean));
  const [tickers, bars, days] = await Promise.all([
    fetchJson(`${BASE}/ticker/24hr?type=MINI`),
    each((c) => `${BASE}/klines?symbol=${c}USDT&interval=5m&startTime=${start}&limit=288`, packBars),
    withDays ? each((c) => `${BASE}/klines?symbol=${c}USDT&interval=1d&limit=31`, (r) => packDays(r, now)) : null
  ]);
  const quotes = packQuotes(tickers), n = Object.keys(quotes).length;
  // A thin or odd answer must not replace a good one: the old row simply ages and is refused by its time.
  if (RELAY_COINS.filter((c) => quotes[c]).length < RELAY_COINS.length - 1) throw new Error(`only ${n} usable quotes`);
  const rows = [['spot-quotes', { quotes }]];
  if (Object.keys(bars).length) rows.push(['spot-bars', { bars }]);
  if (days && Object.keys(days).length) rows.push(['spot-days', { days }]);
  await write(rows.map(([name, body]) => ({ sql: UPSERT, params: [name, at, JSON.stringify(body)] })));
  log(`quote-relay ${at}: ${n} quotes, bars for ${Object.keys(bars).length} coins${days ? `, days for ${Object.keys(days).length}` : ''}${failed.length ? `, failed ${failed.join('; ')}` : ''}`);
  return { quotes, bars, days, failed };
}

async function fetchJsonLive(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'fcs-quote-relay/1' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) { if (i === tries - 1) throw e; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { d1Batch } = await import('./d1-client.mjs');
  runRelay({ fetchJson: fetchJsonLive, write: (s) => d1Batch(process.env, s, { retryDelaysMs: [2000, 5000], overloadDelaysMs: [3000, 8000] }) })
    .then(() => process.exit(0), (e) => { console.error(`quote-relay failed: ${e?.message || e}`); process.exit(1); });
}
