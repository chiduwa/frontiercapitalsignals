// Local, read-only replay on E061 Binance perpetual hourly CSVs.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { walkForwardAsset } from './adaptive-model.mjs';
import { cryptoStates, regimeAnchors, replayCorrections, replaySizes } from './crypto-regime.mjs';

const symbols = 'BTC ETH SOL XRP XLM HYPE HBAR ARB DOT ADA LINK LTC FIL ETC AVAX BNB TRX ZEC DOGE NEAR'.split(' ');
const asOf = '2026-12-19';
const day = d => Date.parse(d) / 86400000;
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const round = x => Math.round(x * 1e6) / 1e6;
function daily(symbol) {
  const csv = gunzipSync(readFileSync(join(process.argv[2], symbol + '.csv.gz'))).toString().trim().split(/\r?\n/);
  if (csv.shift() !== 't,o,h,l,c,q') throw new Error('Unexpected columns');
  const days = new Map();
  for (const line of csv) {
    const [ts, , , , c, q] = line.split(','), date = ts.slice(0, 10);
    if (date >= asOf) continue;
    const row = days.get(date) || { date, hours: [], volume: 0 };
    row.hours.push(Number(ts.slice(11, 13)));
    row.close = +c;
    row.volume += +q;
    days.set(date, row);
  }
  return [...days.values()].filter(r => r.hours.length === 24 && r.hours.every((h, i) => h === i))
    .map(({ date, close, volume }) => ({ date, close, volume }));
}
const panel = new Map(symbols.map(s => [s, daily(s)]));
if (process.argv[3] === '--panel') {
  console.log(JSON.stringify([...panel].map(([symbol, bars]) => ({ symbol, assetClass: 'crypto', bars }))));
  process.exitCode = 0;
} else {
  run();
}

