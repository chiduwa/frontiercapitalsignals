// Score a stored forecast against the latest completed target, independently
// of today's reconstructed history. Read only. No path into model weights.
import { ADAPTIVE_VERSION, validateBars } from './adaptive-model.mjs';
import { REGIME_VERSION } from './crypto-regime.mjs';
const DAY = 86400000;
const utc = ms => new Date(ms).toISOString().slice(0, 10);

export async function scoreIssuedCrypto(env, panel, asOf, query) {
  const closeTime = Date.parse(asOf);
  const target = utc(closeTime - DAY);
  const prices = new Map(panel.filter(a => a.assetClass === 'crypto').map(a => {
    const { bars } = validateBars(a.bars, { asOf });
    return [a.symbol, new Map(bars.slice(-8).map(b => [b.date, b.close]))];
  }));
  const rows = [], skipped = { missingTarget: 0, invalid: 0, duplicate: 0 };
  for (const horizon of [1, 7]) {
    const issue = utc(closeTime - horizon * DAY);
    const anchor = utc(closeTime - (horizon + 1) * DAY);
    const forecasts = await query(env, `SELECT r.run_id, r.created_at, s.symbol,
      json_extract(s.snapshot_json, '$.forecast.referencePrice') AS price,
      json_extract(s.snapshot_json, '$.regimeStudy.forecast') AS saved
      FROM adaptive_research_runs r JOIN adaptive_research_snapshots s ON s.run_id = r.run_id
      WHERE r.model_version = ? AND r.created_at >= ? AND r.created_at < ?
        AND r.as_of = ? AND s.asset_class = 'crypto' AND s.horizon = ?
        AND json_extract(s.snapshot_json, '$.regimeStudy.version') = ?
        AND json_extract(s.snapshot_json, '$.regimeStudy.forecast') IS NOT NULL
      ORDER BY r.created_at, r.run_id`,
    [ADAPTIVE_VERSION, issue + 'T00:00:00.000Z', utc(Date.parse(issue) + DAY) + 'T00:00:00.000Z',
      issue, horizon, REGIME_VERSION]);
    const used = new Set();
    for (const row of forecasts) {
      if (used.has(row.symbol)) { skipped.duplicate++; continue; }
      const f = JSON.parse(row.saved);
      if (f?.asOf !== anchor || !Number.isFinite(row.price) || row.price <= 0 ||
          !Number.isFinite(f.base) || !Number.isFinite(f.predicted) || !(Date.parse(row.created_at) < closeTime)) {
        skipped.invalid++;
        continue;
      }
      used.add(row.symbol);
      const points = prices.get(row.symbol), close = points?.get(target);
      if (!close) { skipped.missingTarget++; continue; }
      const actual = (close / row.price - 1) * 100;
      rows.push({ symbol: row.symbol, horizon, runId: row.run_id, createdAt: row.created_at, anchor, target,
        referenceChanged: points.get(anchor) !== row.price, mode: f.asset?.mode, reason: f.reason,
        base: f.base, predicted: f.predicted, actual,
        baseError: Math.abs(f.base - actual), error: Math.abs(f.predicted - actual) });
    }
  }
  return { version: REGIME_VERSION, asOf, actionable: false, skipped, rows,
    limitations: ['Close-to-close targets include time before publication. No execution returns.',
      'Successive daily reports have overlapping weekly windows. Keep one fixed weekday for weekly inference.'] };
}
