// Market logger: options maths (delta, smile, constant maturity, max pain), venue/whale/borrow/premia summaries,
// and the fetch-to-files path with one source failing, without network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normCdf, delta, parseInstrument, expiryMetrics, maxPain, constantMaturity, deribitSummary, okxRows, bybitRows, hlRows, venueSummary,
  pickLeaders, whaleSummary, borrowSummary, premiaSummary, runLogger } from './scripts/market-logger.mjs';

const DAY = 86_400_000, YEAR = 365 * DAY;
const NOW = Date.parse('2026-12-03T07:00:00Z');
const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

// a Deribit-style chain for one expiry: strikes 30k-80k, iv(K) in percent
function chain(expiryName, F, ivOf) {
  const rows = [];
  for (let K = 30000; K <= 80000; K += 2000) {
    for (const t of ['C', 'P']) rows.push({ instrument_name: `${expiryName}-${K}-${t}`, mark_iv: ivOf(K, t), underlying_price: F, open_interest: 10, mark_price: 0.01, estimated_delivery_price: F, bid_price: 0.009, ask_price: 0.011, volume_usd: t === 'C' ? 100 : 300 });
  }
  return rows;
}

test('normal cdf and Black delta', () => {
  assert.ok(close(normCdf(0), 0.5, 1e-7));
  assert.ok(close(normCdf(1.959964), 0.975, 1e-6));
  assert.ok(close(normCdf(-1), 1 - normCdf(1), 1e-9));
  const c = delta('C', 100, 100, 0.25, 0.5), p = delta('P', 100, 100, 0.25, 0.5);
  assert.ok(close(c - p, 1, 1e-12));
  assert.ok(c > 0.5 && c < 0.6);   // ATM forward call delta is N(sigma sqrt(T) / 2)
  assert.equal(delta('C', 100, 100, 0, 0.5), null);
});

test('instrument names', () => {
  const o = parseInstrument('BTC-26MAR27-40000-C');
  assert.deepEqual([o.cur, o.strike, o.type, new Date(o.expiry).toISOString()], ['BTC', 40000, 'C', '2027-03-26T08:00:00.000Z']);
  const f = parseInstrument('ETH-5DEC26');
  assert.deepEqual([f.strike, f.type, new Date(f.expiry).toISOString()], [null, null, '2026-12-05T08:00:00.000Z']);
  assert.equal(parseInstrument('BTC-PERPETUAL'), null);
  assert.equal(parseInstrument('BTC-26XYZ27-40000-C'), null);
});

test('smile metrics: flat smile has no skew; richer puts give a negative risk reversal', () => {
  const T = 30 / 365, F = 50000;
  const flat = chain('BTC-2JAN27', F, () => 50).map((r) => ({ type: r.instrument_name.slice(-1), strike: Number(r.instrument_name.split('-')[2]), iv: 0.5, oi: 10, F }));
  const m = expiryMetrics(flat, T);
  assert.ok(close(m.atm, 0.5) && close(m.rr25, 0) && close(m.bf25, 0));
  const skew = flat.map((o) => ({ ...o, iv: 0.5 + 0.3 * Math.max(0, Math.log(F / o.strike)) }));   // puts' wing is richer
  const s = expiryMetrics(skew, T);
  assert.ok(s.rr25 < -0.01, `rr25 ${s.rr25}`);
  assert.ok(s.p25 > s.c25);
  assert.ok(close(s.atm, 0.5, 0.005));
});

test('max pain is the strike with the smallest payout to holders', () => {
  const opts = [{ type: 'C', strike: 100, oi: 5 }, { type: 'P', strike: 100, oi: 1 }, { type: 'P', strike: 120, oi: 10 }];
  // at 100: puts 120 pay 10 x 20 = 200; at 120: calls 100 pay 5 x 20 = 100
  assert.equal(maxPain(opts), 120);
});

