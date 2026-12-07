// Near/at forecast-low events (hourly-close detection) with activity and move-size features known at the alert.
import { readFileSync, writeFileSync } from 'node:fs';
import { dayZoneForecast } from '../../../scripts/day-zones.mjs';
const H = 3600e3, D = 24 * H;
const DATA = process.env.NEARLOW_DATA || 'reports/near-low';
const SYMS = ['BTC','ETH','SOL','XLM','XRP','HYPE','HBAR','ARB'];
const SHUFFLE = process.argv.includes('--shuffle');
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const med = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return NaN; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2; };
function load(sym) {
  let rows = JSON.parse(readFileSync(`${DATA}/${sym}.json`)).map(r => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], qv: r[5] }));
  rows = rows.filter(b => b.o > 0 && b.l > 0 && b.h >= b.l);
  if (sym !== 'HYPE') rows = rows.filter(b => b.t >= Date.UTC(2018, 0, 1));
  if (SHUFFLE) {
    const r = rng(777 + sym.charCodeAt(0) * 13 + sym.length);
    const shapes = rows.map(b => [Math.log(b.h / b.o), Math.log(b.l / b.o), Math.log(b.c / b.o), b.qv]);
    for (let i = shapes.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [shapes[i], shapes[j]] = [shapes[j], shapes[i]]; }
    let p = rows[0].o;
    rows = rows.map((b, i) => { const [h, l, c, qv] = shapes[i]; const o = p; p = o * Math.exp(c); return { t: b.t, o, h: o * Math.exp(h), l: o * Math.exp(l), c: p, qv }; });
  }
  return rows;
}
const out = { events: [], base: [] };
for (const sym of SYMS) {
  const bars = load(sym); const idx = new Map(bars.map((b, i) => [b.t, i]));
  const firstDay = Math.ceil(bars[0].t / D) * D, lastDay = Math.floor(bars[bars.length - 1].t / D) * D - D;
  const at = (t) => { const i = idx.get(t); return i == null ? null : bars[i]; };
  for (let day = firstDay + 62 * D; day <= lastDay; day += D) {
    const i0 = idx.get(day); if (i0 == null) continue;
    const d24 = []; let ok = true;
    for (let h = 0; h < 24; h++) { const b = bars[i0 + h]; if (!b || b.t !== day + h * H) { ok = false; break; } d24.push(b); }
    if (!ok) continue;
    const z = dayZoneForecast(bars.slice(idx.get(day - 63 * D) ?? 0, i0 + 1), day + 30 * 60e3);
    if (!z) continue;
    // 30-day norms by hour of day (prior days only): hourly quote volume, cumulative volume, |hourly return|
    const hv = Array.from({ length: 24 }, () => []), cv = Array.from({ length: 24 }, () => []), ar = [];
    for (let k = 1; k <= 30; k++) {
      let acc = 0, okd = true; const dd = day - k * D;
      for (let h = 0; h < 24; h++) {
        const b = at(dd + h * H), p = at(dd + h * H - H);
        if (!b) { okd = false; break; }
        hv[h].push(b.qv); acc += b.qv; cv[h].push(acc);
        if (p) ar.push(Math.abs(Math.log(b.c / p.c)));
      }
      if (!okd) continue;
    }
    const hvMed = hv.map(med), cvMed = cv.map(med), hourSd = med(ar) * 1.4826;
    const medDownLog = Math.log(1 / (1 - z.medianDownPct / 100));
    const close = d24[23].c, unit = z.downLog, bottom = z.open * Math.exp(-unit);
    const stageClose = (name, frac) => {
      const level = z.open * Math.exp(-frac * unit);
      for (let i = 0; i < 24; i++) {
        const b = d24[i]; if (b.c > level) continue;
        const entry = b.c, lowAfter = i < 23 ? Math.min(...d24.slice(i + 1).map(x => x.l)) : entry;
        const further = Math.max(0, Math.log(entry / lowAfter));
        const f = (hrs) => { const x = bars[i0 + i + hrs]; return x && x.t === day + (i + hrs) * H ? x.c : NaN; };
        const prev = i > 0 ? d24[i - 1].c : (at(day - H) || {}).c;
        const vols = d24.slice(0, i + 1).map(x => x.qv);
        const cum = vols.reduce((a, x) => a + x, 0);
        const hourRatios = d24.slice(0, i + 1).map((x, h) => x.qv / hvMed[h]);
        out.events.push({ sym, date: day, stage: name, hour: i, unit,
          near: further <= 0.25 * unit, furtherU: further / unit, back: close > level,
          f24: Math.log(f(24) / entry), reachBottom: entry <= bottom || (i < 23 && lowAfter <= bottom), below: entry <= bottom,
          // activity, all known at the close of hour i
          volSoFar: cum / cvMed[i], hourVol: b.qv / hvMed[i], hourVolPrev: i > 0 ? d24[i - 1].qv / hvMed[i - 1] : NaN,
          volSoFarPrev: i > 0 ? (cum - b.qv) / cvMed[i - 1] : NaN,
          busiest: b.qv >= Math.max(...vols), busiestRatio: b.qv / hvMed[i] >= Math.max(...hourRatios) - 1e-12,
          // move size, known at the close of hour i
          fallMed: Math.log(z.open / entry) / medDownLog, vsMedDown: z.vsMedian.down,
          hourDropSd: prev ? Math.log(prev / b.c) / hourSd : NaN,
          rangeMed: Math.log(Math.max(...d24.slice(0, i + 1).map(x => x.h)) / entry) / medDownLog });
        return;
      }
    };
    stageClose('near', 0.75); stageClose('at', 1);
    for (let i = 0; i < 24; i++) { const e = d24[i].c, fb = bars[i0 + i + 24]; if (fb && fb.t === day + (i + 24) * H) out.base.push({ date: day, hour: i, f24: Math.log(fb.c / e) }); }
  }
  console.error(sym, 'done');
}
writeFileSync(SHUFFLE ? `${DATA}/ev2_shuffled.json` : `${DATA}/ev2.json`, JSON.stringify(out));
console.error('events', out.events.length);