function run() {
  const benchmark = panel.get('BTC'), btc = cryptoStates(benchmark, asOf);
  const changes = [], switchDetails = [];
  const data = { 1: [], 7: [] };
  for (const [symbol, bars] of panel) {
    const own = cryptoStates(bars, asOf);
    const switches = [...own.values()].filter(s => s.date === s.since && s.regime !== 'neutral');
    const flips = switches.filter((s, i) => i && s.regime !== switches[i - 1].regime);
    const mature = flips.filter(s => day(s.date) + 14 < day(asOf));
    for (const s of mature) {
      // Lag relative to a trailing extreme is descriptive only. The extreme
      // need not be the pivot, and each aligned coin can reflect the same event.
      const i = bars.findIndex(b => b.date === s.date);
      const window = bars.slice(i - 59, i + 1);
      const pivot = window.reduce((a, b) => (s.regime === 'bull' ? b.close <= a.close : b.close >= a.close) ? b : a);
      switchDetails.push({ symbol, date: s.date, regime: s.regime, age: day(s.date) - day(pivot.date),
        move: Math.abs(100 * (bars[i].close / pivot.close - 1)),
        lost: bars.slice(i + 1, i + 15).some(b => own.get(b.date)?.regime !== s.regime) });
    }
    changes.push({ symbol, confirmedChanges: flips.length, mature: mature.length,
      reversed14: mature.filter(s => flips.some(t => t.date > s.date && day(t.date) - day(s.date) <= 14)).length,
      latest: switches.at(-1)?.date, mode: [...own.values()].at(-1)?.mode });
    for (const horizon of [1, 7]) {
      const result = walkForwardAsset(bars, { symbol, horizon, asOf, benchmark });
      const anchors = regimeAnchors(result, own, btc, asOf).filter(a => a.targetDate);
      const blind = replayCorrections(anchors, horizon, { blind: true });
      const rows = replayCorrections(anchors, horizon).map((r, i) => ({ ...r, blind: blind[i].predicted, zero: 0, symbol }));
      data[horizon].push({ anchors, rows });
    }
  }

  function byDate(rows, fn) {
    const dates = new Map();
    for (const r of rows) {
      const t = day(r.asOf);
      if (!dates.has(t)) dates.set(t, []);
      dates.get(t).push(fn(r));
    }
    return new Map([...dates].map(([d, xs]) => [d, mean(xs)]));
  }
  const loss = (r, key) => Math.abs(r[key] - r.actualPct);
  function stats(rows) {
    const delta = byDate(rows, r => loss(r, 'predicted') - loss(r, 'base'));
    const avg = mean([...delta.values()]);
    let v = 0;
    for (const [t, x] of delta) {
      v += (x - avg) ** 2;
      for (let k = 1; k <= 28; k++) {
        if (delta.has(t - k)) v += 2 * (1 - k / 29) * (x - avg) * (delta.get(t - k) - avg);
      }
    }
    const width = 1.96 * Math.sqrt(Math.max(0, v)) / delta.size;
    const ma = key => round(mean([...byDate(rows, r => loss(r, key)).values()]));
    const acc = key => round(mean([...byDate(rows, r => +(Math.sign(r[key]) === Math.sign(r.actualPct))).values()]));
    return { n: rows.length, dates: delta.size, applied: rows.filter(r => r.reason === 'applied').length,
      ridge: ma('base'), adjusted: ma('predicted'), blind: ma('blind'), zero: ma('zero'), ungated: ma('proposed'),
      delta: round(avg), ci95: [round(avg - width), round(avg + width)], ridgeSign: acc('base'), adjustedSign: acc('predicted') };
  }
  function split(rows, fn) {
    return Object.fromEntries([...new Set(rows.map(fn))].map(k => [k, stats(rows.filter(r => fn(r) === k))]));
  }
  let seed = 20261219;
  function placebo(sets, horizon) {
    // Retrospective negative control only. Shuffle the paired state labels
    // together within each series, leaving scale and returns in real order.
    const draws = [];
    for (let n = 0; n < 99; n++) {
      const all = [];
      for (const { anchors } of sets) {
        const copy = anchors.slice();
        for (let i = copy.length - 1; i > 0; i--) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const j = Math.floor(seed / 2 ** 32 * (i + 1));
          [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        const shuffled = anchors.map((a, i) => ({ ...a, btc: copy[i].btc,
          asset: { ...copy[i].asset, dailyVolPct: a.asset.dailyVolPct } }));
        for (const r of replayCorrections(shuffled, horizon)) all.push(r);
      }
      draws.push(mean([...byDate(all, r => loss(r, 'predicted') - loss(r, 'base')).values()]));
    }
    return draws.sort((a, b) => a - b);
  }
  function sizeStats(rows) {
    const metrics = { n: rows.length };
    for (const key of ['fixed', 'volatility', 'conditional']) {
      const score = fn => round(mean([...byDate(rows, r => fn(Math.abs(r.actualPct), ...r.estimate[key])).values()]));
      metrics[key] = { mae: score((m, q) => Math.abs(m - q)),
        pinball80: score((m, _, q) => (m - q) * (m > q ? .8 : -.2)),
        coverage: score((m, _, q) => Number(m <= q)) };
    }
    return metrics;
  }
  function median(xs) {
    xs.sort((a, b) => a - b);
    return round((xs[Math.floor(xs.length / 2)] + xs[Math.ceil(xs.length / 2) - 1]) / 2);
  }
  const lag = {};
  for (const mode of ['bull', 'bear']) {
    const events = switchDetails.filter(s => s.regime === mode);
    lag[mode] = { n: events.length, lost14: events.filter(s => s.lost).length,
      medianDaysFrom60dExtreme: median(events.map(s => s.age)), medianMoveFrom60dExtreme: median(events.map(s => s.move)) };
  }
  const output = { asOf, changes, lag };
  for (const h of [1, 7]) {
    const rows = data[h].flatMap(a => a.rows);
    const sizes = data[h].flatMap(a => replaySizes(a.anchors, h)).filter(r => r.estimate);
    const size = { full: sizeStats(sizes), recent: sizeStats(sizes.filter(r => r.asOf >= '2026-10-19')),
      byBTC: Object.fromEntries([...new Set(sizes.map(r => r.btc.mode))].map(k => [k, sizeStats(sizes.filter(r => r.btc.mode === k))])) };
    const shuffled = placebo(data[h], h);
    const full = stats(rows);
    const delta = mean([...byDate(rows, r => loss(r, 'predicted') - loss(r, 'base')).values()]);
    output[h] = { full, size, placebo: { asGoodOrBetter: shuffled.filter(x => x <= delta).length,
      q05: round(shuffled[4]), median: round(shuffled[49]), q95: round(shuffled[94]) },
      byYear: split(rows, r => r.asOf.slice(0, 4)), byBTC: split(rows, r => r.btc.mode),
      byGate: split(rows, r => r.reason), byAsset: split(rows, r => r.symbol),
      byCountertrend: split(rows, r => r.asset.countertrend || 'other'),
      recent: stats(rows.filter(r => r.asOf >= '2026-10-19')) };
  }
  console.log(JSON.stringify(output, null, 2));
}
