// Quote relay: every minute the trading host stores Binance's spot prices in D1, where the site's Worker reads them.
//
// Why: data-api.binance.vision answers HTTP 403 to Cloudflare's network. Measured 2026-12-20: about 280 of the 288 scheduled
// looks a day had failed on every day checked, back to 12-13, so the near-low "Buy watch" push had no prices at all and the
// site's live prices fell back to Binance.US last trades, up to 11% off. This host reaches Binance, and the Worker reaches D1.
//
// Four rows in live_quotes (migration 0067), each with the time just before its data was asked for:
//   spot-quotes  { quotes: { SYM: [price, 24h change %, time of the quote] } } for every USDT pair that trades often enough
//   spot-bars    { bars: { SYM: [[open time, low, last, quote volume, trades], ...] } } 5-minute bars since 00:00 UTC, Buy watch coins
//   coingecko-quotes { quotes: { id: [price, 24h change %, time] } } every fifth minute, for the coins /api/prices says Binance lacks
//   spot-days    { days: { SYM: [[open time, low, close], ...] } } completed days, twice an hour, to score past Buy watch pushes
//
// It also sends the phone pushes ntfy.sh refused from the Worker's shared addresses (push_outbox, migration 0068).
//
// No orders and no alerts of its own; data-watch.mjs reports it when it stops.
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

