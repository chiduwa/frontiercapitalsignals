// Scores that are not about the coin they name (scripts/outcome-audit.mjs),
// and the two table reads that outgrew one D1 answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { judgeOutcome, runOutcomeAudit, heartbeat } from './scripts/outcome-audit.mjs';
import { readBySymbol } from './scripts/d1-client.mjs';

const DAY = 86_400_000, day = (i) => new Date(Date.parse('2026-06-01T00:00:00Z') + i * DAY).toISOString().slice(0, 10);
const bars = (close, extra = {}) => new Map(Array.from({ length: 40 }, (_, i) => [day(i), { close, high: close * 1.05, low: close * 0.95, ...extra }]));
const o = (over = {}) => ({ run_at: `${day(5)}T00:00:00.000Z`, horizon_minutes: 1440, entry_price: 100, exit_price: 100, provenance: 'replay', ...over });

test('a score is judged against the coin\'s own candles, never by how big the move was', () => {
  const b = bars(100);
  assert.equal(judgeOutcome(o(), b), null);
  assert.match(judgeOutcome(o({ entry_price: 107 }), b), /corrected since/, 'a replay entered at a close the archive no longer holds');
  assert.equal(judgeOutcome(o({ entry_price: 104 }), b), null);
  // XLM's real week of +92% and BTW's real day of -43%: large, and true.
  const real = bars(100); real.set(day(12), { close: 192, high: 200, low: 180 });
  assert.equal(judgeOutcome(o({ horizon_minutes: 10080, exit_price: 192 }), real), null);
  const crash = bars(100); crash.set(day(6), { close: 57, high: 101, low: 52 });
  assert.equal(judgeOutcome(o({ provenance: 'live', run_at: `${day(5)}T09:00:00.000Z`, exit_price: 57 }), crash), null);
  // The closing day is not in the archive yet: no verdict.
  const open = bars(100); open.delete(day(6)); assert.equal(judgeOutcome(o({ provenance: 'live', exit_price: 10 }), open), null);
});

test('a live score needs a clearly wrong price; without highs and lows it needs a wildly wrong one', () => {
  const live = (over) => o({ provenance: 'live', run_at: `${day(5)}T09:00:00.000Z`, ...over }), closeOnly = bars(100, { high: null, low: null });
  assert.equal(judgeOutcome(live({ entry_price: 130 }), bars(100)), null, 'a wick beyond the daily range of one supplier');
  assert.match(judgeOutcome(live({ entry_price: 150 }), bars(100)), /another coin/);
  assert.equal(judgeOutcome(live({ entry_price: 150 }), closeOnly), null);
  assert.match(judgeOutcome(live({ entry_price: 3 }), closeOnly), /another coin/, 'ONE at 0.004 against 0.15');
  assert.match(judgeOutcome(o(), bars(100), day(9)), /before the ticker/); assert.equal(judgeOutcome(o(), bars(100), day(5)), null);
});

function world(wrong) {
  const db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8'));
  const query = async (_e, sql, p = []) => (/^\s*(SELECT|WITH)/i.test(sql) ? db.prepare(sql).all(...p) : (db.prepare(sql).run(...p), []));
  const batch = async (_e, xs) => { for (const x of xs) db.prepare(x.sql).run(...x.params); };
  const at = '2026-07-20T00:00:00.000Z';
  const bar = db.prepare("INSERT INTO asset_daily_bars (symbol, asset_class, date, close, high, low, source) VALUES (?, 'crypto', ?, 100, 105, 95, 'binance')");
  const row = db.prepare(`INSERT INTO forecast_outcomes (run_at, asset_class, symbol, horizon_minutes, series_kind, series_key, dir, correct, return_pct, entry_price, exit_price, evaluated_at, aggregated, provenance)
    VALUES (?, 'crypto', ?, 1440, ?, ?, 1, 1, 0, ?, ?, ?, 1, 'replay')`);
  for (let c = 0; c < 40; c++) {
    db.prepare("INSERT INTO technique_reliability (asset_class, symbol, technique_id, horizon_hours, correct, total, accuracy, updated_at) VALUES ('crypto', ?, 'composite', 24, 1, 1, 1, ?)").run(`C${c}`, at);
    for (let i = 0; i < 32; i++) {
      bar.run(`C${c}`, day(i));
      if (i === 31) continue;
      const p = wrong(c, i) ? 400 : 100;
      for (const [kind, key] of [['market', 'market'], ['technique', 'composite'], ['range', 'range']]) row.run(`${day(i)}T00:00:00.000Z`, `C${c}`, kind, key, p, p, at);
    }
  }
  return { db, query, batch, n: () => db.prepare('SELECT COUNT(*) n FROM forecast_outcomes').get().n, kept: () => db.prepare('SELECT COUNT(*) n FROM forecast_outcomes_removed').get().n };
}

