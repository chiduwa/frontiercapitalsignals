// Parallel to ridge. Never changes the forecaster, its residual bands, its
// outcome ledger or the evidence used by the live direction gate.
import { validateBars } from './adaptive-model.mjs';
import { alignDailyResearchBars } from './archive-policy.mjs';

export const REGIME_VERSION = 'crypto-regime-v1';
const DAY = 86400000;
const day = d => Date.parse(d) / DAY;
const clamp = (x, cap) => Math.max(-cap, Math.min(cap, x));
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

export function cryptoStates(input, asOf) {
  // Ambiguous closes cannot establish a trend. Require a clean window again
  // after a hole. Learned error histories are independent of this detector.
  const aligned = alignDailyResearchBars(input);
  const seen = new Set(), duplicates = new Set();
  for (const { date } of aligned) {
    if (seen.has(date)) duplicates.add(date);
    seen.add(date);
  }
  const { bars } = validateBars(aligned.filter(b => !duplicates.has(b.date)), { asOf });
  const states = new Map();
  let regime = 'neutral', prior = null, streak = 0, since = null;
  for (let i = 69; i < bars.length; i++) {
    const { date, close } = bars[i];
    if (day(date) - day(bars[i - 69].date) !== 69) {
      regime = 'neutral';
      prior = since = null;
      streak = 0;
      continue;
    }
    const sma = end => mean(bars.slice(end - 49, end + 1).map(b => b.close));
    const avg = sma(i);
    const distance = Math.log(close / avg), slope = Math.log(avg / sma(i - 20));
    let sum = 0, ewma = 0;
    for (let j = i - 59; j <= i; j++) {
      const square = Math.log(bars[j].close / bars[j - 1].close) ** 2;
      sum += square;
      ewma = .94 * ewma + .06 * square;
    }
    const ewmaVolPct = 100 * Math.max(.01, Math.sqrt(ewma / (1 - .94 ** 60)));
    const vol = Math.max(0.01, Math.sqrt(sum / 60));
    const candidate = distance > vol / 2 && slope > vol / 4 ? 'bull'
      : distance < -vol / 2 && slope < -vol / 4 ? 'bear' : 'neutral';
    streak = candidate === prior ? streak + 1 : 1;
    prior = candidate;
    const required = candidate === 'neutral' ? 5 : 3;
    if (candidate !== regime && streak >= required) {
      regime = candidate;
      since = date;
    }
    const move = Math.log(close / bars[i - 3].close);
    const fast = move >= vol ? 'up' : move <= -vol ? 'down' : 'quiet';
    const countertrend = regime === 'bear' && fast === 'up' ? 'rally'
      : regime === 'bull' && fast === 'down' ? 'pullback' : null;
    states.set(date, { date, regime, since, candidate, streak, required,
      mode: candidate === regime ? regime : 'transition', fast, countertrend,
      move3Pct: Math.expm1(move) * 100, distancePct: Math.expm1(distance) * 100,
      slopePct: Math.expm1(slope) * 100, dailyVolPct: vol * 100, ewmaVolPct });
  }
  return states;
}

function massAt(cell, date) {
  return cell ? cell.mass * 2 ** (-(day(date) - day(cell.date)) / 365) : 0;
}

// Feed the exact non-overlapping, scored ridge anchors, then today's open
// forecast. The stored labels and proposal are those available at issuance.
export function replayCorrections(anchors, horizon, { blind = false } = {}) {
  const cells = new Map(), gains = [], rows = [], pending = [];
  let trainedThrough = null, previous = null;
  for (const a of anchors) {
    if (!a.asset || !a.btc) continue;
    if (previous && previous.targetDate > a.asOf) throw new Error('Overlapping anchors');
    // Weekly anchors can share an endpoint. Hold that observation back
    // until strictly after maturity, even when running from a full archive.
    while (pending.length && pending[0].targetDate < a.asOf) {
      const f = pending.shift();
      const error = clamp((f.actualPct - f.base) / f.scale, 2);
      for (const key of f.keys) {
        const old = cells.get(key), mass = massAt(old, f.targetDate);
        cells.set(key, { date: f.targetDate, mass: mass + 1,
          average: ((old?.average ?? 0) * mass + error) / (mass + 1) });
      }
      if (f.eligible) {
        gains.push(Math.abs(f.actualPct - f.base) - Math.abs(f.actualPct - f.proposed));
        if (gains.length > 40) gains.shift();
      }
      trainedThrough = f.targetDate;
    }
    const keys = blind ? ['all'] : ['asset/' + a.asset.mode, 'btc/' + a.btc.mode,
      'fast/' + (a.asset.countertrend || a.asset.fast)];
    const evidence = keys.map(key => {
      const cell = cells.get(key), mass = massAt(cell, a.asOf);
      return { key, mass, correction: mass >= 12 ? cell.average * mass / (mass + 24) : null };
    });
    const adjustments = evidence.map(e => e.correction).filter(Number.isFinite);
    const scale = a.asset.dailyVolPct * Math.sqrt(horizon);
    const cap = Math.min(scale / 4, Math.sqrt(horizon));
    const proposed = a.base + clamp((mean(adjustments) ?? 0) * scale, cap);
    const gain = mean(gains), recentGain = mean(gains.slice(-12));
    const reason = !adjustments.length ? 'sparse' : gains.length < 12 ? 'learning'
      : gain > 0 && recentGain > 0 ? 'applied' : 'underperforming';
    const row = { ...a, keys, scale, cap, evidence, eligible: !!adjustments.length,
      proposed, reason, predicted: reason === 'applied' ? proposed : a.base,
      trainedThrough, gate: { count: gains.length, gain, recentGain } };
    rows.push(row);
    if (a.targetDate) {
      if (day(a.targetDate) - day(a.asOf) !== horizon || !Number.isFinite(a.actualPct)) throw new Error('Bad target');
      pending.push(row);
      previous = row;
    }
  }
  return rows;
}

