// Run from any directory: node replay-five-minute.mjs <Binance spot monthly ZIP directory> [BTC,ETH,...]
// The optional second argument replays other coins (NEAR, 2026-12-07) without changing the default seven.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { dayZoneForecast } from '../../../scripts/day-zones.mjs';
import { dayZoneActivity, dueDayZoneAlerts } from '../../../worker.js';

const symbols = process.argv[3] ? process.argv[3].split(',') : ['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HBAR', 'ARB'];
const directory = process.argv[2];
if (!directory) throw new Error('Provide the directory of Binance spot monthly 5m ZIPs (Oct 2024 through Dec 2025).');
const dayMs = 86_400_000, five = 300_000;
const events = [], coverage = {};
for (const symbol of symbols) {
  const days = new Map(), stats = { completeDays: 0, touchedForecast: 0, oldAt: 0, at: 0 };
  coverage[symbol] = stats;
  for (let month = Date.UTC(2024, 9); month < Date.UTC(2026, 0); ) {
    const date = new Date(month), ym = date.toISOString().slice(0, 7);
    const zip = join(directory, symbol + 'USDT-5m-' + ym + '.zip');
    for (const line of execFileSync('unzip', ['-p', zip], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim().split('\n')) {
      const row = line.split(','), raw = Number(row[0]), t = raw >= 1e15 ? raw / 1000 : raw;
      const day = Math.floor(t / dayMs) * dayMs;
      if (!days.has(day)) days.set(day, []);
      days.get(day).push({ t, o: +row[1], h: +row[2], l: +row[3], c: +row[4], qv: +row[7], trades: +row[8] });
    }
    month = date.setUTCMonth(date.getUTCMonth() + 1);
  }
  let history = [];
  for (const [day, bars] of days) {
    // Drop a gapped day both as a scored session and from the forecast history.
    if (bars.length !== 288 || !bars.every((b, i) => b.t === day + i * five)) continue;
    const date = new Date(day).toISOString().slice(0, 10);
    const zone = day >= Date.UTC(2025, 0) && dayZoneForecast([...history, { ...bars[0], h: bars[0].o, l: bars[0].o, c: bars[0].o, qv: 0 }], day);
    if (zone) {
      stats.completeDays++;
      const endLow = Math.min(...bars.filter(b => b.trades).map(b => b.l));
      if (endLow <= zone.bottom) stats.touchedForecast++;
      const zones = { date, bySymbol: { [symbol]: zone } };
      const fired = {}, oldFired = new Set(), volumes = Array(24).fill(0);
      let low = Infinity;
      // The final bar closes on the next UTC day. Its low counts in the outcome only.
      for (let i = 0; i < bars.length - 1; i++) {
        const bar = bars[i], now = bar.t + five, iso = new Date(now).toISOString();
        const hour = Math.floor((now - day) / 3600_000);
        volumes[Math.floor(i / 12)] += bar.qv;
        if (!bar.trades) continue;
        low = Math.min(low, bar.l);
        const price = bar.c, activity = dayZoneActivity(zone, volumes, hour);
        const quote = { price, dayLow: low, ...activity };
        const record = (stage) => {
          const later = bars.slice(i + 1).some(b => b.trades && b.l <= zone.bottom);
          events.push({ symbol, date, iso, stage, hour, price, gap: (price / endLow - 1) * 100, later });
        };
        // Original gate with the newest completed hour available immediately.
        const prev = hour - 1;
        if (prev >= 0 && price <= zone.open * (1 - zone.medianDownPct / 100)
            && (volumes[prev] >= 2 * zone.volumeNorms[prev].hour
              || volumes.slice(0, hour).reduce((a, b) => a + b, 0) >= 1.5 * zone.volumeNorms[prev].day)) {
          const stage = price <= zone.bottom ? 'oldAt' : price <= zone.open * Math.exp(-0.75 * zone.downLog) ? 'oldNear' : null;
          if (stage && !oldFired.has(stage)) {
            record(stage);
            oldFired.add(stage);
            if (stage === 'oldAt') { stats.oldAt++; oldFired.add('oldNear'); }
          }
        }
        for (const d of dueDayZoneAlerts(zones, {}, iso, fired, { [symbol]: quote })) {
          record(d.stage);
          if (d.stage === 'at') stats.at++;
          for (const key of d.claims) fired[key] = { price, at: iso };
        }
      }
    }
    for (let i = 0; i < bars.length; i += 12) {
      const group = bars.slice(i, i + 12);
      history.push({ t: group[0].t, o: group[0].o, h: Math.max(...group.map(b => b.h)), l: Math.min(...group.map(b => b.l)),
        c: group.at(-1).c, qv: group.reduce((v, b) => v + b.qv, 0) });
    }
    history = history.filter(b => b.t >= day - 62 * dayMs);
  }
}
function summarize(rows) {
  const gaps = rows.map(r => r.gap).sort((a, b) => a - b);
  const median = (gaps[Math.floor((gaps.length - 1) / 2)] + gaps[Math.floor(gaps.length / 2)]) / 2;
  const round = x => Math.round(x * 100) / 100;
  return { n: rows.length, medianGapPct: round(median), within1Count: gaps.filter(x => x <= 1).length, within1Pct: round(100 * gaps.filter(x => x <= 1).length / gaps.length),
    within2Pct: round(100 * gaps.filter(x => x <= 2).length / gaps.length),
    ...(rows[0]?.stage === 'near' && { laterTouchedForecastPct: round(100 * rows.filter(r => r.later).length / rows.length) }) };
}
const byStage = {};
for (const stage of ['oldNear', 'oldAt', 'near', 'at', 'lower']) {
  const rows = events.filter(r => r.stage === stage);
  byStage[stage] = { all: summarize(rows), before18: summarize(rows.filter(r => r.hour < 18)), after18: summarize(rows.filter(r => r.hour >= 18)) };
}
const touches = new Map(events.filter(r => r.stage === 'at').map(r => [r.date + r.symbol, r]));
const followups = events.filter(r => r.stage === 'lower');
const paired = followups.map(r => touches.get(r.date + r.symbol));
const old = events.filter(r => r.stage.startsWith('old'));
const alerts = events.filter(r => !r.stage.startsWith('old'));
console.log(JSON.stringify({ coverage, byStage, firstTouchOnFollowupDays: summarize(paired),
  oldGroupedPushes: new Set(old.map(r => r.iso)).size, coinAlerts: alerts.length, groupedPushes: new Set(alerts.map(r => r.iso)).size }, null, 2));
