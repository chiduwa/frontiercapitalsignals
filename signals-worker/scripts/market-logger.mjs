// Market logger: an hourly record of public data that cannot be backfilled later.
// Asked 2026-12-03 ("what other useful data/metrics might have been overlooked"), item 2 of the follow-up.
// Each of these sources serves only the present (or a short window), so a study can use them only if
// they were recorded at the time:
//   Deribit options, BTC and ETH: the compact chain, plus ATM implied volatility at 7 and 30 days (constant
//     maturity), the 25-delta risk reversal and butterfly, put/call open interest, max pain of the next and
//     the largest near expiry; DVOL; the dated-futures basis curve.
//   Other venues' perpetuals: OKX, Bybit and Hyperliquid open interest (USD) and funding for every USDT perp,
//     Binance open interest for the tracked coins (venue shares), OKX and Bybit account long/short ratios.
//   Hyperliquid large accounts: top accounts by value and by all-time PnL (leaderboard refreshed daily) and
//     their positions, summed per tracked coin.
//   Borrow rates: Binance margin (VIP 0) and OKX lending/loan rates for stablecoins and tracked coins.
//   Korea and Coinbase premia: Upbit KRW-USDT against USD/KRW, Upbit coin prices against Binance, Upbit's total
//     KRW turnover, and Coinbase BTC-USD and ETH-USD against Binance.
// Writes summary-YYYY-MM.ndjson (one line per run) and rows-YYYY-MM-DD.ndjson.gz (compact rows, one gzip member
// per run) under MARKET_LOG_DIR. Logging only: no pushes, no orders, no D1. Each source fails on its own.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const VERSION = 'market-logger-v1';
export const TRACKED = Object.freeze(['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB']);
export const BORROW_ASSETS = Object.freeze(['USDT', 'USDC', 'BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'HYPE', 'BNB']);
const HOUR = 3_600_000, DAY = 24 * HOUR, YEAR_MS = 365 * DAY;
const LEADERS = { by_value: 100, by_pnl: 50, min_value_for_pnl: 1e6, refresh_ms: DAY, concurrency: 4 };
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const countFinite = (v) => (v == null ? 0 : typeof v === 'number' ? (Number.isFinite(v) ? 1 : 0) : typeof v === 'object' ? Object.values(v).reduce((a, x) => a + countFinite(x), 0) : 0);
export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const iso = (ms) => new Date(ms).toISOString();
const r6 = (v) => (finite(v) ? Math.round(v * 1e6) / 1e6 : null);

// ---------- options maths (Black, forward measure, r = 0: Deribit marks inverse options this way) ----------
export function normCdf(x) {   // Abramowitz-Stegun 7.1.26, |error| < 1.5e-7
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}
export function delta(type, F, K, T, sigma) {
  if (!(F > 0 && K > 0 && T > 0 && sigma > 0)) return null;
  const d1 = (Math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T));
  return type === 'C' ? normCdf(d1) : normCdf(d1) - 1;
}
export function parseInstrument(name) {
  const m = /^([A-Z]+)-(\d{1,2})([A-Z]{3})(\d{2})(?:-([\d.]+)-([CP]))?$/.exec(name || '');
  if (!m || !(m[3] in MONTHS)) return null;
  const expiry = Date.UTC(2000 + Number(m[4]), MONTHS[m[3]], Number(m[2]), 8);   // Deribit settles at 08:00 UTC
  return { cur: m[1], expiry, strike: m[5] ? Number(m[5]) : null, type: m[6] || null };
}
const median = (xs) => { const s = xs.filter(finite).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
function interpAt(points, x0) {   // points [{x, y}] sorted by x; linear, no extrapolation
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if ((a.x - x0) * (b.x - x0) <= 0) return a.x === b.x ? (a.y + b.y) / 2 : a.y + (b.y - a.y) * (x0 - a.x) / (b.x - a.x);
  }
  return null;
}

// One expiry's smile metrics. opts: [{type, strike, iv (decimal), oi, F}]
export function expiryMetrics(opts, T) {
  const F = median(opts.map((o) => o.F));
  if (!finite(F) || !(T > 0)) return null;
  const withIv = opts.filter((o) => finite(o.iv) && o.iv > 0 && o.strike > 0);
  const otm = withIv.filter((o) => (o.strike >= F ? o.type === 'C' : o.type === 'P')).map((o) => ({ x: Math.log(o.strike / F), y: o.iv })).sort((a, b) => a.x - b.x);
  const atm = interpAt(otm, 0);
  const calls = withIv.filter((o) => o.type === 'C').map((o) => ({ x: delta('C', F, o.strike, T, o.iv), y: o.iv })).filter((p) => finite(p.x)).sort((a, b) => a.x - b.x);
  const puts = withIv.filter((o) => o.type === 'P').map((o) => ({ x: delta('P', F, o.strike, T, o.iv), y: o.iv })).filter((p) => finite(p.x)).sort((a, b) => a.x - b.x);
  const c25 = interpAt(calls, 0.25), p25 = interpAt(puts, -0.25);
  const oiC = opts.filter((o) => o.type === 'C').reduce((a, o) => a + (o.oi || 0), 0), oiP = opts.filter((o) => o.type === 'P').reduce((a, o) => a + (o.oi || 0), 0);
  return { F, T, atm, c25, p25, rr25: finite(c25) && finite(p25) ? c25 - p25 : null, bf25: finite(c25) && finite(p25) && finite(atm) ? (c25 + p25) / 2 - atm : null, oi_calls: oiC, oi_puts: oiP };
}

// Strike at which option holders' total payout at expiry is smallest. opts: [{type, strike, oi}]
export function maxPain(opts) {
  const strikes = [...new Set(opts.map((o) => o.strike).filter((k) => k > 0))].sort((a, b) => a - b);
  let best = null, bestPay = Infinity;
  for (const S of strikes) {
    let pay = 0;
    for (const o of opts) pay += (o.oi || 0) * (o.type === 'C' ? Math.max(0, S - o.strike) : Math.max(0, o.strike - S));
    if (pay < bestPay - 1e-9) { bestPay = pay; best = S; }
  }
  return best;
}

// Constant-maturity reading at tau (years): total variance for ATM, linear in time for skew; flags extrapolation.
export function constantMaturity(exps, tau) {
  const e = exps.filter((x) => x && finite(x.T) && x.T > 0.5 / 365 && finite(x.atm)).sort((a, b) => a.T - b.T);
  if (!e.length) return null;
  const lin = (a, b, w, k) => (finite(a[k]) && finite(b[k]) ? a[k] + (b[k] - a[k]) * w : null);
  if (tau <= e[0].T) return { atm: e[0].atm, rr25: e[0].rr25, bf25: e[0].bf25, extrapolated: tau < e[0].T };
  if (tau >= e.at(-1).T) return { atm: e.at(-1).atm, rr25: e.at(-1).rr25, bf25: e.at(-1).bf25, extrapolated: tau > e.at(-1).T };
  const j = e.findIndex((x) => x.T >= tau), a = e[j - 1], b = e[j], w = (tau - a.T) / (b.T - a.T);
  const v = (1 - w) * a.atm * a.atm * a.T + w * b.atm * b.atm * b.T;
  return { atm: Math.sqrt(v / tau), rr25: lin(a, b, w, 'rr25'), bf25: lin(a, b, w, 'bf25'), extrapolated: false };
}

export function deribitSummary(cur, optionRows, futureRows, dvolRows, now) {
  const byExp = new Map(), rows = [];
  let volC = 0, volP = 0, oiUsd = 0;
  for (const r of Array.isArray(optionRows) ? optionRows : []) {
    const p = parseInstrument(r?.instrument_name);
    if (!p || !p.type || p.expiry <= now) continue;
    const o = { type: p.type, strike: p.strike, iv: num(r.mark_iv) != null ? num(r.mark_iv) / 100 : null, oi: num(r.open_interest) || 0, F: num(r.underlying_price) };
    if (!byExp.has(p.expiry)) byExp.set(p.expiry, []);
    byExp.get(p.expiry).push(o);
    const v = num(r.volume_usd) || 0;
    if (p.type === 'C') volC += v; else volP += v;
    oiUsd += o.oi * (num(r.estimated_delivery_price) || 0);
    rows.push({ src: 'deribit_opt', i: r.instrument_name, iv: num(r.mark_iv), m: num(r.mark_price), oi: o.oi, u: o.F, b: num(r.bid_price), a: num(r.ask_price), v });
  }
  const exps = [...byExp.entries()].sort((a, b) => a[0] - b[0]).map(([t, opts]) => ({ expiry: t, opts, ...expiryMetrics(opts, (t - now) / YEAR_MS) }));
  const near = exps.find((x) => x.expiry - now > HOUR);
  const big = exps.filter((x) => x.expiry - now <= 40 * DAY).sort((a, b) => (b.oi_calls + b.oi_puts) - (a.oi_calls + a.oi_puts))[0];
  const oiC = exps.reduce((a, x) => a + (x.oi_calls || 0), 0), oiP = exps.reduce((a, x) => a + (x.oi_puts || 0), 0);
  const pct = (v) => (finite(v) ? r6(100 * v) : null);
  const cm = (days) => { const x = constantMaturity(exps, days / 365); return x ? { atm: pct(x.atm), rr25: pct(x.rr25), bf25: pct(x.bf25), extrapolated: x.extrapolated } : null; };
  const expRow = (x) => (x ? { date: iso(x.expiry).slice(0, 10), max_pain: maxPain(x.opts), oi: r6(x.oi_calls + x.oi_puts), pc_oi: x.oi_calls ? r6(x.oi_puts / x.oi_calls) : null, F: r6(x.F), atm: pct(x.atm) } : null);
  const basis = [];
  for (const r of Array.isArray(futureRows) ? futureRows : []) {
    const p = parseInstrument(r?.instrument_name), mark = num(r?.mark_price), idx = num(r?.estimated_delivery_price);
    if (!p || p.strike != null || !(mark > 0 && idx > 0) || p.expiry <= now) continue;
    const days = (p.expiry - now) / DAY;
    basis.push({ exp: iso(p.expiry).slice(0, 10), days: r6(days), basis: r6(mark / idx - 1), ann: days >= 7 ? r6((mark / idx - 1) * 365 / days) : null });
    rows.push({ src: 'deribit_fut', i: r.instrument_name, m: mark, idx, oi: num(r.open_interest) });
  }
  basis.sort((a, b) => a.days - b.days);
  const dv = Array.isArray(dvolRows) && dvolRows.length ? dvolRows.at(-1) : null;
  return {
    summary: { dvol: dv ? num(dv[4]) : null, dvol_t: dv ? iso(dv[0]) : null, iv7: cm(7), iv30: cm(30), pc_oi: oiC ? r6(oiP / oiC) : null, oi_coin: r6(oiC + oiP), oi_usd: Math.round(oiUsd),
      vol_usd_24h: { calls: Math.round(volC), puts: Math.round(volP) }, next_expiry: expRow(near), big_expiry: expRow(big), expiries: exps.length, basis },
    rows: rows.map((x) => ({ ...x, cur }))
  };
}

// ---------- other venues ----------
export function okxRows(oiData, fundData, tickData) {
  const out = new Map(), get = (id) => { if (!out.has(id)) out.set(id, { src: 'okx', i: id }); return out.get(id); };
  for (const r of oiData || []) if (/-USDT-SWAP$/.test(r?.instId)) Object.assign(get(r.instId), { oi_usd: num(r.oiUsd), oi_ccy: num(r.oiCcy) });
  for (const r of fundData || []) if (/-USDT-SWAP$/.test(r?.instId)) Object.assign(get(r.instId), { funding: num(r.fundingRate), next_t: num(r.fundingTime) });
  for (const r of tickData || []) if (/-USDT-SWAP$/.test(r?.instId)) Object.assign(get(r.instId), { last: num(r.last), vol_ccy_24h: num(r.volCcy24h) });
  return [...out.values()];
}
export function bybitRows(list) {
  return (list || []).filter((r) => /USDT$/.test(r?.symbol)).map((r) => ({ src: 'bybit', i: r.symbol, oi: num(r.openInterest), oi_usd: num(r.openInterestValue), funding: num(r.fundingRate),
    fh: num(r.fundingIntervalHour), mark: num(r.markPrice), index: num(r.indexPrice), turnover_24h: num(r.turnover24h) }));
}
export function hlRows(meta) {
  const [m, ctxs] = Array.isArray(meta) ? meta : [];
  const uni = m?.universe || [];
  return uni.map((u, k) => {
    const c = ctxs?.[k] || {}, oi = num(c.openInterest), mark = num(c.markPx);
    return { src: 'hl', i: u.name, oi, oi_usd: finite(oi) && finite(mark) ? oi * mark : null, funding_1h: num(c.funding), premium: num(c.premium), mark, oracle: num(c.oraclePx), ntl_vlm_24h: num(c.dayNtlVlm) };
  });
}

// Per tracked coin: OI (USD) and funding on each venue, and Binance's share of the four-venue total.
export function venueSummary(okx, bybit, hl, binance) {
  const out = {};
  for (const c of TRACKED) {
    const o = okx.find((r) => r.i === `${c}-USDT-SWAP`), b = bybit.find((r) => r.i === `${c}USDT`), h = hl.find((r) => r.i === c), n = binance[c];
    const parts = [n?.oi_usd, o?.oi_usd, b?.oi_usd, h?.oi_usd].filter(finite);
    const total = parts.reduce((a, v) => a + v, 0);
    out[c] = { binance: n || null, okx: o ? { oi_usd: o.oi_usd, funding: o.funding } : null, bybit: b ? { oi_usd: b.oi_usd, funding: b.funding, fh: b.fh } : null,
      hl: h ? { oi_usd: h.oi_usd, funding_1h: h.funding_1h, premium: h.premium } : null, total_oi_usd: parts.length ? Math.round(total) : null,
      venues_with_oi: parts.length, binance_share_all_four: parts.length === 4 && finite(n?.oi_usd) && total > 0 ? r6(n.oi_usd / total) : null,
      binance_share: finite(n?.oi_usd) && total > 0 ? r6(n.oi_usd / total) : null };
  }
  return out;
}

// ---------- Hyperliquid large accounts ----------
export function pickLeaders(rows) {
  const val = (r) => num(r?.accountValue) || 0;
  const perf = (r, w) => num((r?.windowPerformances || []).find((x) => x[0] === w)?.[1]?.pnl) || 0;
  const byValue = [...rows].sort((a, b) => val(b) - val(a)).slice(0, LEADERS.by_value);
  const byPnl = rows.filter((r) => val(r) >= LEADERS.min_value_for_pnl).sort((a, b) => perf(b, 'allTime') - perf(a, 'allTime')).slice(0, LEADERS.by_pnl);
  const seen = new Map();
  for (const [r, tag] of [...byValue.map((r) => [r, 'value']), ...byPnl.map((r) => [r, 'pnl'])]) {
    const a = r.ethAddress;
    if (!a) continue;
    if (seen.has(a)) { seen.get(a).tags.push(tag); continue; }
    seen.set(a, { a, value: val(r), pnl_all: perf(r, 'allTime'), pnl_month: perf(r, 'month'), tags: [tag] });
  }
  return [...seen.values()];
}
export function whaleSummary(states) {
  const coins = {}, rows = [];
  let long = 0, short = 0, accounts = 0;
  for (const { leader, st } of states) {
    if (!st) continue;
    accounts++;
    for (const ap of st.assetPositions || []) {
      const p = ap?.position, szi = num(p?.szi), val = num(p?.positionValue);
      if (!p || !finite(szi) || szi === 0 || !finite(val)) continue;
      const side = szi > 0 ? 1 : -1;
      if (side > 0) long += val; else short += val;
      rows.push({ src: 'hl_pos', a: leader.a, tags: leader.tags.join('+'), coin: p.coin, szi, val, entry: num(p.entryPx), liq: num(p.liquidationPx), lev: num(p.leverage?.value), upnl: num(p.unrealizedPnl) });
      if (!TRACKED.includes(p.coin)) continue;
      const c = coins[p.coin] || (coins[p.coin] = { n_long: 0, n_short: 0, long_usd: 0, short_usd: 0, largest_usd: 0, largest_side: null });
      if (side > 0) { c.n_long++; c.long_usd += val; } else { c.n_short++; c.short_usd += val; }
      if (val > c.largest_usd) { c.largest_usd = val; c.largest_side = side > 0 ? 'long' : 'short'; }
    }
  }
  for (const c of Object.values(coins)) { c.long_usd = Math.round(c.long_usd); c.short_usd = Math.round(c.short_usd); c.net_usd = c.long_usd - c.short_usd; c.largest_usd = Math.round(c.largest_usd); }
  return { summary: { accounts, long_usd: Math.round(long), short_usd: Math.round(short), coins }, rows };
}

// ---------- borrow rates and premia ----------
export function borrowSummary(binanceSpec, okxLending, okxQuota) {
  const out = { binance_vip0_apr: {}, okx_lending_apr: {}, okx_loan_apr: {} };
  for (const a of binanceSpec || []) {
    if (!BORROW_ASSETS.includes(a?.assetName)) continue;
    const v0 = (a.specs || []).find((s) => String(s.vipLevel) === '0');
    const d = num(v0?.dailyInterestRate);
    if (finite(d)) out.binance_vip0_apr[a.assetName] = r6(d * 365);
  }
  for (const r of okxLending || []) if (BORROW_ASSETS.includes(r?.ccy)) out.okx_lending_apr[r.ccy] = r6(num(r.estRate));
  for (const r of okxQuota?.[0]?.basic || []) if (BORROW_ASSETS.includes(r?.ccy)) out.okx_loan_apr[r.ccy] = r6(num(r.rate) * 365);
  return out;
}
export function premiaSummary({ upbit, usdKrw, binanceSpot, coinbase }) {
  const up = new Map((upbit || []).map((t) => [t.market, t]));
  const krwUsdt = num(up.get('KRW-USDT')?.trade_price);
  const coins = {};
  for (const c of TRACKED) {
    const k = num(up.get(`KRW-${c}`)?.trade_price), b = binanceSpot[`${c}USDT`];
    if (!finite(k) || !finite(b)) continue;
    coins[c] = { vs_upbit_usdt: finite(krwUsdt) ? r6(k / (b * krwUsdt) - 1) : null, vs_fx: finite(usdKrw) ? r6(k / (b * usdKrw) - 1) : null };
  }
  const krwTurnover = (upbit || []).filter((t) => /^KRW-/.test(t.market)).reduce((a, t) => a + (num(t.acc_trade_price_24h) || 0), 0);
  const cb = {};
  for (const c of ['BTC', 'ETH']) {
    const usd = num(coinbase?.[`${c}-USD`]), usdt = num(coinbase?.['USDT-USD']), bn = binanceSpot[`${c}USDT`];
    if (finite(usd) && finite(usdt) && finite(bn)) cb[c] = r6(usd / (bn * usdt) - 1);
  }
  return { usdt_krw_upbit: krwUsdt, usd_krw_fx: usdKrw, kimchi_usdt: finite(krwUsdt) && finite(usdKrw) ? r6(krwUsdt / usdKrw - 1) : null, kimchi: coins,
    upbit_krw_turnover_24h: Math.round(krwTurnover), upbit_krw_markets: (upbit || []).filter((t) => /^KRW-/.test(t.market)).length, coinbase_premium: cb };
}

// ---------- run ----------
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runLogger({ fetchJson, dataDir, now = Date.now(), log = console.log, pace = 400 }) {
  mkdirSync(dataDir, { recursive: true });
  const t0 = Date.now(), errors = {}, timings = {}, summary = { run_at: iso(now), version: VERSION }, rows = [];
  // A source counts as ok only if it produced usable observations: new rows, or finite numbers in what `usable` returns.
  // An empty answer of the right type is logged as 'empty', not ok (Codex E028 review).
  const observations = {};
  const step = async (name, fn, usable = null) => {
    const s = Date.now(), r0 = rows.length;
    try {
      await fn();
      const n = rows.length - r0 + countFinite(usable ? usable() : null);
      observations[name] = n;
      if (n === 0) errors[name] = 'empty: no usable observations';
    } catch (e) { errors[name] = String(e?.message || e).slice(0, 160); observations[name] = 0; }
    timings[name] = Date.now() - s;
  };
  const need = (v, what) => { if (v == null) throw new Error(`${what}: no data`); return v; };

  await step('deribit', async () => {
    summary.deribit = {};
    for (const cur of ['BTC', 'ETH']) {
      const opt = need(await fetchJson(`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${cur}&kind=option`), `${cur} options`);
      const fut = await fetchJson(`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${cur}&kind=future`);
      const dv = await fetchJson(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${cur}&start_timestamp=${now - 3 * HOUR}&end_timestamp=${now}&resolution=3600`);
      const d = deribitSummary(cur, opt.result, fut?.result, dv?.result?.data, now);
      summary.deribit[cur] = d.summary; rows.push(...d.rows);
    }
  });

  let okx = [], bybit = [], hl = [];
  const binance = {}, binanceSpot = {};
  await step('okx', async () => {
    const oi = need(await fetchJson('https://www.okx.com/api/v5/public/open-interest?instType=SWAP'), 'okx oi');
    const fu = await fetchJson('https://www.okx.com/api/v5/public/funding-rate?instId=ANY');
    const tk = await fetchJson('https://www.okx.com/api/v5/market/tickers?instType=SWAP');
    okx = okxRows(oi.data, fu?.data, tk?.data); rows.push(...okx);
  });
  await step('bybit', async () => {
    const t = need(await fetchJson('https://api.bybit.com/v5/market/tickers?category=linear'), 'bybit tickers');
    bybit = bybitRows(t?.result?.list); rows.push(...bybit);
  });
  await step('hyperliquid', async () => {
    hl = hlRows(need(await fetchJson('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs' }), 'hl meta')); rows.push(...hl);
  });
  await step('binance', async () => {
    const prem = need(await fetchJson('https://fapi.binance.com/fapi/v1/premiumIndex'), 'binance premiumIndex');
    const mark = new Map(prem.map((x) => [x.symbol, num(x.markPrice)]));
    await pool(TRACKED, 4, async (c) => {
      const r = await fetchJson(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${c}USDT`);
      const oi = num(r?.openInterest), m = mark.get(`${c}USDT`);
      if (finite(oi) && finite(m)) binance[c] = { oi_usd: Math.round(oi * m) };
    });
    const spot = await fetchJson('https://api.binance.com/api/v3/ticker/price');
    for (const x of Array.isArray(spot) ? spot : []) if (/USDT$/.test(x.symbol)) binanceSpot[x.symbol] = num(x.price);
  }, () => ({ binance, spot: binanceSpot }));
  summary.venues = venueSummary(okx, bybit, hl, binance);

  await step('account_ratios', async () => {
    summary.account_ratios = {};
    for (const c of TRACKED) {
      const b = await fetchJson(`https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=${c}USDT&period=1h&limit=1`);
      const br = b?.result?.list?.[0];
      await sleep(pace);
      const o = await fetchJson(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${c}&period=1H`);
      const or = Array.isArray(o?.data) ? o.data[0] : null;
      summary.account_ratios[c] = { bybit: br && num(br.sellRatio) > 0 ? r6(num(br.buyRatio) / num(br.sellRatio)) : null, okx: or ? num(or[1]) : null };
      await sleep(pace);
    }
  }, () => summary.account_ratios);

  await step('hl_whales', async () => {
    const p = join(dataDir, 'hl-leaders.json');
    let cache = null;
    if (existsSync(p)) { try { cache = JSON.parse(readFileSync(p, 'utf8')); } catch { cache = null; } }
    if (!cache || !(now - cache.fetched_at < LEADERS.refresh_ms) || !cache.leaders?.length) {
      const lb = need(await fetchJson('https://stats-data.hyperliquid.xyz/Mainnet/leaderboard', null, 90_000), 'hl leaderboard');
      cache = { fetched_at: now, leaders: pickLeaders(lb.leaderboardRows || []) };
      writeFileSync(`${p}.tmp`, JSON.stringify(cache)); renameSync(`${p}.tmp`, p);
    }
    const states = await pool(cache.leaders, LEADERS.concurrency, async (leader) => {
      try { return { leader, st: await fetchJson('https://api.hyperliquid.xyz/info', { type: 'clearinghouseState', user: leader.a }) }; } catch { return { leader, st: null }; }
    });
    const w = whaleSummary(states);
    summary.hl_whales = { ...w.summary, leaders: cache.leaders.length, leaders_fetched_at: iso(cache.fetched_at) };
    rows.push(...w.rows);
  });

  await step('borrow', async () => {
    const bn = await fetchJson('https://www.binance.com/bapi/margin/v1/public/margin/vip/spec/list-all');
    const ol = await fetchJson('https://www.okx.com/api/v5/finance/savings/lending-rate-summary');
    const oq = await fetchJson('https://www.okx.com/api/v5/public/interest-rate-loan-quota');
    if (!bn && !ol && !oq) throw new Error('no borrow source answered');
    summary.borrow = borrowSummary(bn?.data, ol?.data, oq?.data);
  }, () => summary.borrow);

  await step('premia', async () => {
    const mk = need(await fetchJson('https://api.upbit.com/v1/market/all?isDetails=false'), 'upbit markets');
    const krw = mk.map((m) => m.market).filter((m) => /^KRW-/.test(m));
    const tick = [];
    for (let i = 0; i < krw.length; i += 100) {
      const t = await fetchJson(`https://api.upbit.com/v1/ticker?markets=${krw.slice(i, i + 100).join(',')}`);
      if (Array.isArray(t)) tick.push(...t);
      await sleep(pace);
    }
    const fx = await fetchJson('https://api.coinbase.com/v2/exchange-rates?currency=USD');
    const coinbase = {};
    for (const pr of ['BTC-USD', 'ETH-USD', 'USDT-USD']) coinbase[pr] = num((await fetchJson(`https://api.exchange.coinbase.com/products/${pr}/ticker`))?.price);
    summary.premia = premiaSummary({ upbit: tick, usdKrw: num(fx?.data?.rates?.KRW), binanceSpot, coinbase });
    rows.push(...tick.map((t) => ({ src: 'upbit', i: t.market, p: num(t.trade_price), turnover_24h: num(t.acc_trade_price_24h) })));
  }, () => {
    const p = summary.premia;
    return [p.usdt_krw_upbit, p.usd_krw_fx, p.kimchi_usdt, p.kimchi, p.coinbase_premium];
  });

  summary.errors = errors; summary.observations = observations; summary.ms = timings; summary.total_ms = Date.now() - t0; summary.rows = rows.length;
  appendFileSync(join(dataDir, `summary-${iso(now).slice(0, 7)}.ndjson`), JSON.stringify(summary) + '\n');
  const body = [JSON.stringify({ src: 'run', run_at: iso(now), version: VERSION }), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n';
  appendFileSync(join(dataDir, `rows-${iso(now).slice(0, 10)}.ndjson.gz`), gzipSync(body));
  const nErr = Object.keys(errors).length;
  log(`market-logger ${iso(now)}: ${rows.length} rows, ${Object.keys(timings).length - nErr}/${Object.keys(timings).length} sources ok, ${summary.total_ms} ms${nErr ? `, errors: ${Object.entries(errors).map(([k, v]) => `${k} ${v}`).join('; ')}` : ''}`);
  return { summary, rows };
}

async function fetchJsonLive(url, body = null, timeoutMs = 20_000, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'User-Agent': 'fcs-market-logger/1' }, signal: ctrl.signal }
        : { headers: { 'User-Agent': 'fcs-market-logger/1' }, signal: ctrl.signal });
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1000 * (i + 1));
    } finally { clearTimeout(t); }
  }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  runLogger({ fetchJson: fetchJsonLive, dataDir: process.env.MARKET_LOG_DIR || '/var/lib/fcs-market-log' })
    .then((r) => process.exit(Object.keys(r.summary.errors).length >= 6 ? 1 : 0))
    .catch((e) => { console.error(`market-logger failed: ${e?.stack || e}`); process.exit(1); });
}
