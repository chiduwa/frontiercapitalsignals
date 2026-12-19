import test from 'node:test';
import assert from 'node:assert/strict';
import { cryptoStates, regimeStudy, replayCorrections, replaySizes } from './scripts/crypto-regime.mjs';
import { walkForwardAsset } from './scripts/adaptive-model.mjs';
import { buildAdaptiveReport, reportMarkdown } from './scripts/adaptive-research.mjs';

const date = i => new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10);
function bars(n, change) {
  let price = 100;
  return Array.from({ length: n }, (_, i) => ({ date: date(i), close: price *= Math.exp(change(i)) }));
}
const wave = i => (Math.floor(i / 120) % 2 ? .01 : -.01) + .002 * Math.sin(i);

test('one-day shocks and two-day countertrends do not switch a persistent market', () => {
  for (const sign of [-1, 1]) {
    const input = bars(140, i => sign * (i === 120 ? -.35 : i === 121 ? .35 : i === 130 || i === 131 ? -.04 : .01));
    const states = cryptoStates(input, date(140));
    const original = sign === 1 ? 'bull' : 'bear';
    assert.equal(states.get(date(120)).mode, 'transition');
    assert.equal(states.get(date(120)).countertrend, sign === 1 ? 'pullback' : 'rally');
    for (let i = 119; i < 140; i++) assert.equal(states.get(date(i)).regime, original);
  }
});

test('both sustained changes confirm only on the third qualifying close and flat prices clear the bias', () => {
  const input = bars(410, i => i < 130 ? -.01 : i < 240 ? .01 : i < 330 ? -.01 : 0);
  const states = cryptoStates(input, date(410));
  for (const [i, trend] of [[120, 'bear'], [230, 'bull'], [320, 'bear'], [409, 'neutral']]) {
    const s = states.get(date(i));
    assert.equal(s.regime, trend);
    assert.equal(states.get(s.since).streak, trend === 'neutral' ? 5 : 3);
    const prev = states.get(new Date(Date.parse(s.since) - 86400000).toISOString().slice(0,10));
    assert.equal(prev.mode, 'transition');
    assert.notEqual(prev.regime, trend);
  }
});

test('incomplete bars, calendar gaps, invalid and duplicate closes cannot confirm a move', () => {
  const input = bars(360, wave);
  const at = b => cryptoStates(b, date(200)).get(date(199));
  assert.deepEqual(at(input), at(input.slice(0, 200)));
  assert.equal(at([...input, input[180]]), undefined);
  assert.equal(at(input.map((r, i) => i === 175 ? { ...r, close: 0 } : r)), undefined);
  const gap = input.filter((_, i) => i !== 180);
  assert.equal(at(gap), undefined);
  assert.equal(cryptoStates(gap, date(360)).get(date(350)).regime, 'bear');
});

const fixture = (n, h = 1) => Array.from({ length: n }, (_, i) => {
  const mode = i < 90 || i >= 180 ? 'bear' : 'bull';
  return { asOf: date(i * h), targetDate: date((i + 1) * h), base: 0,
    actualPct: mode === 'bull' ? 4 : -4,
    asset: { mode, fast: mode === 'bull' ? 'up' : 'down', dailyVolPct: 8 }, btc: { mode } };
});

test('state changes route forecasts to independent histories, including re-entry without reset', () => {
  const rows = replayCorrections(fixture(220), 1);
  assert.equal(rows[89].predicted, -1);
  assert.equal(rows[90].reason, 'sparse');
  assert.equal(rows[90].predicted, 0);
  assert.equal(rows[179].predicted, 1);
  assert.equal(rows[180].predicted, -1);
  assert.ok(rows[180].evidence[0].mass > 50);
  for (const r of rows) assert.ok(Math.abs(r.predicted - r.base) <= r.cap);
});

test('a failed proposal turns itself off, keeps scoring and can recover', () => {
  // Hold the original regime constant through recovery. Fifteen clipped
  // shocks still weigh on the 40-trial gate long after their last target.
  const anchors = fixture(90).concat(fixture(120).slice(90).map(r => ({
    ...r, actualPct: -4, asset: fixture(1)[0].asset, btc: { mode: 'bear' }
  })));
  for (let i = 40; i < 55; i++) anchors[i].actualPct = 1000;
  const rows = replayCorrections(anchors, 1);
  assert.equal(rows[39].reason, 'applied');
  assert.equal(rows[49].reason, 'underperforming');
  assert.equal(rows[49].predicted, rows[49].base);
  assert.equal(rows[89].reason, 'underperforming');
  assert.equal(rows.at(-1).reason, 'applied');
});

test('future errors, including a target on the issue date, never leak at either horizon', () => {
  for (const h of [1, 7]) {
    const input = fixture(80, h);
    const before = replayCorrections(input, h);
    const altered = input.map((r, i) => i < 39 ? r : { ...r, actualPct: 10 });
    const after = replayCorrections(altered, h);
    for (const key of ['predicted', 'evidence', 'gate']) assert.deepEqual(before[40][key], after[40][key]);
    assert.notDeepEqual(before[41].evidence, after[41].evidence);
    assert.ok(before.every(r => !r.trainedThrough || r.trainedThrough < r.asOf));
    assert.throws(() => replayCorrections([input[0], input[0]], h), /Overlapping/);
  }
});