const SITE_PRICES = 'https://frontiercapitalsignals.com/signals/api/prices';
// CoinGecko refuses Cloudflare too (HTTP 429). The site lists the ids it could not get from Binance.
export async function geckoQuotes(fetchJson) {
  const ids = ((await fetchJson(SITE_PRICES))?.feed?.gecko || []).filter((id) => /^[a-z0-9._-]{1,80}$/i.test(id)).slice(0, 60);
  if (!ids.length) return null;
  const j = await fetchJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`);
  const out = {};
  for (const id of ids) {
    const v = j?.[id];
    if (v?.usd > 0 && v.last_updated_at > 0) out[id] = [v.usd, Number.isFinite(v.usd_24h_change) ? v.usd_24h_change : null, v.last_updated_at * 1000];
  }
  return Object.keys(out).length ? out : null;
}

const UPSERT = `INSERT INTO live_quotes (name, observed_at, body) VALUES (?, ?, ?)
  ON CONFLICT(name) DO UPDATE SET observed_at = excluded.observed_at, body = excluded.body WHERE excluded.observed_at > live_quotes.observed_at`;

export async function runRelay({ fetchJson, write, now = Date.now(), withDays = new Date(now).getUTCMinutes() % 30 === 3, withGecko = new Date(now).getUTCMinutes() % 5 === 4, log = console.log }) {
  const at = new Date(now).toISOString(), start = Math.floor(now / DAY) * DAY, failed = [];
  const each = async (url, pack) => Object.fromEntries((await Promise.all(RELAY_COINS.map(async (coin) => {
    try {
      const rows = await fetchJson(url(coin));
      if (!Array.isArray(rows) || !rows.length) throw new Error('no bars');
      return [coin, pack(rows)];
    } catch (e) { failed.push(`${coin}: ${String(e?.message || e).slice(0, 60)}`); return null; }
  }))).filter(Boolean));
  // Each part stands alone: a failed ticker call must not throw away good candles or CoinGecko prices (Codex review).
  const [tickers, bars, days, gecko] = await Promise.all([
    fetchJson(`${BASE}/ticker/24hr?type=MINI`).catch((e) => { failed.push(`tickers: ${String(e?.message || e).slice(0, 60)}`); return null; }),
    each((c) => `${BASE}/klines?symbol=${c}USDT&interval=5m&startTime=${start}&limit=288`, packBars),
    withDays ? each((c) => `${BASE}/klines?symbol=${c}USDT&interval=1d&limit=31`, (r) => packDays(r, now)) : null,
    withGecko ? geckoQuotes(fetchJson).catch((e) => { failed.push(`CoinGecko: ${String(e?.message || e).slice(0, 60)}`); return null; }) : null
  ]);
  const quotes = packQuotes(tickers), n = Object.keys(quotes).length;
  // A thin or odd answer must not replace a good one: the old row simply ages and is refused by its time.
  const quotesOk = RELAY_COINS.filter((c) => quotes[c]).length >= RELAY_COINS.length - 1;
  const rows = quotesOk ? [['spot-quotes', { quotes }]] : [];
  if (Object.keys(bars).length) rows.push(['spot-bars', { bars }]);
  if (days && Object.keys(days).length) rows.push(['spot-days', { days }]);
  if (gecko) rows.push(['coingecko-quotes', { quotes: gecko }]);
  if (rows.length) await write(rows.map(([name, body]) => ({ sql: UPSERT, params: [name, at, JSON.stringify(body)] })));
  log(`quote-relay ${at}: ${n} quotes, bars for ${Object.keys(bars).length} coins${days ? `, days for ${Object.keys(days).length}` : ''}${gecko ? `, ${Object.keys(gecko).length} from CoinGecko` : ''}${failed.length ? `, failed ${failed.join('; ')}` : ''}`);
  if (!quotesOk) throw new Error(`only ${n} usable quotes${failed.length ? ` (${failed.join('; ')})` : ''}`); // the job fails, so the watch sees it
  return { quotes, bars, days, gecko, failed };
}

// At least once: an attempt is counted before it is made, so a lost "sent" note repeats a push at most four times.
// clock: the time just before each send, so a push that expires while others are being sent is not sent late.
export async function deliverPushes({ query, post, now = Date.now(), clock = ((t0) => () => now + Date.now() - t0)(Date.now()), log = console.log }) {
  const at = new Date(now).toISOString();
  const rows = await query('SELECT id, queued_at, expires_at, body FROM push_outbox WHERE sent_at IS NULL AND expires_at > ? AND attempts < 5 ORDER BY id LIMIT 5', [at]);
  let sent = 0, failure = null;
  for (const r of rows) {
    if (!(Date.parse(r.expires_at) > clock())) continue;
    try {
      await query('UPDATE push_outbox SET attempts = attempts + 1 WHERE id = ?', [r.id]);
      // A slow database can carry a push past its time: look again just before sending (Codex review, 2026-12-21).
      if (!(Date.parse(r.expires_at) > clock())) continue;
      await post(JSON.parse(r.body));
      sent++;
      const done = new Date(clock()).toISOString();
      log(`quote-relay: sent a push queued at ${r.queued_at}`);
      await query('UPDATE push_outbox SET sent_at = ? WHERE id = ?', [done, r.id]);
      // The Buy watch record times an alert from when it reached the phone service, and counts only those that did.
      await query('UPDATE day_low_alerts SET delivered_at = ? WHERE outbox_id = ? AND delivered_at IS NULL', [done, r.id]).catch((e) => log(`quote-relay: delivery time not noted: ${e.message}`));
    } catch (e) { failure = e; } // one bad push, or a busy database, must not hold up the next
  }
  // Unsent rows stay: the Buy watch record leaves those alerts out.
  if (sent) await query('DELETE FROM push_outbox WHERE sent_at IS NOT NULL AND queued_at < ?', [new Date(now - 7 * DAY).toISOString()]);
  if (failure) throw new Error(`push not sent or not noted as sent: ${failure.message}`);
  return sent;
}

// JSON, not headers: a title may hold characters Node refuses in a header.
const PRIORITY = { min: 1, low: 2, default: 3, high: 4, urgent: 5 };
const poster = (topic) => async ({ title, message, priority, tags, click }) => {
  const res = await fetch('https://ntfy.sh/', { method: 'POST', signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ topic, title, message, priority: PRIORITY[priority] || 3, tags, ...(click ? { click } : {}) }) });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
};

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
  const { d1, d1Batch } = await import('./d1-client.mjs');
  const env = process.env, retry = { retryDelaysMs: [2000, 5000], overloadDelaysMs: [3000, 8000] };
  const post = env.NTFY_TOPIC ? poster(env.NTFY_TOPIC) : async () => { throw new Error('NTFY_TOPIC is not set'); };
  // Side by side: neither may hold up or stop the other.
  const done = await Promise.allSettled([
    runRelay({ fetchJson: fetchJsonLive, write: (s) => d1Batch(env, s, retry) }),
    deliverPushes({ query: (sql, params) => d1(env, sql, params, retry), post })
  ]);
  const failed = done.filter((r) => r.status === 'rejected');
  for (const r of failed) console.error(`quote-relay failed: ${r.reason?.message || r.reason}`);
  process.exit(failed.length ? 1 : 0);
}
