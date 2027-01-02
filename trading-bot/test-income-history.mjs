// The income ledger read behind two things: the flush executor's daily loss
// backstop (whole account, 24 h) and the recorded result of a closed trade
// (one symbol, since entry). Simulated exchange only, no live calls.
//
// Binance documents a `page` parameter on /fapi/v1/income but did not honour it
// when checked live on 2027-01-01: pages 1 and 2 of one window were the same
// 1,000 rows. The simulator does the same, so a reader that pages can never
// finish a window holding 1,000 rows or more.
import assert from 'node:assert/strict';
for (const key of ['BINANCE_API_KEY', 'BINANCE_API_SECRET', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'FCS_D1_DATABASE_ID']) process.env[key] ??= 'test';
const { getIncomeSince } = await import('./src/binance.mjs');
const { readDailyUsage } = await import('./src/flush-executor.mjs');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const realFetch = globalThis.fetch;

function exchange(ledger, { failOnRequest = null } = {}) {
  const requests = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
    if (url.pathname === '/fapi/v3/account') return reply({ totalWalletBalance: '500' });
    if (url.host === 'api.cloudflare.com') return reply({ success: true, errors: [], result: [{ success: true, results: [{ n: 2 }] }] });
    if (url.pathname !== '/fapi/v1/income') throw new Error(`unexpected request to ${url.pathname}`);
    const q = Object.fromEntries(url.searchParams);
    requests.push(q);
    if (requests.length === failOnRequest) return reply({ code: -1003, msg: 'Too many requests.' }, 429);
    return reply(ledger
      .filter((r) => (!q.symbol || r.symbol === q.symbol) && r.time >= Number(q.startTime) && r.time <= Number(q.endTime))
      .sort((a, b) => a.time - b.time)
      .slice(0, Number(q.limit)));
  };
  return requests;
}
const rows = (n, { from = T0, span = DAY, symbol = 'XLMUSDT', type = 'COMMISSION', income = '-0.25', firstId = 1 } = {}) =>
  Array.from({ length: n }, (_, i) => ({ symbol, incomeType: type, income, asset: 'USDT',
    time: from + Math.floor((i * (span - 1)) / Math.max(1, n - 1)), tranId: firstId + i, tradeId: String(firstId + i) }));

try {
  // Quiet window: one request, as before.
  let sent = exchange(rows(400));
  let got = await getIncomeSince(null, T0, T0 + DAY - 1);
  assert.equal(got.rows, 400);
  assert.equal(sent.length, 1, 'a window under the limit costs one request');
  assert.equal('symbol' in sent[0], false, 'a whole-account read sends no symbol');

  // Busy window: every row exactly once, and few requests (each weighs 30
  // against a per-minute budget shared with order and protection calls).
  sent = exchange([...rows(2000), ...rows(500, { type: 'REALIZED_PNL', income: '2', firstId: 9000 }), ...rows(30, { type: 'FUNDING_FEE', income: '-1', firstId: 20000 })]);
  got = await getIncomeSince(null, T0, T0 + DAY - 1);
  assert.equal(got.rows, 2530);
  assert.deepEqual([got.commission, got.realizedPnl, got.fundingFee, got.netPnl], [-500, 1000, -30, 470]);
  assert.ok(sent.length <= 10, `a 2,530-row day took ${sent.length} requests`);

  // Exactly at the limit is indistinguishable from truncated, so it is split.
  exchange(rows(1000));
  assert.equal((await getIncomeSince(null, T0, T0 + DAY - 1)).rows, 1000);

  // One coin, a long hold over several 7-day windows, with other coins' rows
  // in the same ledger.
  sent = exchange([...rows(3200, { span: 16 * DAY }), ...rows(400, { span: 16 * DAY, symbol: 'BTCUSDT', income: '-9', firstId: 50000 })]);
  got = await getIncomeSince('XLMUSDT', T0, T0 + 16 * DAY - 1);
  assert.deepEqual([got.rows, got.commission], [3200, -800]);
  assert.ok(sent.every((q) => q.symbol === 'XLMUSDT' && Number(q.endTime) - Number(q.startTime) < 7 * DAY));

  // Rows on both sides of a split point are neither lost nor counted twice.
  const mid = Math.floor((T0 + T0 + DAY - 1) / 2);
  exchange([...rows(999), ...rows(3, { from: mid - 1, span: 3, firstId: 70000 })]);
  assert.equal((await getIncomeSince(null, T0, T0 + DAY - 1)).rows, 1002);

  // A total that cannot be proven complete must fail, never come back short.
  sent = exchange(rows(1200, { span: 1 }));
  await assert.rejects(getIncomeSince(null, T0, T0 + DAY - 1), /could not be proven complete/);
  assert.ok(sent.length < 60, `an unsplittable burst took ${sent.length} requests`);
  exchange(rows(2500), { failOnRequest: 3 });
  await assert.rejects(getIncomeSince(null, T0, T0 + DAY - 1), /HTTP 429/);

  // The caller that matters: on a busy day the daily loss backstop sees the
  // real loss instead of an unreadable one.
  const now = T0 + DAY;
  exchange(rows(1500, { from: now - DAY + 1, type: 'REALIZED_PNL', income: '-0.1' }));
  const usage = await readDailyUsage({}, now);
  assert.equal(Math.round(usage.netPnlLast24h * 100) / 100, -150);
  assert.deepEqual([usage.walletBalance, usage.submittedLast24h], [500, 2]);
} finally {
  globalThis.fetch = realFetch;
}
console.log('INCOME HISTORY OK');
