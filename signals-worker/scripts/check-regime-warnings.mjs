// Exploratory follow-up. Count first warnings, not every day of a run.
// This reads a local daily panel. There is no dependency from the model.
import { readFileSync } from 'node:fs';
import { cryptoStates } from './crypto-regime.mjs';
const panel = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const asOf = '2026-12-19';
const days = s => Date.parse(s.date) / 86400000;
function events(asset, regime, warning) {
  const states = [...cryptoStates(asset.bars, asOf).values()];
  const rows = [];
  let last = -Infinity;
  for (let i = 1; i + 30 < states.length; i++) {
    const s = states[i];
    if (s.regime !== regime || Boolean(s.countertrend) !== warning || days(s) - last < 30) continue;
    if (warning && states[i - 1].countertrend === s.countertrend) continue;
    const future = states.slice(i + 1, i + 31);
    if (days(future.at(-1)) - days(s) !== 30) continue;
    const opposite = regime === 'bear' ? 'bull' : 'bear';
    const flip = future.find(t => t.regime === opposite);
    rows.push({ symbol: asset.symbol, date: s.date, switchDays: flip && days(flip) - days(s),
      unchanged: future.every(t => t.regime === regime), opposite: future.at(-1).regime === opposite });
    last = days(s);
  }
  return rows;
}
for (const regime of ['bear', 'bull']) {
  for (const warning of [true, false]) {
    const rows = panel.flatMap(a => events(a, regime, warning));
    const switched = rows.filter(r => r.switchDays);
    console.log(JSON.stringify({ regime, warning, n: rows.length, dates: new Set(rows.map(r => r.date)).size,
      switched: switched.length, stillOpposite: rows.filter(r => r.opposite).length,
      sameThroughout: rows.filter(r => r.unchanged).length }));
  }
}