test('constant maturity: total variance in time, flagged when extrapolated', () => {
  const e = [{ T: 7 / 365, atm: 0.6, rr25: -0.04, bf25: 0.01 }, { T: 30 / 365, atm: 0.5, rr25: -0.02, bf25: 0.02 }];
  const x = constantMaturity(e, 14 / 365);
  const w = 7 / 23, v = (1 - w) * 0.36 * (7 / 365) + w * 0.25 * (30 / 365);
  assert.ok(close(x.atm, Math.sqrt(v / (14 / 365))));
  assert.ok(close(x.rr25, -0.04 + 0.02 * w));
  assert.equal(x.extrapolated, false);
  assert.equal(constantMaturity(e, 3 / 365).extrapolated, true);
  assert.equal(constantMaturity(e, 30 / 365).atm, 0.5);
  assert.equal(constantMaturity([], 0.1), null);
});

test('deribit summary on a flat 30-day chain, with futures basis and DVOL', () => {
  const exp = Date.UTC(2027, 0, 2, 8), F = 50000;
  const opts = chain('BTC-2JAN27', F, () => 50);
  const futs = [{ instrument_name: 'BTC-2JAN27', mark_price: 50250, estimated_delivery_price: 50000, open_interest: 1e6 }, { instrument_name: 'BTC-PERPETUAL', mark_price: 50010, estimated_delivery_price: 50000 }];
  const d = deribitSummary('BTC', opts, futs, [[NOW - 3600e3, 50, 52, 49, 51.5]], NOW);
  const s = d.summary;
  assert.equal(s.dvol, 51.5);
  assert.ok(close(s.iv30.atm, 50, 1e-6) && close(s.iv30.rr25, 0, 1e-6));
  assert.equal(s.pc_oi, 1);
  assert.deepEqual(s.vol_usd_24h, { calls: 2600, puts: 7800 });
  assert.equal(s.next_expiry.date, '2027-01-02');
  assert.equal(s.basis.length, 1);
  const days = (exp - NOW) / DAY;
  assert.ok(close(s.basis[0].ann, 0.005 * 365 / days, 1e-6));
  assert.equal(d.rows.filter((r) => r.src === 'deribit_opt').length, opts.length);
  assert.ok(d.rows.every((r) => r.cur === 'BTC'));
});

test('venue rows and shares', () => {
  const okx = okxRows([{ instId: 'BTC-USDT-SWAP', oiUsd: '2000' }, { instId: 'BTC-USD-SWAP', oiUsd: '9' }], [{ instId: 'BTC-USDT-SWAP', fundingRate: '0.0001' }], [{ instId: 'BTC-USDT-SWAP', last: '50000', volCcy24h: '10' }]);
  assert.deepEqual(okx, [{ src: 'okx', i: 'BTC-USDT-SWAP', oi_usd: 2000, oi_ccy: null, funding: 0.0001, next_t: null, last: 50000, vol_ccy_24h: 10 }]);
  const by = bybitRows([{ symbol: 'BTCUSDT', openInterest: '1', openInterestValue: '3000', fundingRate: '-0.0001', fundingIntervalHour: '8' }, { symbol: 'BTCUSD' }]);
  assert.equal(by.length, 1);
  const hl = hlRows([{ universe: [{ name: 'BTC' }, { name: 'ETH' }] }, [{ openInterest: '0.1', markPx: '50000', funding: '0.00001' }, { openInterest: '1', markPx: '3000' }]]);
  assert.equal(hl[0].oi_usd, 5000);
  const v = venueSummary(okx, by, hl, { BTC: { oi_usd: 10000 } });
  assert.equal(v.BTC.total_oi_usd, 20000);
  assert.equal(v.BTC.binance_share, 0.5);
  assert.equal(v.XLM.total_oi_usd, null);
});

