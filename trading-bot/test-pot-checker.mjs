// The $30 pot and the checker (owner decisions 2026-12-27). Runs inside
// test.mjs, which is the updater's gate, and on its own. No exchange, no D1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
for (const k of ['BINANCE_API_KEY', 'BINANCE_API_SECRET', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'FCS_D1_DATABASE_ID']) process.env[k] ||= 'test';
const { config, parseBankroll, parseBankrollSince } = await import('./src/config.mjs');
const { planPotOrder, potCapitalIssue, botOpenPositions } = await import('./src/pot.mjs');
const { assessBotEntryRisk } = await import('./src/bot-risk.mjs');
const { loadBotLossSummary } = await import('./src/state.mjs');
const { decideEntries } = await import('./src/strategy.mjs');
const { TOURNAMENT_SOURCE } = await import('./src/contract.mjs');
const {
  CHECKER, readEventFacts, readHealthFacts, dataFault, checkCandidate, staleEntry, signalsUsable
} = await import('./src/checker.mjs');

const saved = { ...config };
Object.assign(config, { bankrollUsd: 30, checkerMode: 'live', activeLimitMode: false });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
try {
  // ---- the setting ----
  assert.equal(parseBankroll(undefined), 30, 'unset is $30, never the account');
  assert.equal(parseBankroll(''), 30);
  assert.equal(parseBankroll('60'), 60);
  assert.equal(parseBankroll('off'), null);
  for (const bad of ['0', '-5', '$30', 'none', 'OFF', 'Infinity']) assert.throws(() => parseBankroll(bad), /BOT_BANKROLL_USD/, bad);
  assert.equal(parseBankrollSince(''), null);
  assert.throws(() => parseBankrollSince('yesterday-ish'), /BOT_BANKROLL_SINCE/);

  // ---- the pot follows the bot's results and nothing else ----
  const account = (over = {}) => ({ totalMarginBalance: '500', totalMaintMargin: '0', availableBalance: '400', positions: [], ...over });
  const summary = (netPnl, peakNetPnl = Math.max(0, netPnl), dailyNetPnl = 0) => ({ netPnl, peakNetPnl, dailyNetPnl, incomplete: 0 });
  const none = { openOrders: {} };
  const pot = (s, a = account(), state = none) => assessBotEntryRisk(s, a, state, 30);
  assert.equal(pot(summary(0)).pot, 30, 'a $500 account still means a $30 pot');
  assert.equal(pot(summary(30)).pot, 60, 'doubled: it uses 60');
  assert.equal(pot(summary(-3, 0, 0)).pot, 27);
  assert.equal(pot(summary(0), account({ totalMarginBalance: '5000' })).pot, 30, 'a deposit does not change it');
  assert.equal(pot(summary(0), account({ totalMarginBalance: '20' })).pot, 20, 'nor can it exceed what the account holds');
  const owned = { openOrders: { SOLUSDT: { ownershipVerified: true, entryClientOrderId: 'fcsf-x', entryExecutedQty: 1, side: 'BUY', marginUsed: 1.5, leverage: 5 } } };
  const pnl = (own, personal) => account({ positions: [
    { symbol: 'SOLUSDT', positionAmt: '1', unrealizedProfit: String(own) },
    { symbol: 'BTCUSDT', positionAmt: '1', unrealizedProfit: String(personal) }] });
  assert.equal(pot(summary(0), pnl(-1, -300), owned).pot, 29, 'an open bot loss shrinks it, a personal one does not');
  assert.equal(pot(summary(0), pnl(5, 300), owned).pot, 30, 'an open gain does not grow it until booked');
  // Loss limits are shares of the pot. Against the $500 account these would pass.
  assert.match(pot(summary(-3, 0, -3)).reason, /daily loss/, '$3 lost today is 10% of $30');
  assert.equal(pot(summary(-2.9, 0, -2.9)).ok, true);
  assert.match(pot(summary(-4.5, 0, 0)).reason, /drawdown/, '$4.50 below the peak is 15%');
  assert.match(pot(summary(-31, 0, 0)).reason, /whole pot/);
  assert.equal(assessBotEntryRisk(summary(-3, 0, -3), account(), none).ok, true, 'without a pot the account is the yardstick, as before');

  // Real SQL: only settled bot trades after the start date move it.
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE trading_bot_trades (id INTEGER PRIMARY KEY, origin TEXT, closed_at TEXT, net_pnl REAL)');
  const add = db.prepare('INSERT INTO trading_bot_trades (origin, closed_at, net_pnl) VALUES (?,?,?)');
  add.run('bot', '2026-12-20T00:00:00.000Z', -7);
  add.run('bot', '2026-12-28T10:00:00.000Z', 4);
  add.run('manual', '2026-12-28T11:00:00.000Z', 900);
  const q = async (_e, sql, p) => db.prepare(sql).all(...p);
  const at = '2026-12-28T12:00:00.000Z';
  assert.equal((await loadBotLossSummary(at, q, null)).netPnl, -3);
  const since = await loadBotLossSummary(at, q, '2026-12-27T00:00:00.000Z');
  assert.deepEqual([since.netPnl, since.peakNetPnl, since.dailyNetPnl], [4, 4, 4]);
  db.close();

  // ---- order size against exchange minimums ----
  const market = { quantityStep: 0.01, quantityPrecision: 2, minQuantity: 0.01, minNotional: 5 };
  const plan = (over) => planPotOrder({ pot: 30, positionPct: 0.05, leverage: 5, limitPrice: 100, market, ...over });
  assert.deepEqual([plan().quantity, plan().raised], [0.07, false]);
  near(plan().margin, 1.4);
  assert.equal(plan({ pot: 60 }).quantity, 0.15, 'a bigger pot trades bigger');
  const raised = plan({ market: { ...market, minNotional: 20 } });
  assert.deepEqual([raised.quantity, raised.margin, raised.raised], [0.2, 4, true], 'raised to the minimum inside the 20% limit');
  assert.match(plan({ market: { ...market, minNotional: 100 } }).reason, /smallest allowed order needs \$20\.00/, 'too big for the pot: skipped');
  const coarse = plan({ limitPrice: 0.0913, market: { quantityStep: 1, quantityPrecision: 0, minQuantity: 1, minNotional: 5 } });
  assert.equal(coarse.quantity, 82);
  for (const p of [3, 7, 12, 19, 30, 44, 250]) for (const price of [0.00731, 0.41, 3.7, 188, 3950]) for (const step of [1, 0.1, 0.001]) {
    const r = plan({ pot: p, limitPrice: price, market: { quantityStep: step, quantityPrecision: 3, minQuantity: step, minNotional: 5 } });
    if (r.ok) assert.ok(r.quantity * price >= 5 - 1e-9 && r.margin <= p * 0.2 + 1e-9, JSON.stringify({ p, price, step, r }));
  }
  assert.equal(plan({ market: { ...market, minNotional: null } }).ok, false, 'an unknown minimum is not zero');
  assert.equal(plan({ pot: NaN }).ok, false);

  // ---- caps, counting only the bot's own trades ----
  const held = (...rows) => ({ openOrders: Object.fromEntries(rows.map(([side, marginUsed, source], i) => [`C${i}USDT`, { side, marginUsed, leverage: 5, source }])) });
  const cap = (state, over = {}) => potCapitalIssue({ pot: 30, margin: 1.5, side: 'BUY', source: 'active-limit-v1', state, account: account(), ...over });
  assert.equal(cap(held()), null);
  assert.equal(cap(held(['BUY', 6])), null, '$7.50 of longs is exactly 25%');
  assert.match(cap(held(['BUY', 6.1])), /longs together would exceed 25%/);
  assert.equal(cap(held(['BUY', 6.1]), { side: 'SELL' }), null);
  assert.match(cap(held(['BUY', 7], ['SELL', 7])), /all bot trades together would exceed 50%/);
  assert.match(cap(held(['SELL', 2, TOURNAMENT_SOURCE]), { source: TOURNAMENT_SOURCE }), /tournament trades would exceed 10%/);
  assert.match(cap(held(), { account: account({ availableBalance: '1' }) }), /insufficient available margin/);
  assert.match(cap(held(), { account: {} }), /unavailable/);
  assert.match(cap(held(['BUY', undefined])), /unknown/);

  // ---- the news log ----
  const now = Date.parse('2026-12-28T12:00:00Z'), HOUR = 3_600_000;
  const files = (state, events = {}) => (path) => {
    const name = path.split('/').at(-1);
    if (name === 'state.json' && state) return JSON.stringify(state);
    if (events[name]) return events[name];
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const beating = { lastHeartbeat: now - HOUR, health: { binance: { failingSince: null } } };
  const line = (kind, coins, iso) => JSON.stringify({ kind, coins, release_ms: Date.parse(iso) }) + '\n';
  const news = readEventFacts('/x', now, files(beating, {
    'events-2026-12.ndjson': line('binance_tag', ['AAA', 'BBB'], '2026-12-10') + line('binance_perp', ['CCC'], '2026-12-11') + '{"kind":"binance_del',
    'events-2026-11.ndjson': line('binance_delist', ['AAA'], '2026-11-20'),
    'events-2026-09.ndjson': line('binance_delist', ['OLD'], '2026-09-02')
  }));
  assert.equal(news.ok, true);
  assert.deepEqual(Object.fromEntries(Object.entries(news.coins).map(([c, n]) => [c, n.kind])),
    { AAA: 'binance_delist', BBB: 'binance_tag' }, 'a later tag never hides a delisting, in either file order');
  assert.equal(readEventFacts('/x', now, files(null)).ok, false, 'no log is not good news');
  assert.match(readEventFacts('/x', now, files({ ...beating, lastHeartbeat: now - 4 * HOUR })).reason, /stopped/);
  assert.match(readEventFacts('/x', now, files({ ...beating, health: { binance: { failingSince: now - 4 * HOUR } } })).reason, /cannot reach/);
  // The names used here are the ones event-watch writes.
  const watch = readFileSync(new URL('../signals-worker/scripts/event-watch.mjs', import.meta.url), 'utf8');
  for (const s of ["'binance_tag'", "'binance_delist'", "monthFile(dataDir, 'events', now)", '.ndjson`', 'mem.lastHeartbeat = now', 'failingSince']) assert.ok(watch.includes(s), s);

  // ---- the data watch ----
  const row = (problems, minutes = 5) => ({ checked_at: new Date(now - minutes * 60_000).toISOString(), detail_json: JSON.stringify({ problems }) });
  assert.equal(readHealthFacts(row([]), now).ok, true);
  for (const bad of [null, row([], CHECKER.healthMinutes + 1), { ...row([]), detail_json: '{' }, { ...row([]), detail_json: '{}' }]) assert.equal(readHealthFacts(bad, now).ok, false);
  const fault = (key, coins, coin = 'SOL') => dataFault([{ key, coins, text: key }], coin) != null;
  assert.equal(fault('site:build', []), true, 'old scores stop every coin');
  assert.equal(fault('exchanges:perp-down', []), true);
  assert.equal(fault('site:wrong', ['XRP']), false);
  assert.equal(fault('site:wrong', ['SOL']), true);
  assert.equal(fault('site:wrong', ['A', 'B', 'C', 'D', 'E']), true, 'five wrong coins are a broken feed');
  assert.equal(fault('site:wrong', undefined), true, 'a report from before coins were stored is read as feed-wide');
  assert.equal(fault('history:missing', ['SOL 2026-12-27', 'SOL 2026-12-26']), true);
  assert.equal(fault('history:missing', ['XRP 1', 'XRP 2', 'XRP 3', 'XRP 4', 'XRP 5']), false, 'five days of one coin are one coin');
  for (const key of ['jobs:fcs-setups', 'site:pushes', 'recorder:liquidations', 'exchanges:spot-off']) assert.equal(fault(key, []), false, key);
  const dw = readFileSync(new URL('../signals-worker/scripts/data-watch.mjs', import.meta.url), 'utf8');
  for (const s of ["'site:down'", "'site:build'", "'site:prices-old'", "'site:wrong'", "'site:zero'", "'site:copied'", "'exchanges:clock'", "'candles:bad'", "'history:wrong'", "'history:missing'",
    'exchanges:${s}-down', 'exchanges:${s}-off', "['perp', 'spot']", 'coins: o.coins || []', "VALUES ('host'"]) assert.ok(dw.includes(s), s);

  // ---- the veto ----
  const facts = (coins = {}, problems = []) => ({ events: { ok: true, coins }, health: { ok: true, problems } });
  const cand = (over = {}) => ({
    source: 'confluence-v7', signalSymbol: 'SOL', symbol: 'SOLUSDT', side: 'BUY', assetClass: 'crypto',
    signalPrice: 100, signalPriceAt: new Date(now - 5 * 60_000).toISOString(), authorized: true, edge: 0.2,
    funding: 0, holding: null, medianAbsDailyMovePct: 3, dailyMoveSamples: 90, currentMovePct: 1, ...over });
  const check = (c, f = facts(), openPositions = []) => checkCandidate(c, { facts: f, openPositions, balance: 30, positionPct: 0.05 })?.check ?? 'pass';
  const tag = { SOL: { kind: 'binance_tag', at: '2026-12-10T00:00:00Z' } }, delist = { SOL: { ...tag.SOL, kind: 'binance_delist' } };
  assert.equal(check(cand()), 'pass');
  assert.deepEqual([check(cand(), facts(tag)), check(cand({ side: 'SELL' }), facts(tag))], ['delisting', 'pass'], 'a tag stops longs');
  assert.deepEqual([check(cand(), facts(delist)), check(cand({ side: 'SELL' }), facts(delist))], ['delisting', 'delisting'], 'a delisting stops both');
  assert.equal(check(cand(), facts({}, [{ key: 'site:build', coins: [] }])), 'bad-data');
  const long = { side: 'BUY', notional: 30, leverage: 5 }; // $6 of margin, 20% of the pot
  assert.equal(check(cand(), facts(), [long]), 'pass');
  assert.equal(check(cand(), facts(), [long, { side: 'BUY', notional: 1, leverage: 5 }]), 'one-direction');
  assert.equal(check(cand({ side: 'SELL' }), facts(), [long, long]), 'pass');
  assert.equal(check(cand(), null), 'delisting', 'missing facts never pass');
  assert.equal(check(cand(), { events: { ok: true, coins: {} } }), 'bad-data');

  // ---- through the real decision path ----
  const ctx = (over = {}) => ({
    fearGreed: 50, openSymbols: new Set(), openPositions: [], balance: 30, equity: 10,
    state: { peakEquity: 1000, dayStartEquity: 1000, lastClosedAt: {} }, nowMs: now, botRisk: { ok: true, pot: 30 }, checkerFacts: facts(), ...over });
  const many = Array.from({ length: 15 }, (_, i) => cand({ signalSymbol: `A${i}`, symbol: `A${i}USDT`, edge: 0.18 }));
  const run = decideEntries(many, ctx());
  assert.equal(run.paused, null, 'an account drawdown caused by the operator does not stop the pot');
  assert.equal(run.decisions.filter((d) => d.action === 'OPEN').length, 5, 'five longs at 5% fill the 25% limit; it was ten');
  assert.ok(run.decisions.filter((d) => d.action !== 'OPEN').every((d) => d.action === 'SHADOW' && d.vetoedBy === 'one-direction'), 'blocked ones are recorded, never executed');
  const mixed = decideEntries(many.map((c, i) => ({ ...c, side: i % 2 ? 'BUY' : 'SELL' })), ctx()).decisions;
  assert.equal(mixed.filter((d) => d.action === 'OPEN').length, 10, 'both ways still reaches the 50% total');
  assert.ok(decideEntries(many, ctx({ checkerFacts: null })).decisions.every((d) => d.action !== 'OPEN'), 'a blind checker opens nothing');
  assert.ok(decideEntries(many, ctx({ botRisk: null })).decisions.every((d) => d.action !== 'OPEN'), 'nor does unknown pot accounting');
  const withheld = decideEntries([cand({ authorized: false, unauthorizedReason: 'engine withheld' })], ctx({ checkerFacts: null })).decisions[0];
  assert.deepEqual([withheld.action, withheld.vetoedBy], ['SHADOW', undefined], 'the checker never opens what the engine withheld');

  // ---- resting orders ----
  const resting = { side: 'BUY' };
  assert.deepEqual(staleEntry(resting, cand(), now), { lostSince: null });
  assert.match(staleEntry(resting, cand({ side: 'SELL' }), now).cancel, /turned/);
  assert.match(staleEntry(resting, cand({ source: 'conflict', authorized: false }), now).cancel, /disagree/);
  const lost = staleEntry(resting, undefined, now);
  assert.equal(lost.lostSince, new Date(now).toISOString(), 'gone once only starts the clock');
  assert.deepEqual(staleEntry({ ...resting, signalLostSince: lost.lostSince }, undefined, now + HOUR), { lostSince: lost.lostSince });
  assert.match(staleEntry({ ...resting, signalLostSince: lost.lostSince }, cand({ authorized: false }), now + 2 * HOUR).cancel, /gone/);
  assert.deepEqual(staleEntry({ ...resting, signalLostSince: lost.lostSince }, cand(), now + 2 * HOUR), { lostSince: null }, 'back in time: keep it');
  assert.equal(signalsUsable({ generated_at: new Date(now - HOUR).toISOString() }, [cand()], now), true);
  assert.equal(signalsUsable({ generated_at: new Date(now - 3 * HOUR).toISOString() }, [cand()], now), false, 'an old payload cannot withdraw a signal');
  assert.equal(signalsUsable({ generated_at: new Date(now).toISOString() }, [], now), false);

  assert.deepEqual(botOpenPositions(owned), [{ symbol: 'SOLUSDT', side: 'BUY', source: 'confluence-v7', notional: 7.5, leverage: 5 }]);

  // ---- wiring the pure tests cannot see ----
  const ix = readFileSync(new URL('./src/index.mjs', import.meta.url), 'utf8');
  const order = (a, b) => { assert.ok(ix.includes(a), a); assert.ok(ix.indexOf(a) < ix.indexOf(b), `${a} must come before ${b}`); };
  order('await setIsolatedMargin(symbol)', 'await setLeverage(symbol, leverage)');
  order('await setLeverage(symbol, leverage)', 'await placeLimitOrderReconciled(symbol, side, quantity');
  order('potCapitalIssue({ pot, margin: plan.margin', 'await recordEntryIntent(intent)');
  assert.equal(ix.match(/assessBotEntryRisk\([^;]*config\.bankrollUsd\)/g)?.length, 2, 'both risk reads use the pot');
  const st = readFileSync(new URL('./src/state.mjs', import.meta.url), 'utf8');
  for (const s of ['signalLostSince: o.signalLostSince', 'staleReason: o.staleReason']) assert.ok(st.includes(s), 'the stale mark must survive to the next process');
  console.log('POT AND CHECKER OK');
} finally {
  Object.assign(config, saved);
}