test('a wrong score leaves with everything scored on the same run, and can be put back exactly', async () => {
  const w = world((c, i) => c === 7 && i < 3), before = w.db.prepare("SELECT * FROM forecast_outcomes WHERE symbol = 'C7' ORDER BY id").all().slice(0, 9);
  const all = w.n(), go = (over) => runOutcomeAudit({ env: {}, query: w.query, batch: w.batch, log: () => {}, ...over });
  const dry = await go({}); assert.equal(dry.bad, 3); assert.equal(w.n(), all, 'a report changes nothing');
  const r = await go({ apply: true, nowIso: '2026-12-21T00:00:00.000Z' });
  assert.equal(r.removed, 9); assert.equal(w.n(), all - 9); assert.equal(w.kept(), 9);
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM forecast_outcomes WHERE entry_price = 400").get().n, 0);
  const back = w.db.prepare('SELECT id, row_json FROM forecast_outcomes_removed ORDER BY id').all().map((x) => ({ id: x.id, ...JSON.parse(x.row_json) }));
  assert.deepEqual(back, before.map((x) => ({ ...x })), 'every column is in the copy');
  assert.equal((await go({ apply: true })).removed, 0, 'a second run finds nothing');
  const sql = /```sql\n(INSERT OR IGNORE INTO forecast_outcomes [\s\S]*?)```/.exec(readFileSync(new URL('./docs/ARCHIVE_AUDIT.md', import.meta.url), 'utf8'))[1];
  w.db.exec(sql.replace('<removed_at>', '2026-12-21T00:00:00.000Z').replace('<coin>', 'C7'));
  assert.deepEqual(w.db.prepare("SELECT * FROM forecast_outcomes WHERE symbol = 'C7' ORDER BY id").all().slice(0, 9).map((x) => ({ ...x })), before.map((x) => ({ ...x })), 'the documented restore works');
});

test('too many at once stops the run: then it is the archive that needs looking at', async () => {
  const w = world((c) => c < 4), all = w.n();
  await assert.rejects(runOutcomeAudit({ env: {}, query: w.query, batch: w.batch, apply: true, log: () => {} }), /over the 0\.50% limit/);
  assert.equal(w.n(), all); assert.equal(w.kept(), 0);
  await heartbeat('score-audit', 'failed', { error: 'x' }, { env: {}, query: w.query });
  assert.equal(w.db.prepare("SELECT status FROM data_health WHERE source = 'score-audit'").get().status, 'failed');
});

test('big tables are read a few coins at a time, every row once', async () => {
  const asked = [], rows = await readBySymbol({}, 'SELECT * FROM t WHERE symbol IN ({symbols})', new Set(['A', 'B', 'C', 'D', 'E']), { size: 2, query: async (_e, sql, p) => { asked.push([sql, p]); return p.map((symbol) => ({ symbol })); } });
  assert.deepEqual(rows.map((r) => r.symbol), ['A', 'B', 'C', 'D', 'E']); assert.deepEqual(asked.map(([, p]) => p.length), [2, 2, 1]);
  assert.match(asked[0][0], /IN \(\?,\?\)/); assert.match(asked[2][0], /IN \(\?\)/);
});

test('the best-hour table is rebuilt coin by coin and gives the same numbers', async () => {
  const { computeTimeOfDayEdge } = await import('./scripts/archive.mjs');
  const db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8'));
  const ins = db.prepare("INSERT INTO asset_hourly_bars (symbol, asset_class, bar_at, close, source) VALUES (?, ?, ?, ?, 'x')");
  const t0 = Date.parse('2025-01-01T00:00:00Z');
  for (const [s, c] of [['AAA', 'crypto'], ['BBB', 'stock']]) { let p = 100; for (let h = 0; h < 24 * 320; h++) { p *= 1 + (h % 24 === 5 ? 0.001 : 0); ins.run(s, c, new Date(t0 + h * 3_600_000).toISOString(), p); } }
  const real = globalThis.fetch, reads = [];
  globalThis.fetch = async (_u, init) => {
    const { sql, params = [] } = JSON.parse(init.body); reads.push(sql);
    const out = /^\s*(SELECT|WITH)/i.test(sql) ? db.prepare(sql).all(...params) : (db.prepare(sql).run(...params), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: out }] }) };
  };
  try { await computeTimeOfDayEdge({ CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd' }, '2026-12-21T00:00:00Z'); } finally { globalThis.fetch = real; }
  assert.equal(reads.filter((s) => /FROM asset_hourly_bars WHERE symbol = \?/.test(s)).length, 2);
  assert.ok(!reads.some((s) => /SELECT[^(]*FROM asset_hourly_bars ORDER BY/.test(s)), 'never the whole table in one answer');
  const top = db.prepare("SELECT symbol, asset_class, slot, n, mean_pct FROM time_of_day_edge WHERE n = 320 AND consistent = 1 ORDER BY symbol, mean_pct DESC").all().filter((r, i, a) => i === a.findIndex((x) => x.symbol === r.symbol));
  assert.deepEqual(top.map((r) => [r.symbol, r.asset_class, r.n]), [['AAA', 'crypto', 320], ['BBB', 'stock', 320]]);
  for (const r of top) assert.ok(Math.abs(r.mean_pct - 0.1) < 1e-6);
});
