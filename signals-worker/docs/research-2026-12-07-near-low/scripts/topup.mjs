import { readFileSync, writeFileSync } from 'node:fs';
import { binanceHourly, hyperliquidHourly } from '../../../scripts/day-zones.mjs';
const H = 3600e3;
const DATA = process.env.NEARLOW_DATA || 'reports/near-low';
for (const s of ['BTC','ETH','SOL','XLM','XRP','HYPE','HBAR','ARB']) {
  const rows = JSON.parse(readFileSync(`${DATA}/${s}.json`));
  const last = rows[rows.length - 1][0];
  let add = [];
  for (let from = last + H; from < Date.now() - H; ) {
    const page = s === 'HYPE' ? await hyperliquidHourly(s, from, Math.min(from + 4000 * H, Date.now())) : await binanceHourly(s, from);
    const fresh = page.filter(b => b.t >= from && b.t + H <= Date.now());
    if (!fresh.length) break;
    add.push(...fresh);
    from = fresh[fresh.length - 1].t + H;
    if (s !== 'HYPE') break; // binanceHourly already pages 3x1000
  }
  const out = rows.concat(add.map(b => [b.t, b.o, b.h, b.l, b.c, b.qv]));
  writeFileSync(`${DATA}/${s}.json`, JSON.stringify(out));
  console.log(s, 'added', add.length, 'last', new Date(out[out.length - 1][0]).toISOString());
}
