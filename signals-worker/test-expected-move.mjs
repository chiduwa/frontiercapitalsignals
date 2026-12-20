// Expected move: the scale and curves against an independent calculation, the chance a price is reached, and the payload builder
// against a simulated exchange (failures, gaps, carry-over). Real candles were compared with lab E064's Python separately.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evidence, checkEvidence, EXPECTED_MOVE, EXPECTED_MOVE_COINS, hourlyScale, hourFactors, scaleAhead, reachChance, levelAt, coinMove, buildExpectedMove } from './scripts/expected-move.mjs';

const EVIDENCE = evidence(), HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.parse('2026-12-20T13:20:00Z');
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const normal = (r) => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r());
// n hourly bars ending with the bar that is open at `now`; vol(h) = size of the move in the bar closing at UTC hour h
function bars(n, { seed = 1, now = NOW, vol = () => 0.008, p0 = 100 } = {}) {
  const r = rng(seed), last = Math.floor(now / HOUR) * HOUR, out = []; let c = p0;
  for (let i = n - 1; i >= 0; i--) { const t = last - i * HOUR, o = c; c = o * Math.exp(vol(new Date(t + HOUR).getUTCHours()) * normal(r)); out.push({ t, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c }); }
  return out;
}

test('evidence: 99 rising quantiles per side, and a test record close to what the levels say', () => {
  assert.equal(EVIDENCE.experiment, 'E064');
  for (const h of ['4', '24']) {
    const x = EVIDENCE.horizons[h];
    for (const k of ['low_cdf', 'high_cdf']) { assert.equal(x[k].length, 99); assert.ok(x[k][0] > 0); for (let i = 1; i < 99; i++) assert.ok(x[k][i] >= x[k][i - 1]); }
    for (const [k, want, tol] of [['low50', 0.5, 0.03], ['high50', 0.5, 0.03], ['low20', 0.2, 0.02], ['high20', 0.2, 0.02], ['low05', 0.05, 0.01], ['high05', 0.05, 0.01]])
      assert.ok(Math.abs(x.test_rates[k] - want) <= tol, `${h}h ${k} ${x.test_rates[k]}`);
  }
});

test('a damaged evidence file is refused by name, inside the caller, not at import', () => {
  const copy = () => JSON.parse(JSON.stringify(EVIDENCE));
  for (const spoil of [(e) => e.horizons['24'].low_cdf.pop(), (e) => { e.horizons['4'].high_cdf[50] = null; }, (e) => { e.horizons['4'].high_cdf[50] = 0.0001; }, (e) => { delete e.horizons['24']; }]) {
    const e = copy(); spoil(e); assert.throws(() => checkEvidence(e), /expected-move evidence: bad/);
  }
  assert.throws(() => checkEvidence(null), /bad 4h low_cdf/);
});

test('hourlyScale is the root of 24 x the mean of the 24, 168 and 720 hour mean squares, and refuses short or broken input', () => {
  const c = bars(800).map((x) => x.c), r2 = c.map((x, i) => (i ? Math.log(x / c[i - 1]) ** 2 : 0)).reverse();
  const mean = (n) => r2.slice(0, n).reduce((a, b) => a + b) / n;
  assert.ok(Math.abs(hourlyScale(c) / Math.sqrt(8 * (mean(24) + mean(168) + mean(720))) - 1) < 1e-12);
  assert.ok(Number.isNaN(hourlyScale(c.slice(-720)))); assert.ok(hourlyScale(c.slice(-721)) > 0);
  const bad = c.slice(); bad[500] = NaN; assert.ok(Number.isNaN(hourlyScale(bad)));
  assert.ok(Number.isNaN(hourlyScale(new Array(721).fill(5))));
});

test('hourFactors find the busy hours, average one, skip gaps and need 90 days', () => {
  const b = bars(365 * 24 + 1, { vol: (h) => (h === 15 ? 0.016 : 0.008) }), f = hourFactors(b);
  assert.equal(f.length, 24); assert.equal(f.indexOf(Math.max(...f)), 15);
  assert.ok(f[15] / f[4] > 3 && f[15] / f[4] < 5, f.join(' '));
  assert.ok(Math.abs(f.reduce((a, x) => a + x) / 24 - 1) < 0.01);
  assert.equal(hourFactors(b.slice(-80 * 24)), null);
  const gap = b.filter((_, i) => i !== 5000), g = hourFactors(gap); assert.ok(Math.abs(g[15] - f[15]) < 0.05);
  assert.equal(scaleAhead(0.04, null, NOW, 4), NaN);
  const flat = new Array(24).fill(1); flat[15] = 4;                              // closes ahead of 13:00 are 14, 15, 16, 17
  assert.ok(Math.abs(scaleAhead(0.04, flat, Date.parse('2026-12-20T13:00:00Z'), 4) - 0.04 * Math.sqrt(7 / 4)) < 1e-15);
  assert.ok(Math.abs(scaleAhead(0.04, flat, Date.parse('2026-12-20T15:00:00Z'), 4) - 0.04) < 1e-15);
  assert.ok(Math.abs(scaleAhead(0.04, flat, Date.parse('2026-12-20T22:00:00Z'), 4) - 0.04) < 1e-15);   // wraps midnight
});