export function regimeAnchors(result, own, benchmark, asOf) {
  const anchors = result.outcomes.map(o => ({
    asOf: o.asOf, targetDate: o.targetDate, actualPct: o.actualPct,
    base: o.predictedPct, asset: own.get(o.asOf), btc: benchmark.get(o.asOf)
  })).filter(a => a.asset && a.btc);
  const f = result.forecast;
  if (f?.status === 'shadow' && day(asOf) - day(f.asOf) === 1 && own.has(f.asOf) && benchmark.has(f.asOf)) {
    anchors.push({ asOf: f.asOf, base: f.expectedReturnPct, asset: own.get(f.asOf), btc: benchmark.get(f.asOf) });
  }
  return anchors;
}

export function regimeStudy(result, own, benchmark, asOf) {
  const anchors = regimeAnchors(result, own, benchmark, asOf);
  const rows = replayCorrections(anchors, result.horizon);
  const blind = replayCorrections(anchors, result.horizon, { blind: true });
  const sizes = replaySizes(anchors, result.horizon);
  const forecast = rows.length && !rows.at(-1).targetDate ? rows.pop() : null;
  const error = key => mean(rows.map(r => Math.abs(r[key] - r.actualPct)));
  const yesterday = new Date(Date.parse(asOf) - DAY).toISOString().slice(0, 10);
  return {
    version: REGIME_VERSION, actionable: false, status: forecast ? 'shadow' : 'unavailable',
    asset: own.get(yesterday) ?? null, btc: benchmark.get(yesterday) ?? null,
    size: forecast ? sizes.at(-1)?.estimate ?? null : null,
    forecast: forecast && { ...forecast, actionable: false },
    metrics: { n: rows.length, applied: rows.filter(r => r.reason === 'applied').length,
      baselineMaePct: error('base'), adjustedMaePct: error('predicted'),
      blindMaePct: mean(rows.map((r, i) => Math.abs(blind[i].predicted - r.actualPct))) }
  };
}

// Magnitudes are absolute terminal returns, never intraday high/low bounds.
function quantiles(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return [sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    sorted[Math.ceil(sorted.length * .8) - 1]];
}

export function replaySizes(anchors, horizon) {
  const pending = [], history = [], rows = [];
  for (const a of anchors) {
    if (!a.asset || !a.btc) continue;
    if (pending.length && pending.at(-1).targetDate > a.asOf) throw new Error('Overlapping anchors');
    while (pending.length && pending[0].targetDate < a.asOf) {
      history.push(pending.shift());
      if (history.length > 90) history.shift();
    }
    const scale = a.asset.ewmaVolPct * Math.sqrt(horizon);
    const labels = [a.asset.mode, a.btc.mode, a.asset.countertrend || a.asset.fast];
    let estimate = null;
    if (history.length >= 30 && scale > 0) {
      const fixed = quantiles(history.map(f => f.move));
      const volatility = quantiles(history.map(f => f.normalized)).map(q => q * scale);
      const groups = labels.map((label, i) => {
        const sample = history.filter(f => f.labels[i] === label);
        const n = sample.length;
        if (n < 12) return { label, n, values: null };
        const values = quantiles(sample.map(f => f.normalized))
          .map((q, j) => (n * scale * q + 24 * volatility[j]) / (n + 24));
        return { label, n, values };
      });
      const usable = groups.filter(g => g.values);
      const conditional = volatility.map((v, j) => mean(usable.map(g => g.values[j])) ?? v);
      estimate = { actionable: false, units: 'absolute-close-return-pct', quantiles: [.5, .8],
        n: history.length, trainedThrough: history.at(-1).targetDate, fixed, volatility, conditional, groups };
    }
    rows.push({ ...a, estimate });
    if (a.targetDate && scale > 0) {
      const move = Math.abs(a.actualPct);
      if (day(a.targetDate) - day(a.asOf) !== horizon || !Number.isFinite(move)) throw new Error('Bad target');
      pending.push({ move, normalized: move / scale, labels, targetDate: a.targetDate });
    }
  }
  return rows;
}
