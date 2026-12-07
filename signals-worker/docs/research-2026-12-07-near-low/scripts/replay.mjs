// Replay of "close to today's forecast low" pushes, using the live dayZoneForecast.
import { readFileSync, writeFileSync } from 'node:fs';
import { dayZoneForecast } from '../../../scripts/day-zones.mjs';
const H = 3600e3, D = 24 * H;
const DATA = process.env.NEARLOW_DATA || 'reports/near-low';
const SYMS = ['BTC','ETH','SOL','XLM','XRP','HYPE','HBAR','ARB'];
const SHUFFLE = process.argv.includes('--shuffle');
const APPROACH = Number((process.argv.find(a => a.startsWith('--approach=')) || '--approach=0.75').split('=')[1]);

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function load(sym) {
  let rows = JSON.parse(readFileSync(`${DATA}/${sym}.json`)).map(r => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], qv: r[5] }));
  rows = rows.filter(b => b.o > 0 && b.l > 0 && b.h >= b.l);
  if (sym !== 'HYPE') rows = rows.filter(b => b.t >= Date.UTC(2018, 0, 1));
  if (SHUFFLE) {             // same bar shapes, random order: a random walk with this coin's hourly moves
    const r = rng(12345 + sym.length * 7 + sym.charCodeAt(0));
    const shapes = rows.map(b => [Math.log(b.h / b.o), Math.log(b.l / b.o), Math.log(b.c / b.o), b.qv]);
    for (let i = shapes.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [shapes[i], shapes[j]] = [shapes[j], shapes[i]]; }
    let p = rows[0].o;
    rows = rows.map((b, i) => { const [h, l, c, qv] = shapes[i]; const o = p; p = o * Math.exp(c); return { t: b.t, o, h: o * Math.exp(h), l: o * Math.exp(l), c: p, qv }; });
  }
  return rows;
}

const out = { events: [], base: [] };
for (const sym of SYMS) {
  const bars = load(sym);
  const idx = new Map(bars.map((b, i) => [b.t, i]));
  const firstDay = Math.ceil(bars[0].t / D) * D;
  const lastDay = Math.floor(bars[bars.length - 1].t / D) * D - D;   // complete days only
  let k = 0;
  for (let day = firstDay + 62 * D; day <= lastDay; day += D) {
    const i0 = idx.get(day); if (i0 == null) continue;
    const day24 = []; let ok = true;
    for (let h = 0; h < 24; h++) { const b = bars[i0 + h]; if (!b || b.t !== day + h * H) { ok = false; break; } day24.push(b); }
    if (!ok) continue;
    const lo = idx.get(day - 63 * D) ?? 0;
    const z = dayZoneForecast(bars.slice(lo, i0 + 1), day + 30 * 60e3);
    if (!z) continue;
    k++;
    const unit = z.downLog;
    const fwd = (iAlert, hrs) => { const b = bars[i0 + iAlert + hrs - 1]; return b && b.t === day + (iAlert + hrs - 1) * H ? b.c : NaN; };
    const minLow = (from, n) => { let m = Infinity; for (let j = from; j < from + n; j++) { const b = bars[i0 + j]; if (!b || b.t !== day + j * H) return NaN; m = Math.min(m, b.l); } return m; };
    const close = day24[23].c;
    const stage = (name, frac, mode) => {
      const level = z.open * Math.exp(-frac * unit);
      for (let i = 0; i < 24; i++) {
        const b = day24[i];
        let entry;
        if (mode === 'close') { if (i < 17 || b.c > level) continue; entry = b.c; }
        else { if (b.l > level) continue; entry = Math.min(level, b.o); }
        const lowAfter = mode === 'close' ? (i < 23 ? Math.min(...day24.slice(i + 1).map(x => x.l)) : entry) : Math.min(...day24.slice(i).map(x => x.l));
        const further = Math.max(0, Math.log(entry / lowAfter));
        const bottomLevel = z.open * Math.exp(-unit);
        out.events.push({ sym, date: day, k, stage: name, hour: i, unit,
          near: further <= 0.25 * unit, furtherU: further / unit, furtherPct: (1 - lowAfter / entry) * 100,
          back: close > level, drift: Math.log(close / entry),
          f4: Math.log(fwd(i, 4) / entry), f24: Math.log(fwd(i, 24) / entry),
          mae24: Math.log(entry / minLow(i, 24)),
          reachBottom: Math.min(...day24.slice(i).map(x => x.l)) <= bottomLevel,
          openToEntry: Math.log(entry / z.open) });
        return;
      }
    };
    stage('repro_close_bottom', 1, 'close');
    const stageClose = (name, frac) => {
      const level = z.open * Math.exp(-frac * unit), bottomLevel = z.open * Math.exp(-unit);
      for (let i = 0; i < 24; i++) {
        const b = day24[i]; if (b.c > level) continue;
        const entry = b.c;
        const lowAfter = i < 23 ? Math.min(...day24.slice(i + 1).map(x => x.l)) : entry;
        const further = Math.max(0, Math.log(entry / lowAfter));
        const fb = (hrs) => { const x = bars[i0 + i + hrs]; return x && x.t === day + (i + hrs) * H ? x.c : NaN; };
        out.events.push({ sym, date: day, k, stage: name, hour: i, unit,
          near: further <= 0.25 * unit, furtherU: further / unit, furtherPct: (1 - Math.min(entry, lowAfter) / entry) * 100,
          back: close > level, drift: Math.log(close / entry),
          f4: Math.log(fb(4) / entry), f24: Math.log(fb(24) / entry),
          mae24: Math.log(entry / minLow(i + 1, 24)),
          reachBottom: entry <= bottomLevel || (i < 23 && lowAfter <= bottomLevel),
          belowBottomAtAlert: entry <= bottomLevel,
          distToBottomPct: (entry / bottomLevel - 1) * 100,
          openToEntry: Math.log(entry / z.open) });
        return;
      }
    };
    stageClose('approach_close', APPROACH);
    stageClose('bottom_close', 1);
    stage('approach', APPROACH, 'touch');
    stage('bottom', 1, 'touch');
    // Base: every hour of the day, entry at the hour's close.
    for (let i = 0; i < 24; i++) {
      const e = day24[i].c; const f24b = bars[i0 + i + 24];
      if (!f24b || f24b.t !== day + (i + 24) * H) continue;
      out.base.push({ sym, date: day, hour: i, f24: Math.log(f24b.c / e), drift: Math.log(close / e) });
    }
  }
  console.error(sym, 'days', k);
}
writeFileSync(SHUFFLE ? `${DATA}/events_shuffled.json` : `${DATA}/events_${APPROACH}.json`, JSON.stringify(out));
console.error('events', out.events.length, 'base', out.base.length);