test('reachChance and levelAt are each other turned round, fall with distance and never claim certainty', () => {
  for (const h of [4, 24]) for (const side of ['low', 'high']) {
    const cdf = EVIDENCE.horizons[String(h)][`${side}_cdf`];
    for (const p of [0.5, 0.2, 0.05, 0.01]) {
      const L = levelAt(100, 0.04, p, side, h); assert.equal(L < 100, side === 'low');
      assert.ok(Math.abs(reachChance(Math.abs(Math.log(L / 100)) / 0.04, cdf) - p) < 1e-9, `${h} ${side} ${p}`);
    }
    let last = 1; for (let d = 0; d < 12; d += 0.01) { const p = reachChance(d, cdf); assert.ok(p <= last + 1e-12 && p > 0 && p <= 1); last = p; }
    assert.ok(reachChance(12, cdf) < 0.01);
  }
  assert.equal(reachChance(0, EVIDENCE.horizons['24'].low_cdf), 1); assert.ok(Number.isNaN(reachChance(NaN, EVIDENCE.horizons['24'].low_cdf)));
});

test('coinMove reads the last CLOSED hour, ignores the open bar, and refuses gaps and old data', () => {
  const b = bars(724), m = coinMove(b, NOW, new Array(24).fill(1));
  assert.equal(m.asOf, '2026-12-20T13:00:00.000Z'); assert.equal(m.ref, b.at(-2).c);
  assert.ok(Math.abs(m.scale24 - hourlyScale(b.slice(0, -1).map((x) => x.c))) < 1e-6); assert.equal(m.scale4, m.scale24);
  const open = b.map((x) => ({ ...x })); open.at(-1).c *= 3; open.at(-1).h *= 3; assert.deepEqual(coinMove(open, NOW, null).scale24, m.scale24);
  const day = b.filter((x) => x.t >= Date.parse('2026-12-20T00:00:00Z') && x.t + HOUR <= NOW);
  assert.deepEqual(m.day, { open: day[0].o, high: Math.max(...day.map((x) => x.h)), low: Math.min(...day.map((x) => x.l)) });
  assert.equal(coinMove(b, NOW, null).scale4, null);
  assert.throws(() => coinMove(b.filter((_, i) => i !== 400), NOW, null), /incomplete/);
  assert.throws(() => coinMove(b.slice(0, -4), NOW, null), /latest closed hour/);
  assert.throws(() => coinMove([], NOW, null), /latest closed hour/);
  assert.equal(coinMove(bars(724, { now: Date.parse('2026-12-20T00:10:00Z') }), Date.parse('2026-12-20T00:10:00Z'), null).day, null);  // no closed hour today yet
});