test('Hyperliquid leaders and their positions', () => {
  const row = (a, value, pnl) => ({ ethAddress: a, accountValue: String(value), windowPerformances: [['month', { pnl: '1' }], ['allTime', { pnl: String(pnl) }]] });
  const rows = [row('0xa', 9e7, 1e5), row('0xb', 5e6, 9e7), row('0xc', 5e5, 9e8)];
  const l = pickLeaders(rows);
  assert.deepEqual(l.map((x) => [x.a, x.tags.join('+')]), [['0xa', 'value+pnl'], ['0xb', 'value+pnl'], ['0xc', 'value']]);   // 0xc is too small for the PnL list
  const st = (pos) => ({ assetPositions: pos.map(([coin, szi, val]) => ({ position: { coin, szi: String(szi), positionValue: String(val), leverage: { value: 5 } } })) });
  const w = whaleSummary([{ leader: l[0], st: st([['BTC', -10, 500000], ['DOGE', 100, 10]]) }, { leader: l[1], st: st([['BTC', 2, 100000]]) }, { leader: l[2], st: null }]);
  assert.equal(w.summary.accounts, 2);
  assert.deepEqual(w.summary.coins.BTC, { n_long: 1, n_short: 1, long_usd: 100000, short_usd: 500000, largest_usd: 500000, largest_side: 'short', net_usd: -400000 });
  assert.equal(w.summary.coins.DOGE, undefined);   // untracked coins count in the totals and rows only
  assert.equal(w.summary.long_usd, 100010);
  assert.equal(w.rows.length, 3);
});

test('borrow rates and premia', () => {
  const b = borrowSummary([{ assetName: 'USDT', specs: [{ vipLevel: '0', dailyInterestRate: '0.0001' }, { vipLevel: '1', dailyInterestRate: '0.00009' }] }, { assetName: 'DOGE', specs: [] }],
    [{ ccy: 'USDT', estRate: '0.035' }], [{ basic: [{ ccy: 'BTC', rate: '0.00001' }] }]);
  assert.deepEqual(b, { binance_vip0_apr: { USDT: 0.0365 }, okx_lending_apr: { USDT: 0.035 }, okx_loan_apr: { BTC: 0.00365 } });
  const p = premiaSummary({ upbit: [{ market: 'KRW-USDT', trade_price: 1400, acc_trade_price_24h: 1e9 }, { market: 'KRW-BTC', trade_price: 1400 * 50000 * 1.01, acc_trade_price_24h: 2e9 }, { market: 'BTC-ETH', trade_price: 0.03 }],
    usdKrw: 1350, binanceSpot: { BTCUSDT: 50000 }, coinbase: { 'BTC-USD': 50100, 'USDT-USD': 1.0 } });
  assert.ok(close(p.kimchi_usdt, 1400 / 1350 - 1));
  assert.ok(close(p.kimchi.BTC.vs_upbit_usdt, 0.01));
  assert.ok(close(p.kimchi.BTC.vs_fx, 1.01 * 1400 / 1350 - 1));
  assert.equal(p.upbit_krw_turnover_24h, 3e9);
  assert.equal(p.upbit_krw_markets, 2);
  assert.ok(close(p.coinbase_premium.BTC, 0.002));
});

