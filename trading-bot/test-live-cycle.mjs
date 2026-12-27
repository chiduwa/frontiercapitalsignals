// Runs the real futures bot processes (src/index.mjs and
// src/protection-cycle.mjs) with DRY_RUN=false against a simulated Binance and
// a real SQL database: entries, fills, stops, a turned signal, a win, a loss
// and the pot after each. Nothing here can reach the network: every request
// not simulated below throws.
//
//   node test-live-cycle.mjs
//
// Not part of the updater's gate (it starts child processes). The simulated
// exchange answers in Binance's documented shapes; it is not Binance.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SELF = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------- the child
if (process.env.FCS_SIM_DIR && !process.argv[1]?.endsWith('test-live-cycle.mjs')) {
  const dir = process.env.FCS_SIM_DIR;
  const db = new DatabaseSync(join(dir, 'd1.sqlite'));
  const path = join(dir, 'exchange.json');
  const load = () => JSON.parse(readFileSync(path, 'utf8'));
  const store = (x) => writeFileSync(path, JSON.stringify(x));
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const no = (code, msg) => json({ code, msg }, 400);

  const runSql = (sql, params = []) => {
    const st = db.prepare(sql);
    return st.columns().length ? st.all(...params) : (st.run(...params), []);
  };
  const midnight = Math.floor(Date.now() / 86_400_000) * 86_400_000;

  const binance = (method, route, q, x) => {
    const sym = q.symbol, pos = x.positions, by = (id) => x.orders.find((o) => o.clientOrderId === id);
    const pnl = (s) => (x.marks[s] - pos[s].entry) * pos[s].amt;
    switch (`${method} ${route}`) {
      case 'GET /fapi/v1/exchangeInfo': return json({ symbols: Object.keys(x.marks).map((s) => ({
        symbol: s, status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', baseAsset: s.slice(0, -4), quoteAsset: 'USDT', marginAsset: 'USDT',
        orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'GTD'], quantityPrecision: 2, pricePrecision: 2,
        filters: [{ filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'MIN_NOTIONAL', notional: x.minNotional[s] || '5' }] })) });
      case 'GET /fapi/v1/klines': return json(Array.from({ length: 32 }, (_, i) => { const t = midnight - (31 - i) * 86_400_000; return [t, '100', '103', '99', '100', '1', t + 86_399_999]; }));
      case 'GET /fapi/v1/premiumIndex': return json({ symbol: sym, markPrice: String(x.marks[sym]), lastFundingRate: '0.0001' });
      case 'GET /fapi/v3/account': {
        const open = Object.keys(pos).reduce((t, s) => t + pnl(s), 0);
        return json({ totalMarginBalance: String(x.wallet + open), availableBalance: String(x.wallet - 100), totalMaintMargin: '2', totalPositionInitialMargin: '100', totalOpenOrderInitialMargin: '0',
          positions: Object.entries(pos).map(([symbol, p]) => ({ symbol, positionSide: 'BOTH', positionAmt: String(p.amt), unrealizedProfit: String(pnl(symbol)), notional: String(p.amt * x.marks[symbol]) })) });
      }
      case 'GET /fapi/v3/positionRisk': return json(Object.entries(pos).filter(([s]) => !sym || s === sym).map(([symbol, p]) => ({ symbol, positionSide: 'BOTH', positionAmt: String(p.amt), entryPrice: String(p.entry), markPrice: String(x.marks[symbol]), liquidationPrice: '1', leverage: String(x.leverage[symbol] || 5) })));
      case 'POST /fapi/v1/marginType':
        if (x.multiAssets) return no(-4168, 'Unable to adjust to isolated-margin mode under the Multi-Assets mode.');
        if (x.marginType[sym] === q.marginType) return no(-4046, 'No need to change margin type.');
        x.marginType[sym] = q.marginType; store(x); return json({ code: 200, msg: 'success' });
      case 'POST /fapi/v1/leverage': x.leverage[sym] = Number(q.leverage); store(x); return json({ symbol: sym, leverage: Number(q.leverage) });
      case 'GET /fapi/v1/openOrders': return json(x.orders.filter((o) => o.status === 'NEW' && (!sym || o.symbol === sym)));
      case 'GET /fapi/v1/order': return by(q.origClientOrderId) ? json(by(q.origClientOrderId)) : no(-2013, 'Order does not exist.');
      case 'POST /fapi/v1/order': {
        if (q.reduceOnly !== 'true' && Number(q.price) * Number(q.quantity) < Number(x.minNotional[sym] || 5)) return no(-4164, "Order's notional must be no smaller than 5.0");
        const o = { symbol: sym, side: q.side, type: q.type, timeInForce: q.timeInForce, origQty: q.quantity, price: q.price, clientOrderId: q.newClientOrderId, goodTillDate: Number(q.goodTillDate),
          orderId: 1000 + x.orders.length, status: 'NEW', executedQty: '0', avgPrice: '0', updateTime: Date.now(),
          margin: x.marginType[sym] || 'CROSSED', leverage: x.leverage[sym] };
        x.orders.push(o); store(x); return json(o);
      }
      case 'DELETE /fapi/v1/order': { const o = x.orders.find((r) => r.symbol === sym && r.status === 'NEW' && (r.clientOrderId === q.origClientOrderId || String(r.orderId) === q.orderId)); if (!o) return no(-2011, 'Unknown order sent.'); o.status = 'CANCELED'; store(x); return json(o); }
      case 'GET /fapi/v1/openAlgoOrders': return json(x.algo.filter((o) => o.algoStatus === 'NEW' && (!sym || o.symbol === sym)));
      case 'GET /fapi/v1/algoOrder': { const o = x.algo.find((r) => r.clientAlgoId === q.clientAlgoId || String(r.algoId) === q.algoId); return o ? json(o) : no(-2013, 'Order does not exist.'); }
      case 'POST /fapi/v1/algoOrder': { const o = { symbol: sym, side: q.side, orderType: q.type, triggerPrice: q.triggerPrice, quantity: q.quantity, reduceOnly: true, closePosition: false, workingType: q.workingType, clientAlgoId: q.clientAlgoId, algoId: 5000 + x.algo.length, algoStatus: 'NEW' }; x.algo.push(o); store(x); return json(o); }
      case 'DELETE /fapi/v1/algoOrder': { const o = x.algo.find((r) => (r.clientAlgoId === q.clientAlgoId || String(r.algoId) === q.algoId) && r.algoStatus === 'NEW'); if (!o) return no(-2011, 'Unknown order sent.'); o.algoStatus = 'CANCELED'; store(x); return json(o); }
      case 'GET /fapi/v1/userTrades': return json(x.fills.filter((f) => f.symbol === sym && (!q.orderId || String(f.orderId) === q.orderId)));
      case 'GET /fapi/v1/income': return json(x.fills.filter((f) => f.symbol === sym).map((f) => ({ symbol: f.symbol, incomeType: 'COMMISSION', income: `-${f.commission}`, asset: 'USDT', time: f.time, tranId: f.id, tradeId: f.id })));
      default: throw new Error(`simulated Binance has no ${method} ${route}`);
    }
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.host === 'api.cloudflare.com') {
      const body = JSON.parse(init.body);
      const list = body.batch || (Array.isArray(body) ? body : [body]);
      return json({ success: true, result: list.map((s) => ({ success: true, results: runSql(s.sql, s.params) })) });
    }
    if (url.host === 'fapi.binance.com') return binance(init.method || 'GET', url.pathname, Object.fromEntries(url.searchParams), load());
    if (url.pathname === '/signals/api/signals') return new Response(readFileSync(join(dir, 'signals.json')));
    if (url.pathname === '/signals/api/scalp') return json({});
    throw new Error(`no network in this test: ${url.host}`);
  };
} else {
  // -------------------------------------------------------------- the test
  const dir = mkdtempSync(join(tmpdir(), 'fcs-sim-'));
  try {
    const db = new DatabaseSync(join(dir, 'd1.sqlite'));
    db.exec(readFileSync(new URL('../signals-worker/scripts/schema.sql', import.meta.url), 'utf8'));
    // schema.sql does not carry every column the migrations added later.
    const migrations = new URL('../signals-worker/migrations/', import.meta.url);
    for (const f of readdirSync(migrations).sort()) {
      for (const [sql] of readFileSync(new URL(f, migrations), 'utf8').matchAll(/^ALTER TABLE trading_bot_\w+ ADD COLUMN [^;]+;/gm)) {
        try { db.exec(sql); } catch (error) { if (!/duplicate column/.test(error.message)) throw error; }
      }
    }
    mkdirSync(join(dir, 'events'));
    const xPath = join(dir, 'exchange.json');
    const x = () => JSON.parse(readFileSync(xPath, 'utf8'));
    const change = (f) => { const v = x(); f(v); writeFileSync(xPath, JSON.stringify(v)); };
    const coins = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF', 'GGG', 'DEL', 'SHO', 'BTC', 'BIG'];
    // A $500 account with the owner's own cross-margin BTC trade in it.
    writeFileSync(xPath, JSON.stringify({ wallet: 500, marks: Object.fromEntries(coins.map((c) => [`${c}USDT`, 100])), minNotional: { BIGUSDT: '100', AAAUSDT: '20' },
      positions: { BTCUSDT: { amt: 5, entry: 100 } }, orders: [], algo: [], fills: [], marginType: {}, leverage: {} }));
    const watchers = () => {
      const now = Date.now(), iso = new Date(now).toISOString();
      writeFileSync(join(dir, 'events', 'state.json'), JSON.stringify({ lastHeartbeat: now, health: { binance: { failingSince: null } } }));
      writeFileSync(join(dir, 'events', `events-${iso.slice(0, 7)}.ndjson`), JSON.stringify({ run_at: iso, kind: 'binance_delist', coins: ['DEL'], release_ms: now - 3_600_000 }) + '\n');
      db.prepare("INSERT OR REPLACE INTO data_health VALUES ('host', ?, 'ok', ?)").run(iso, JSON.stringify({ problems: [] }));
    };
    const signals = (long, short) => {
      const at = new Date(Date.now() - 60_000).toISOString(), marks = x().marks;
      const row = (symbol) => ({ symbol, price: marks[`${symbol}USDT`], dir: 0, abstained: { reason: 'insufficient-evidence' }, conf: { agree: 5, total: 6 }, funding: 0.0001, chg24h: 1,
        dailyMoves: { medianAbsPct: 3, samples: 90 }, analysis: { reference_price: marks[`${symbol}USDT`], analyzed_at: at, data_quality: 'model-ready' } });
      writeFileSync(join(dir, 'signals.json'), JSON.stringify({ generated_at: at, model: 'confluence-v7', crypto: { breakout: long.map(row), breakdown: short.map(row) } }));
    };
    const run = (script, env = {}) => {
      watchers();
      const r = spawnSync(process.execPath, ['--no-warnings', '--import', SELF, fileURLToPath(new URL(`./src/${script}.mjs`, import.meta.url))], { encoding: 'utf8', env: {
        PATH: process.env.PATH, FCS_SIM_DIR: dir, EVENT_DATA_DIR: join(dir, 'events'), TRADING_HALT_FILE: join(dir, 'halt'),
        BINANCE_API_KEY: 'sim', BINANCE_API_SECRET: 'sim', CLOUDFLARE_API_TOKEN: 'sim', CLOUDFLARE_ACCOUNT_ID: 'sim', FCS_D1_DATABASE_ID: 'sim',
        DRY_RUN: 'false', ACTIVE_LIMIT_MODE: 'true', ...env } });
      const log = r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
      const errors = log.filter((l) => /error|critical|failed/i.test(l.event));
      assert.equal(r.status, 0, `${script} exited ${r.status}: ${r.stderr}\n${JSON.stringify(errors)}`);
      return Object.assign(log, { errors, of: (event) => log.filter((l) => l.event === event) });
    };
    // Fill a resting entry, or hit an exit, at `price`.
    const fill = (v, order, side, qty, price, id) => v.fills.push({ id, symbol: order.symbol, orderId: id, side, qty: String(qty), price: String(price), time: Date.now(), marginAsset: 'USDT', commissionAsset: 'USDT', commission: String(qty * price * 0.0005) });
    const enter = (symbol) => change((v) => {
      const o = v.orders.find((r) => r.symbol === symbol && r.status === 'NEW');
      Object.assign(o, { status: 'FILLED', executedQty: o.origQty, avgPrice: o.price, updateTime: Date.now() });
      v.positions[symbol] = { amt: Number(o.origQty) * (o.side === 'BUY' ? 1 : -1), entry: Number(o.price) };
      v.marks[symbol] = Number(o.price);
      fill(v, o, o.side, Number(o.origQty), Number(o.price), o.orderId);
      v.fills.at(-1).realizedPnl = '0';
    });
    // Isolated margin: past the liquidation price the loss stops at the margin.
    const exit = (symbol, mark) => change((v) => {
      const p = v.positions[symbol], id = 9000 + v.fills.length;
      const price = p.amt > 0 ? Math.max(mark, p.entry * (1 - 1 / v.leverage[symbol])) : mark;
      const gain = (price - p.entry) * p.amt;
      fill(v, { symbol }, p.amt > 0 ? 'SELL' : 'BUY', Math.abs(p.amt), price, id);
      v.fills.at(-1).realizedPnl = String(gain);
      v.wallet += gain; v.marks[symbol] = price; delete v.positions[symbol];
      // The exchange cancels nothing: the sibling exit is the bot's to clear.
    });
    const resting = () => x().orders.filter((o) => o.status === 'NEW');
    const margin = (o) => Number(o.origQty) * Number(o.price) / o.leverage;

    // 1. A dry run previews and touches nothing.
    signals(['BTC', 'DEL', 'BIG', 'AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF', 'GGG'], ['SHO']);
    const preview = run('index', { DRY_RUN: 'true' });
    assert.equal(x().orders.length, 0);
    assert.deepEqual(x().marginType, {}, 'a dry run changes no account setting');
    assert.ok(preview.of('dry_run_would_place_limit').length > 0);

    // 2. Live: small isolated orders from a $30 pot inside a $500 account.
    let log = run('index');
    assert.deepEqual(log.errors, []);
    assert.equal(log.of('bot_entry_risk')[0].pot, 30);
    let orders = resting();
    const longs = orders.filter((o) => o.side === 'BUY'), shorts = orders.filter((o) => o.side === 'SELL');
    assert.ok(orders.every((o) => o.margin === 'ISOLATED' && o.leverage === 5));
    assert.ok(orders.every((o) => (o.side === 'BUY' ? Number(o.price) <= 92.5 : Number(o.price) >= 107.5)));
    const sum = (list) => list.reduce((t, o) => t + margin(o), 0);
    assert.ok(sum(longs) <= 7.5 + 1e-9, `longs use $${sum(longs)}`);
    assert.ok(sum(orders) <= 15);
    assert.ok(longs.length >= 3 && shorts.length === 1, `${longs.length} longs, ${shorts.length} shorts`);
    near(margin(orders.find((o) => o.symbol === 'AAAUSDT')), 4, 0.2); // $20 minimum at 5x, above the usual $1.50
    for (const s of ['BTCUSDT', 'DELUSDT', 'BIGUSDT']) assert.ok(!orders.some((o) => o.symbol === s), `${s} must not trade`);
    assert.match(log.of('entry_skipped_pot').find((l) => l.symbol === 'BIGUSDT').reason, /smallest allowed order/);
    assert.equal(x().marginType.BTCUSDT, undefined, "the owner's own trade is untouched");
    const why = db.prepare("SELECT json_extract(evidence_json, '$.vetoedBy') AS v, symbol FROM trading_bot_entry_intents WHERE mode = 'shadow'").all();
    assert.ok(why.some((r) => r.symbol === 'DELUSDT' && r.v === 'delisting') && why.some((r) => r.v === 'one-direction'), JSON.stringify(why));
    const placed = orders.length;

    // 3. Same signals again: nothing is added.
    run('index');
    assert.equal(resting().length, placed);

    // 4. Two fill. The protection pass puts an exact stop and target on each.
    enter('BBBUSDT'); enter('AAAUSDT');
    log = run('protection-cycle');
    assert.deepEqual(log.errors, []);
    for (const s of ['BBBUSDT', 'AAAUSDT']) {
      const algo = x().algo.filter((o) => o.symbol === s && o.algoStatus === 'NEW'), p = x().positions[s];
      const stop = algo.find((o) => o.orderType === 'STOP_MARKET');
      assert.ok(stop && algo.some((o) => o.orderType === 'TAKE_PROFIT_MARKET'), s);
      assert.equal(Number(stop.quantity), p.amt);
      const loss = (p.entry - Number(stop.triggerPrice)) * p.amt;
      assert.ok(loss > 0 && loss <= p.amt * p.entry / 5 * 0.31, `${s} stop risks $${loss}`);
    }

    // 5. One signal turns: its resting order goes. The rest stay.
    const turned = resting().find((o) => o.side === 'BUY').symbol, before = resting().length;
    signals(['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF', 'GGG'].filter((c) => `${c}USDT` !== turned), ['SHO', turned.slice(0, 3)]);
    log = run('index');
    assert.equal(log.of('checker_resting_order_stale')[0]?.symbol, turned);
    run('protection-cycle');
    assert.ok(!resting().some((o) => o.symbol === turned && o.side === 'BUY'));
    assert.ok(resting().length >= before - 1);

    // 6. A win grows the pot by exactly its net result, and the next orders with it.
    exit('AAAUSDT', 104);
    run('protection-cycle'); run('index');
    const booked = () => db.prepare('SELECT COALESCE(SUM(net_pnl), 0) AS n FROM trading_bot_trades').get().n;
    assert.ok(booked() > 0);
    assert.ok(!x().algo.some((o) => o.symbol === 'AAAUSDT' && o.algoStatus === 'NEW'), 'no exit order is left behind');
    log = run('index');
    near(log.of('bot_entry_risk')[0].pot, 30 + booked(), 1e-6);

    // 7. The owner's trade loses $200 and money is moved out. The pot does not notice.
    change((v) => { v.marks.BTCUSDT = 60; v.wallet -= 150; });
    log = run('index');
    near(log.of('bot_entry_risk')[0].pot, 30 + booked(), 1e-6);
    assert.deepEqual(log.of('entries_paused'), []);

    // 8. A 60% crash straight through the stop costs that trade's margin, no more.
    const stake = x().positions.BBBUSDT.amt * x().positions.BBBUSDT.entry / 5, had = booked();
    exit('BBBUSDT', 40);
    run('protection-cycle'); run('index');
    assert.ok(had - booked() > stake * 0.99 && had - booked() < stake * 1.02, `lost ${had - booked()} of a ${stake} stake`);
    // Once losses booked today pass 10% of the pot, nothing new opens.
    db.prepare("INSERT INTO trading_bot_trades (symbol, side, origin, opened_at, closed_at, net_pnl) VALUES ('ZZZUSDT', 'BUY', 'bot', ?, ?, ?)")
      .run(new Date().toISOString(), new Date().toISOString(), -3.2 - booked());
    const count = x().orders.length;
    signals(['CCC', 'DDD', 'EEE', 'FFF', 'GGG'], []);
    log = run('index');
    assert.equal(log.of('entries_paused')[0]?.reason, 'bot_risk', JSON.stringify(log.of('bot_entry_risk')));
    assert.equal(x().orders.length, count);

    // 9. An account that refuses isolated margin gets no order at all.
    db.exec('DELETE FROM trading_bot_trades; DELETE FROM trading_bot_open_orders; DELETE FROM trading_bot_last_closed; DELETE FROM trading_bot_entry_intents');
    change((v) => { v.multiAssets = true; v.orders = []; v.algo = []; v.marginType = {}; });
    log = run('index');
    assert.equal(x().orders.length, 0);
    assert.match(log.of('error_opening_position')[0].error, /Multi-Assets/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trading_bot_open_orders').get().n, 0);

    // 10. The kill switch still beats everything.
    change((v) => { v.multiAssets = false; });
    writeFileSync(join(dir, 'halt'), '');
    log = run('index');
    assert.equal(log.of('entries_paused')[0].reason, 'operator_halt');
    assert.equal(x().orders.length, 0);
    console.log(`LIVE CYCLE OK (simulated exchange): ${placed} entries from $30, stops placed, turned signal cancelled, pot moved only by bot results`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
function near(a, b, tol) { assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`); }