test('the builder: 14 coins, one failure listed, factors once a day, kept when a refresh fails, short spot history uses Hyperliquid', async () => {
  const full = Object.fromEntries(EXPECTED_MOVE_COINS.map((c, k) => [c, bars(8800, { seed: 50 + k })])); full.HYPE = full.HYPE.slice(-1500);
  const asked = []; let now = NOW, yearDown = false;
  const binance = async (s, from) => {
    const long = now - from > 60 * DAY; asked.push(`${s}${long ? ':year' : ''}`);
    if (s === 'ARB') throw new Error('HTTP 500'); if (long && yearDown) throw new Error('HTTP 418');
    return full[s].filter((x) => x.t >= from).slice(0, 3000);
  };
  const hl = []; const hyperliquid = async (s) => { hl.push(s); return bars(4800, { seed: 99 }); };
  const p = await buildExpectedMove(now, { binance, hyperliquid, log: () => {} });
  assert.equal(p.version, 'expected-move-v1'); assert.deepEqual(p.missing, ['ARB']); assert.equal(p.coins.length, 13);
  assert.deepEqual(p.coins, EXPECTED_MOVE_COINS.filter((c) => c !== 'ARB')); assert.deepEqual(hl, ['HYPE']);
  for (const c of p.coins) { const x = p.bySymbol[c]; assert.ok(x.scale24 > 0 && x.scale4 > 0 && x.ref > 0); assert.equal(p.hourFactors[c].v.length, 24); }
  assert.equal(p.curves['24'].low.length, 99); assert.ok(JSON.stringify(p).length < 12_000, `${JSON.stringify(p).length} bytes`);
  assert.doesNotMatch(JSON.stringify(p), /null.*"ref"|NaN/);

  assert.deepEqual(asked.filter((x) => x.startsWith('BTC')), ['BTC:year', 'BTC:year', 'BTC:year']);   // three pages; the recent hours come from them
  asked.length = 0;
  const q = await buildExpectedMove(now, { previous: JSON.parse(JSON.stringify(p)), binance, hyperliquid, log: () => {} });
  assert.deepEqual(asked.filter((x) => x.endsWith(':year')), ['ARB:year']);               // only the coin that has none yet
  assert.deepEqual(q.bySymbol, p.bySymbol);

  now = NOW + 2 * HOUR; yearDown = true;                                                   // two hours on, the year read is down: reused, not lost
  const aged = JSON.parse(JSON.stringify(p)); for (const f of Object.values(aged.hourFactors)) f.at = new Date(now - 5 * DAY).toISOString();
  aged.hourFactors.XLM.at = new Date(now - 20 * DAY).toISOString();
  for (const c of Object.keys(full)) full[c] = [...full[c], ...bars(3, { now, seed: 7, p0: full[c].at(-1).c }).slice(1)];
  const r = await buildExpectedMove(now, { previous: aged, binance, hyperliquid, log: () => {} });
  assert.equal(r.hourFactors.BTC.at, aged.hourFactors.BTC.at); assert.ok(r.bySymbol.BTC.scale4 > 0);
  assert.equal(r.hourFactors.XLM, undefined); assert.equal(r.bySymbol.XLM.scale4, null); assert.ok(r.bySymbol.XLM.scale24 > 0);
  assert.equal(r.hourFactors.BTC.tried, new Date(now).toISOString());                          // a failed refresh waits six hours
  asked.length = 0; await buildExpectedMove(now, { previous: r, binance, hyperliquid, log: () => {} });
  assert.ok(!asked.includes('BTC:year') && asked.includes('BTC'));
  const t0 = Date.now(), slow = await buildExpectedMove(now, { budgetMs: 60, coins: ['BTC', 'ETH'], binance: (s, f) => (s === 'ETH' ? new Promise(() => {}) : Promise.resolve(full.BTC.filter((x) => x.t >= f))), hyperliquid, log: () => {} });
  assert.deepEqual([slow.coins, slow.missing], [['BTC'], ['ETH']]); assert.ok(Date.now() - t0 < 2000);   // an exchange that hangs costs one coin
  const none = await buildExpectedMove(now, { binance: async () => { throw new Error('down'); }, hyperliquid: async () => { throw new Error('down'); }, log: () => {} });
  assert.equal(none.coins.length, 0); assert.equal(none.missing.length, EXPECTED_MOVE_COINS.length);
  assert.ok(EXPECTED_MOVE.bars === 721);
});

test('only well-formed closed hours may set a forecast or its daily extremes',()=>{
  const b=bars(724), latest=b.at(-2);
  for(const change of [{h:latest.c/2},{l:latest.h*2},{l:0},{h:Infinity},{c:NaN},{o:-2},{t:latest.t+1}]){
    const sample=b.slice(); sample[sample.length-2]={...latest,...change};
    assert.throws(()=>coinMove(sample,NOW,null));
  }
  assert.throws(()=>coinMove([...b,{...latest,h:latest.h*2}],NOW,null),/conflicting/);
  assert.equal(coinMove([...b,latest],NOW,null).ref,latest.c);
  assert.throws(()=>coinMove(b.slice(0,-2),NOW,null),/latest closed hour/);
  assert.throws(()=>coinMove(b.map(x=>({...x,t:x.t-1})),NOW,null));
});
test('one corrupt series is isolated and future or invalid factors are not reused',async()=>{
  const b=bars(8800);
  const old={at:new Date(NOW+DAY).toISOString(),v:Array(24).fill(2)};
  const previous={version:EXPECTED_MOVE.version,hourFactors:{BTC:old,ETH:{at:new Date(NOW).toISOString(),v:[NaN]}}};
  const r=await buildExpectedMove(NOW,{previous,coins:['BTC','ETH','SOL'],log:()=>{},
    binance:async(s,from)=>{
      if(NOW-from>60*DAY) throw Error('year unavailable');
      const recent=b.filter(x=>x.t>=from);
      if(s==='SOL') recent[100]={...recent[100],l:-1};
      return recent;
    },hyperliquid:async()=>[]});
  assert.deepEqual(r.missing,['SOL']);
  assert.ok(['BTC','ETH'].every(k=>r.bySymbol[k].scale24>0 && r.bySymbol[k].scale4===null));
});