test('runLogger: every source logged, one failing source recorded, leaderboard cached for a day', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcs-market-log-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const fetchJson = async (url, body) => {
    calls.push(body ? `${url} ${body.type}` : url);
    if (url.includes('kind=option')) return { result: chain(url.includes('BTC') ? 'BTC-2JAN27' : 'ETH-2JAN27', 50000, () => 50) };
    if (url.includes('kind=future')) return { result: [] };
    if (url.includes('volatility_index')) return { result: { data: [[NOW, 50, 50, 50, 50]] } };
    if (url.includes('okx.com/api/v5/public/open-interest')) return { data: [{ instId: 'BTC-USDT-SWAP', oiUsd: '100' }] };
    if (url.includes('okx.com/api/v5/public/funding-rate')) return { data: [] };
    if (url.includes('okx.com/api/v5/market/tickers')) return { data: [] };
    if (url.includes('api.bybit.com/v5/market/tickers')) throw new Error('HTTP 503');
    if (url.includes('account-ratio') || url.includes('long-short-account-ratio')) return null;
    if (url.includes('hyperliquid.xyz/info') && body?.type === 'metaAndAssetCtxs') return [{ universe: [{ name: 'BTC' }] }, [{ openInterest: '1', markPx: '50000' }]];
    if (url.includes('leaderboard')) return { leaderboardRows: [{ ethAddress: '0xa', accountValue: '9e7', windowPerformances: [] }] };
    if (url.includes('hyperliquid.xyz/info') && body?.type === 'clearinghouseState') return { assetPositions: [{ position: { coin: 'BTC', szi: '-1', positionValue: '50000' } }] };
    if (url.includes('premiumIndex')) return [{ symbol: 'BTCUSDT', markPrice: '50000' }];
    if (url.includes('fapi/v1/openInterest')) return url.includes('BTCUSDT') ? { openInterest: '2' } : null;
    if (url.includes('api/v3/ticker/price')) return [{ symbol: 'BTCUSDT', price: '50000' }];
    if (url.includes('margin/vip/spec')) return { data: [] };
    if (url.includes('lending-rate-summary') || url.includes('interest-rate-loan-quota')) return { data: [] };
    if (url.includes('upbit.com/v1/market/all')) return [{ market: 'KRW-USDT' }, { market: 'KRW-BTC' }];
    if (url.includes('upbit.com/v1/ticker')) return [{ market: 'KRW-USDT', trade_price: 1400, acc_trade_price_24h: 5 }, { market: 'KRW-BTC', trade_price: 70e6, acc_trade_price_24h: 7 }];
    if (url.includes('exchange-rates')) return { data: { rates: { KRW: '1400' } } };
    if (url.includes('api.exchange.coinbase.com')) return { price: url.includes('USDT-USD') ? '1' : '50000' };
    throw new Error(`unexpected ${url}`);
  };
  const r = await runLogger({ fetchJson, dataDir: dir, now: NOW, log: () => {}, pace: 0 });
  assert.deepEqual(Object.keys(r.summary.errors), ['bybit', 'account_ratios', 'borrow']);   // empty answers are not 'ok'
  assert.equal(r.summary.errors.bybit, 'HTTP 503');
  assert.equal(r.summary.errors.account_ratios, 'empty: no usable observations');
  assert.equal(r.summary.observations.account_ratios, 0);
  assert.ok(r.summary.observations.deribit > 0 && r.summary.observations.binance > 0 && r.summary.observations.premia > 0);
  assert.equal(r.summary.venues.BTC.venues_with_oi, 3);
  assert.equal(r.summary.venues.BTC.binance_share_all_four, null);   // a share of three venues is not the market share
  assert.equal(r.summary.deribit.BTC.iv30.atm, 50);
  assert.equal(r.summary.venues.BTC.total_oi_usd, 100 + 50000 + 100000);
  assert.equal(r.summary.hl_whales.coins.BTC.net_usd, -50000);
  assert.equal(r.summary.premia.kimchi.BTC.vs_upbit_usdt, 0);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['hl-leaders.json', 'rows-2026-12-03.ndjson.gz', 'summary-2026-12.ndjson']);
  const lines = gunzipSync(readFileSync(join(dir, 'rows-2026-12-03.ndjson.gz'))).toString().trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].src, 'run');
  assert.ok(lines.some((x) => x.src === 'deribit_opt') && lines.some((x) => x.src === 'hl_pos') && lines.some((x) => x.src === 'upbit'));
  // an hour later: the leaderboard is not fetched again; the gzip file gets a second member that still reads whole
  const before = calls.filter((c) => c.includes('leaderboard')).length;
  await runLogger({ fetchJson, dataDir: dir, now: NOW + 3600e3, log: () => {}, pace: 0 });
  assert.equal(calls.filter((c) => c.includes('leaderboard')).length, before);
  const all = gunzipSync(readFileSync(join(dir, 'rows-2026-12-03.ndjson.gz'))).toString().trim().split('\n').map(JSON.parse);
  assert.equal(all.filter((x) => x.src === 'run').length, 2);
  assert.equal(readFileSync(join(dir, 'summary-2026-12.ndjson'), 'utf8').trim().split('\n').length, 2);
});
