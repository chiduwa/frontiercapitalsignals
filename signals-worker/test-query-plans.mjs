// Guards the D1 read-cost fixes of 2026-09-30. Each replaced a full-table
// read with an index SEARCH returning the same rows (verified on production);
// this keeps them that way. Run: node --test test-query-plans.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8');
const db = new DatabaseSync(':memory:');
db.exec(SCHEMA);
const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');

// INDEXED BY is a hard dependency: if the named index is ever renamed or
// dropped the statement stops preparing, and on the Oracle host that is the
// OI sampler not starting. Fail here instead.
test('every INDEXED BY names an index the schema snapshot declares', () => {
  const sources = [
    ...readdirSync(new URL('./scripts/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/${f}`),
    'worker.js'
  ];
  const declared = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
  const used = [];
  for (const file of sources) {
    const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    for (const m of text.matchAll(/INDEXED BY (\w+)/g)) used.push([file, m[1]]);
  }
  assert.ok(used.length >= 2, 'the OI sampler hints are present');
  for (const [file, index] of used) assert.ok(declared.has(index), `${file}: INDEXED BY ${index} is not in scripts/schema.sql`);
});

test('the OI sampler reads only its recent window', () => {
  const source = readFileSync(new URL('./scripts/oi-sampler.mjs', import.meta.url), 'utf8');
  const seed = source.match(/'(SELECT symbol, ts, oi_usd, mark_price FROM oi_tick[^']*)'/)[1];
  assert.match(plan(seed.replace('?', '0')), /SEARCH oi_tick USING INDEX idx_oi_tick_ts \(ts>\?\)/);
  const watch = source.match(/`(SELECT symbol FROM derivatives_daily[^`]*)`/)[1];
  assert.match(plan(watch.replace('?', '40')), /SEARCH derivatives_daily USING INDEX idx_derivatives_daily_date \(date>\?\)/);
});

test('a chunked ledger scan seeks its own class and symbol range', () => {
  const sql = `SELECT asset_class, symbol, series_key, horizon_minutes, SUM(correct), COUNT(*) FROM forecast_outcomes
    WHERE series_kind = 'technique' AND aggregated = 1 AND model_version IN ('confluence-v9') AND label_version = 'x'
      AND asset_class = 'stock' AND symbol >= 'B' AND symbol < 'D'
    GROUP BY asset_class, symbol, series_key, horizon_minutes`;
  // Production picks idx_forecast_outcomes_model_slice; an empty database may
  // pick idx_forecast_outcomes_latest. Either way it must seek the range.
  assert.match(plan(sql), /SEARCH forecast_outcomes USING INDEX \w+ \(.*asset_class=\? AND symbol>\? AND symbol<\?\)/);
});

test('the TVL lookup seeks the key instead of scanning every daily bar', () => {
  const source = readFileSync(new URL('./scripts/archive.mjs', import.meta.url), 'utf8');
  const sql = source.match(/"(SELECT DISTINCT symbol FROM asset_daily_bars WHERE symbol >= 'TVL:'[^"]*)"/);
  assert.ok(sql, 'loadTvlSeries uses the prefix range');
  assert.match(plan(sql[1]), /SEARCH asset_daily_bars USING COVERING INDEX \S+ \(symbol>\? AND symbol<\?\)/);
  // Same rows as LIKE for everything daily-refresh writes (always the literal
  // uppercase prefix), including neighbours on both sides of the range.
  const insert = db.prepare(`INSERT INTO asset_daily_bars (symbol, asset_class, date, close, source) VALUES (?, 'tvl', '2026-09-01', 1, 't')`);
  for (const s of ['TVL:AAVE', 'TVL:1INCH', 'TVL:', 'TVL;X', 'TVL9', 'TVLX:1', 'SPREAD:2s10s', 'BTC']) insert.run(s);
  const like = db.prepare("SELECT DISTINCT symbol FROM asset_daily_bars WHERE symbol LIKE 'TVL:%' ORDER BY symbol").all();
  assert.deepEqual(db.prepare(`${sql[1]} ORDER BY symbol`).all(), like);
  db.exec("DELETE FROM asset_daily_bars");
});

test('technique_votes time-range reads use the primary key once the duplicate run_at index is gone', () => {
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_technique_votes_run_at'").get().n, 0);
  for (const sql of [
    "SELECT symbol FROM technique_votes WHERE technique_id = 'reversal' AND run_at >= '2026-09-29' ORDER BY symbol, run_at",
    "SELECT symbol FROM technique_votes WHERE asset_class = 'crypto' AND run_at >= '2026-09-28' AND run_at < '2026-09-29' ORDER BY run_at, symbol, technique_id",
    "DELETE FROM technique_votes WHERE run_at < '2026-01-01' AND evaluated_24 = 1 AND evaluated_168 = 1",
    "DELETE FROM technique_votes WHERE run_at < '2026-01-01'"
  ]) assert.match(plan(sql), /SEARCH technique_votes USING (COVERING )?INDEX sqlite_autoindex_technique_votes_1 \(run_at[<>]/, sql);
  assert.match(plan("SELECT run_at FROM technique_votes WHERE run_at <= '2026-09-28' AND evaluated_24 = 0"),
    /idx_technique_votes_pending_24/);
});

const T0 = 1790000000000;
// Migration 0059 re-stores oi_tick WITHOUT ROWID. Every query that reads the
// table must return byte-identical results before and after, since the flush
// detector, decoupling watch and market explanations all read it.
test('oi_tick WITHOUT ROWID migration leaves every reader result identical', () => {
  const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
  const readers = [
    // [source file, SQL exactly as written there, params]
    ['./scripts/oi-sampler.mjs', 'SELECT symbol, ts, oi_usd, mark_price FROM oi_tick INDEXED BY idx_oi_tick_ts WHERE ts >= ? ORDER BY symbol, ts', [T0 + 3000 * 20000]],
    ['./scripts/oi-sampler.mjs', 'SELECT mark_price FROM oi_tick WHERE symbol = ? AND ts > ? AND ts <= ? ORDER BY ts', ['S7', T0 + 100 * 20000, T0 + 400 * 20000]],
    ['./scripts/decoupling-watch-io.mjs', `SELECT ts, oi_contracts FROM oi_tick
    WHERE symbol = ? AND ts BETWEEN ? AND ? AND oi_contracts > 0 ORDER BY ts`, ['S3', T0 + 50 * 20000, T0 + 900 * 20000]],
    ['./scripts/market-explanations.mjs', 'SELECT symbol,ts,oi_contracts,mark_price FROM oi_tick WHERE symbol IN (?,?,?) AND ts>=? AND ts<=? ORDER BY symbol,ts', ['S1', 'S2', 'S39', T0 + 1000 * 20000, T0 + 3500 * 20000]],
    ['./scripts/market-explanations.mjs', 'SELECT symbol,MAX(ts) last_ts FROM oi_tick WHERE symbol IN (?,?,?) AND ts<=? GROUP BY symbol', ['S1', 'S2', 'S39', T0 + 2000 * 20000]],
    // flush-audit correlates these on its flush_event row (e.symbol, e.first_ts);
    // they run here with those two values bound.
    ['./scripts/flush-audit.mjs', 'SELECT oi_contracts FROM oi_tick t WHERE t.symbol=? AND t.ts<=? ORDER BY t.ts DESC LIMIT 1', ['S5', T0 + 777 * 20000 + 3],
      'SELECT oi_contracts FROM oi_tick t WHERE t.symbol=e.symbol AND t.ts<=e.first_ts ORDER BY t.ts DESC LIMIT 1'],
    ['./scripts/flush-audit.mjs', 'SELECT oi_usd FROM oi_tick t WHERE t.symbol=? AND t.ts<=? ORDER BY t.ts DESC LIMIT 1', ['S5', T0 + 777 * 20000 + 3],
      'SELECT oi_usd FROM oi_tick t WHERE t.symbol=e.symbol AND t.ts<=e.first_ts ORDER BY t.ts DESC LIMIT 1'],
    [null, 'SELECT * FROM oi_tick ORDER BY symbol, ts', []]
  ];
  // Each query must still be the one production runs (whitespace-insensitive).
  // market-explanations builds its IN list from ${placeholders}, so its text
  // is compared up to that point.
  const squash = (x) => x.replace(/\s+/g, ' ').trim();
  for (const [file, sql, , sourceSql] of readers) {
    if (!file) continue;
    const fixed = squash(sourceSql || (sql.includes('IN (?,?,?)') ? sql.split('IN (?,?,?)')[0] + 'IN (' : sql));
    assert.ok(squash(read(file)).includes(fixed), `${file} no longer issues: ${fixed}`);
  }

  const pre = new DatabaseSync(':memory:');
  // The pre-0059 shape, exactly as migration 0037 created it.
  pre.exec(read('./migrations/0037_oi_tick_and_flush_events.sql'));
  let state = 7;
  const rnd = () => ((state = (state * 48271) % 2147483647) / 2147483647);
  const insert = pre.prepare('INSERT OR REPLACE INTO oi_tick (symbol, ts, oi_contracts, oi_usd, mark_price) VALUES (?, ?, ?, ?, ?)');
  // Insert in sweep order (all symbols per tick) like the sampler, with jitter,
  // occasional NULLs and a few REPLACEs of an existing key.
  for (let k = 0; k < 4000; k++) for (let s = 0; s < 40; s++) {
    if (rnd() < 0.02) continue;
    const c = rnd() < 0.01 ? null : 1e6 * rnd();
    insert.run(`S${s}`, T0 + k * 20000 + (s % 7), c, c == null ? null : c * (1 + rnd()), 10 + rnd());
  }
  for (let r = 0; r < 50; r++) insert.run(`S${r % 40}`, T0 + r * 20000 + ((r % 40) % 7), 1.5, 2.5, 3.5);
  const run = (db) => readers.map(([, sql, params]) => JSON.stringify(db.prepare(sql).all(...params)));
  const before = run(pre);
  pre.exec(read('./migrations/0059_oi_tick_without_rowid.sql'));
  assert.deepEqual(run(pre), before);
  const ddl = pre.prepare("SELECT sql FROM sqlite_master WHERE name = 'oi_tick'").get().sql;
  assert.match(ddl, /WITHOUT ROWID/);
  assert.deepEqual(pre.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'oi_tick' AND type = 'index' ORDER BY name").all().map((r) => r.name),
    ['idx_oi_tick_ts'], 'no hidden autoindex left; the ts index kept its name');
  // Writers and retention behave the same afterwards.
  pre.prepare('INSERT OR REPLACE INTO oi_tick (symbol, ts, oi_contracts, oi_usd, mark_price) VALUES (?, ?, ?, ?, ?)').run('S1', T0, 9, 9, 9);
  assert.equal(pre.prepare('SELECT oi_contracts FROM oi_tick WHERE symbol = ? AND ts = ?').get('S1', T0).oi_contracts, 9);
  const kept = pre.prepare('SELECT COUNT(*) AS n FROM oi_tick WHERE ts >= ?').get(T0 + 2000 * 20000).n;
  pre.prepare('DELETE FROM oi_tick WHERE ts < ?').run(T0 + 2000 * 20000);
  assert.equal(pre.prepare('SELECT COUNT(*) AS n FROM oi_tick').get().n, kept);
  // The fresh-database snapshot matches what the migration produces.
  assert.match(SCHEMA.match(/CREATE TABLE IF NOT EXISTS oi_tick \([\s\S]*?\)[^;]*;/)[0], /WITHOUT ROWID;$/);
});

// 2026-10-02: the one-per-horizon rule's lookup was 53% of every D1 read
// (722M rows a day). Bounded to (oldest candidate - one horizon), through the
// index that leads with run_at, it must make exactly the decisions the
// whole-ledger read made.
test('the accepted-forecast lookup seeks recent rows and decides exactly as the whole-ledger read did', async () => {
  const { ACCEPTED_TIMES_SQL, acceptedTimesSince, selectNonOverlappingForecasts } = await import('./scripts/reliability.mjs');
  assert.match(plan(ACCEPTED_TIMES_SQL.replace('?', "'2026-09-30'").replace('?', '1440')),
    /SEARCH forecast_outcomes USING COVERING INDEX idx_forecast_outcomes_unique \(run_at>\?\)/);
  const insert = db.prepare(`INSERT OR IGNORE INTO forecast_outcomes (run_at, asset_class, symbol, horizon_minutes, series_kind, series_key,
    correct, evaluated_at, model_version, label_version) VALUES (?, 'crypto', ?, ?, ?, ?, 1, '2026-10-02', 'm', 'l')`);
  let seed = 7;
  const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const t0 = Date.parse('2026-08-01T00:00:00Z');
  const iso = (ms, plain) => { const s = new Date(ms).toISOString(); return plain ? s.replace('.000Z', 'Z') : s; };
  for (const horizon of [1440, 10080]) {
    for (let i = 0; i < 3000; i++) {
      const at = t0 + Math.floor(rand() * 60 * 24) * 3600e3;            // any hour over 60 days
      insert.run(iso(at, rand() < 0.1), `S${Math.floor(rand() * 12)}`, horizon, rand() < 0.5 ? 'technique' : 'market', `k${Math.floor(rand() * 3)}`);
    }
  }
  const whole = db.prepare(`SELECT asset_class, symbol, horizon_minutes, series_kind, series_key, MAX(run_at) AS last_run_at
    FROM forecast_outcomes WHERE horizon_minutes = ? GROUP BY asset_class, symbol, horizon_minutes, series_kind, series_key`);
  const toMap = (rows) => Object.fromEntries(rows.map(r => [`${r.asset_class}|${r.symbol}|${r.horizon_minutes}|${r.series_kind}|${r.series_key}`, r.last_run_at]));
  for (const horizon of [1440, 10080]) {
    for (let trial = 0; trial < 40; trial++) {
      const oldest = t0 + Math.floor(rand() * 70 * 24) * 3600e3;
      const candidates = Array.from({ length: 60 }, () => ({
        asset_class: 'crypto', symbol: `S${Math.floor(rand() * 12)}`, horizon_minutes: horizon,
        series_kind: rand() < 0.5 ? 'technique' : 'market', series_key: `k${Math.floor(rand() * 3)}`,
        run_at: iso(oldest + Math.floor(rand() * 10 * 24) * 3600e3) }));
      const first = candidates.map(c => c.run_at).sort()[0];
      const bounded = toMap(db.prepare(ACCEPTED_TIMES_SQL).all(acceptedTimesSince(first, horizon), horizon));
      const full = toMap(whole.all(horizon));
      const a = selectNonOverlappingForecasts(candidates, horizon, full);
      const b = selectNonOverlappingForecasts(candidates, horizon, bounded);
      assert.deepEqual(b.accepted, a.accepted);
      assert.deepEqual(b.skipped, a.skipped);
    }
  }
  assert.equal(acceptedTimesSince(undefined, 1440), null, 'no candidates, no read');
  db.exec('DELETE FROM forecast_outcomes');
});

// D1 write-cost fix of 2026-10-04: the nightly rollup rebuild used INSERT OR
// REPLACE over every row (~296k billed writes a day). It is now an UPSERT that
// writes only a changed row. Same figures, and an unchanged re-run writes nothing.
test('rollup mirrors: change-only upserts match the old rebuild and re-run for free', async () => {
  const { rollupStatements, orphanStatements } = await import('./scripts/replay-history.mjs');
  const mk = () => { const d = new DatabaseSync(':memory:'); d.exec(SCHEMA); return d; };
  const fresh = mk(), legacy = mk();
  const ins = `INSERT INTO forecast_outcomes (run_at, asset_class, symbol, horizon_minutes, series_kind, series_key,
    dir, actual_dir, correct, score, evaluated_at, aggregated, model_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  const rows = [];
  for (let i = 0; i < 60; i++) {
    const sym = ['BTC', 'ETH', 'AAPL'][i % 3], cls = sym === 'AAPL' ? 'stock' : 'crypto';
    const h = i % 2 ? 1440 : 10080, run = `2026-09-${String(1 + (i % 28)).padStart(2, '0')}T0${i % 10}:00:00Z`;
    rows.push([run, cls, sym, h, 'technique', i % 4 ? 'rsi' : 'composite', i % 3 ? 1 : -1, i % 5 ? 1 : -1, i % 5 && i % 3 ? 1 : 0, (i * 7) % 100, run, 1, 'confluence-v9']);
    rows.push([run, cls, sym, h, 'market', 'market', null, [1, 0, -1][i % 3], 1, null, run, 1, 'confluence-v9']);
    rows.push([run, cls, sym, h, 'range', 'range', null, null, i % 2, null, run, 1, 'confluence-v9']);
  }
  for (const d of [fresh, legacy]) for (const r of rows) d.prepare(ins).run(...r);
  const stmts = rollupStatements('2026-10-04T00:00:00Z', ['confluence-v9', null], 'confluence-v9');
  const toLegacy = (sql) => sql.replace('INSERT INTO', 'INSERT OR REPLACE INTO').replace(/ON CONFLICT[\s\S]*$/, '');
  for (const st of stmts) { fresh.prepare(st.sql).run(...st.params); legacy.prepare(toLegacy(st.sql)).run(...st.params); }
  const tables = ['technique_reliability', 'range_reliability', 'direction_baseline', 'score_calibration_detail', 'score_calibration'];
  const dump = (d, t) => d.prepare(`SELECT * FROM ${t}`).all().map(({ updated_at, ...r }) => JSON.stringify(r)).sort();
  for (const t of tables) {
    assert.ok(dump(fresh, t).length > 0, `${t} is populated by the fixture`);
    assert.deepEqual(dump(fresh, t), dump(legacy, t), `${t} matches the INSERT OR REPLACE rebuild`);
  }
  let written = 0;
  for (const st of rollupStatements('2026-10-05T00:00:00Z', ['confluence-v9', null], 'confluence-v9')) written += Number(fresh.prepare(st.sql).run(...st.params).changes);
  assert.equal(written, 0, 'an unchanged ledger re-runs with zero writes');
  fresh.prepare(ins).run('2026-09-30T05:00:00Z', 'crypto', 'BTC', 1440, 'technique', 'rsi', 1, 1, 1, 50, '2026-09-30T05:00:00Z', 1, 'confluence-v9');
  written = 0;
  for (const st of rollupStatements('2026-10-06T00:00:00Z', ['confluence-v9', null], 'confluence-v9')) written += Number(fresh.prepare(st.sql).run(...st.params).changes);
  assert.equal(written, 1, 'one new outcome rewrites exactly its one technique row');
  // A coin whose scores have all gone leaves the mirrors too; nothing else does.
  const orphans = () => orphanStatements(['confluence-v9', null], 'confluence-v9').map((st) => Number(fresh.prepare(st.sql).run(...st.params).changes));
  assert.deepEqual(orphans(), [0, 0]);
  const had = ['technique_reliability', 'range_reliability'].map((t) => fresh.prepare(`SELECT COUNT(*) n FROM ${t} WHERE symbol = 'ETH'`).get().n);
  fresh.exec("DELETE FROM forecast_outcomes WHERE symbol = 'ETH'");
  assert.deepEqual(orphans(), had); assert.ok(had[0] > 0 && had[1] > 0);
});