test('the daily job preserves ridge and separates asset divergence, stale benchmarks and restarts', () => {
  const input = bars(720, wave), btc = bars(720, i => -wave(i));
  const panel = [{ assetClass: 'crypto', symbol: 'BTC', bars: btc },
    { assetClass: 'crypto', symbol: 'ETH', bars: input }];
  const asOf = date(720), now = asOf + 'T09:00:00Z';
  const report = buildAdaptiveReport(panel, { asOf, now });
  assert.equal(report.summary.regimeStudy.available, 4);
  assert.equal(report.summary.regimeStudy.errors, 0);
  assert.deepEqual(buildAdaptiveReport(panel, { asOf, now }), report);
  assert.match(reportMarkdown(report), /Crypto regime comparison/);
  for (const a of report.assets.filter(a => a.symbol === 'ETH')) {
    const result = walkForwardAsset(input, { symbol: 'ETH', horizon: a.horizon, benchmark: btc, asOf });
    assert.deepEqual(result.forecast, a.forecast);
    assert.deepEqual(result.metrics, a.metrics);
    const study = a.regimeStudy;
    assert.equal(study.asset.mode, 'bull');
    assert.equal(study.btc.mode, 'bear');
    assert.equal(study.forecast.base, a.forecast.expectedReturnPct);
    assert.equal(study.forecast.actionable, false);
    assert.equal(regimeStudy(result, cryptoStates(input, asOf), cryptoStates(btc.slice(0, -1), asOf), asOf).forecast, null);
    assert.equal(regimeStudy(result, cryptoStates(input, asOf), cryptoStates(btc, asOf), date(721)).forecast, null);
  }
});

test('movement estimates use only earlier settlements and respond to volatility without training on it twice', () => {
  for (const h of [1, 7]) {
    const input = fixture(80, h).map(r => ({ ...r, asset: { ...r.asset, ewmaVolPct: 2 } }));
    const rows = replaySizes(input, h);
    assert.equal(rows[30].estimate, null);
    assert.equal(rows[31].estimate.n, 30);
    assert.equal(rows[31].estimate.trainedThrough, input[29].targetDate);
    const changed = input.map((r, i) => i < 30 ? r : { ...r, actualPct: 1000 });
    assert.deepEqual(replaySizes(changed, h)[31].estimate, rows[31].estimate);
    input[31].asset.ewmaVolPct *= 2;
    const size = replaySizes(input, h)[31].estimate;
    assert.equal(size.fixed[0], 4);
    assert.equal(size.conditional[0], 8);
    assert.equal(size.actionable, false);
  }
});

test('fresh run timestamps cannot pass old market inputs as current', async () => {
  const { loadAdaptiveHealth } = await import('./scripts/adaptive-research.mjs');
  const panel = [{ assetClass: 'crypto', symbol: 'BTC', bars: bars(600, wave) }];
  const created_at = date(601) + 'T22:00:00Z';
  const stale = buildAdaptiveReport(panel, { asOf: date(601), now: created_at });
  assert.equal(stale.summary.freshForecasts, 0);
  assert.equal(stale.summary.regimeStudy.market, null);
  const fresh = buildAdaptiveReport(panel, { asOf: date(600) });
  const health = await loadAdaptiveHealth({}, Date.parse(date(601)), async () => [{
    created_at: date(600) + 'T22:00:00Z', summary_json: JSON.stringify(fresh.summary)
  }]);
  assert.equal(health.regimeStudy.market, null);
  assert.equal(health.regimeStudy.status, 'stale');
});

test('forward audit scores first stored forecast, excludes late and duplicate runs and retains original reference', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { persistAdaptiveReport } = await import('./scripts/adaptive-research.mjs');
  const { scoreIssuedCrypto } = await import('./scripts/crypto-forward.mjs');
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0041_adaptive_research.sql', import.meta.url), 'utf8'));
  const query = async (_, sql, params) => db.prepare(sql).all(...params);
  const batch = async (_, statements) => { for (const s of statements) db.prepare(s.sql).run(...s.params); };
  const input = bars(700, wave);
  const panel = [{ assetClass: 'crypto', symbol: 'BTC', bars: input }];
  for (const i of [693, 699]) {
    const report = buildAdaptiveReport(panel, { asOf: date(i), now: date(i) + 'T02:00:00.000Z' });
    await persistAdaptiveReport({}, report, { query, batch });
    for (const stamp of [date(i), date(700)]) {
      const copy = structuredClone(report);
      copy.runId += stamp;
      copy.summary.generatedAt = stamp + 'T04:00:00.000Z';
      copy.assets[0].regimeStudy.forecast.predicted = 999;
      await persistAdaptiveReport({}, copy, { query, batch });
    }
  }
  const original = input[698].close;
  input[698].close *= 2;
  const scored = await scoreIssuedCrypto({}, panel, date(700), query);
  assert.equal(scored.rows.length, 2);
  assert.equal(scored.skipped.duplicate, 2);
  assert.equal(scored.rows[0].referenceChanged, true);
  assert.equal(scored.rows[0].actual, (input[699].close / original - 1) * 100);
  assert.ok(scored.rows.every(r => r.predicted !== 999));
  input.pop();
  assert.equal((await scoreIssuedCrypto({}, panel, date(700), query)).skipped.missingTarget, 2);
  db.close();
});
