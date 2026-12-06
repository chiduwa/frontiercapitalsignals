// Early-move watch: an hour that trades 5x its usual volume and moves 5% or more, pushed as it closes.
//
// Kwame, 2026-12-06, after the retrospective push "26 detectable moves missed": "why is the alert system still
// withholding detectable moves and only bringing them in retrospectives. i need to be alerted before they happen then
// retrospectives for automatically learning".
//
// Evidence: forecasting lab E050 (every Binance USDT perp 2022-12 to 2026-11, 924 symbols, delisted ones included).
//   - The retrospective's "volume tell" (2.5x volume on a rising hour) fires about 134 times a day across perps trading
//     $5M+ a day, and only about 1 in 6 is followed by a 12% rise within 48 hours (an ordinary coin-hour: 15%). The
//     retrospective starts from the movers, so it never sees the tells that came to nothing.
//   - 5x volume on an hour that moved 5%+ is different: in 2025-26, 69% were followed by a 12%+ move within 48 hours
//     (ordinary hour 28%); 2023-24 56% (23%). Registered test T4, Holm 0.0095, same sign in both periods.
//   - It is size, not direction: up 12%+ and down 12%+ were about equally common, and on average these coins trailed
//     the market over the next 24 hours (T4 -1.6%). Falling hours (post hoc) and coins trading $1M-$5M (post hoc)
//     behave the same way. Hours that moved 10%+ were followed by a 12%+ move 72-87% of the time.
//   - A learner that re-picked the threshold every week from the last 60 days did not beat the fixed rule (p 0.31), so
//     the threshold is fixed. What learns is the record: every fire is scored after 48 hours, a daily scorecard
//     counts the alerts that came to nothing beside the big moves that came without one, and a tier whose live hit
//     rate stops clearing the base rate is demoted automatically (and restored when it clears again).
// Tiers: A = the hour moved 10% or more (pushed one by one, at most pushPerDay a UTC day); B = 5% to 10% (one digest
// every digestEveryHours hours). No D1, no orders. Runs inside the stand-out watch's hourly job and reuses its bars.
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const HOUR = 3_600_000, DAY = 86_400_000;
export const MW = Object.freeze({
  id: 'move-watch-v1',
  minDailyVolume: 1e6,      // 30-day mean daily quote volume, USD; $5M+ is the registered band, $1M-$5M post hoc
  bandSplit: 5e6,
  baselineHours: 48,        // median quote volume of the previous 48 closed hours, zero-volume hours left out
  minBaseline: 24,
  minRatio: 5,
  minMove: 0.05,
  strongMove: 0.10,
  cooldownHours: 24,        // one fire per coin a day, except that a tier B fire can be followed by one tier A
  catchUpHours: 3,
  pushPerDay: 10,
  digestEveryHours: 4,
  digestMax: 12,
  windowHours: 48,
  bigMove: 0.12,
  scoreGiveUpHours: 120,
  gate: Object.freeze({ minScored: 40, minDays: 10, z: 1.96 })
});

// E050 post hoc tiers (results/posthoc_tiers.csv): test = 2025-01-01 to 2026-11-28, disc = 2022-12-01 to 2024-12-31.
// big/up/down = share followed within 48 hours by a 12%+ move either way / up / down from the hour's close;
// base = the same for every coin-hour in the band; x24 = mean 24-hour log return against the equal-weight market.
export const MW_EVIDENCE = Object.freeze({
  'up|5M+|A': { n: 2543, big: 0.873, up: 0.529, down: 0.591, base: 0.284, x24: -0.036, discN: 800, discBig: 0.735, discBase: 0.228 },
  'up|5M+|B': { n: 7859, big: 0.628, up: 0.354, down: 0.352, base: 0.284, x24: -0.009, discN: 3792, discBig: 0.523, discBase: 0.228 },
  'down|5M+|A': { n: 1931, big: 0.846, up: 0.561, down: 0.550, base: 0.284, x24: -0.019, discN: 745, discBig: 0.503, discBase: 0.228 },
  'down|5M+|B': { n: 8476, big: 0.553, up: 0.307, down: 0.314, base: 0.284, x24: -0.008, discN: 4751, discBig: 0.446, discBase: 0.228 },
  'up|1-5M|A': { n: 955, big: 0.852, up: 0.463, down: 0.583, base: 0.185, x24: -0.031, discN: 15, discBig: 0.533, discBase: 0.110 },
  'up|1-5M|B': { n: 3168, big: 0.572, up: 0.328, down: 0.301, base: 0.185, x24: -0.010, discN: 79, discBig: 0.443, discBase: 0.110 },
  'down|1-5M|A': { n: 538, big: 0.721, up: 0.418, down: 0.459, base: 0.185, x24: -0.009, discN: 9, discBig: 0.222, discBase: 0.110 },
  'down|1-5M|B': { n: 3717, big: 0.438, up: 0.246, down: 0.224, base: 0.185, x24: -0.002, discN: 104, discBig: 0.337, discBase: 0.110 }
});

// ---- pure parts ------------------------------------------------------------------------------------

const pos = (x) => Number.isFinite(x) && x > 0;
function median(xs) {
  const values = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

// The tell at bar i: this hour's quote volume over the median of the previous 48 closed hours (zero-volume hours left
// out, at least 24 needed, as the retrospective's earliestDetectableSurge), and the hour's move, open to close.
// A cached bar from before 2026-12 has no open; the previous close stands in (perp hours open at the last close).
export function hourTell(bars, i, P = MW) {
  const b = bars[i];
  if (!b || !pos(b.close) || !Number.isFinite(b.quoteVolume)) return null;
  const vols = [];
  for (let k = Math.max(0, i - P.baselineHours); k < i; k++) if (bars[k].openTime >= b.openTime - P.baselineHours * HOUR && pos(bars[k].quoteVolume)) vols.push(bars[k].quoteVolume);
  if (vols.length < P.minBaseline) return null;
  const open = pos(b.open) ? b.open : (i > 0 && pos(bars[i - 1].close) ? bars[i - 1].close : null);
  if (!open) return null;
  const base = median(vols);
  return { ratio: b.quoteVolume / base, move: b.close / open - 1, baseline: base };
}

export function tierOf(t, P = MW) {
  if (!t || !(t.ratio >= P.minRatio) || !(Math.abs(t.move) >= P.minMove)) return null;
  return Math.abs(t.move) >= P.strongMove ? 'A' : 'B';
}

export const bandOf = (volume, P = MW) => (volume >= P.bandSplit ? '5M+' : '1-5M');
export const evidenceKey = (f) => `${f.move > 0 ? 'up' : 'down'}|${f.band}|${f.tier}`;

// New fires in the closed hours of the catch-up window, oldest first, with the per-coin cooldown applied in time order.
// lastFire: { SYMBOL: { at, tier, upgraded } } is updated in place.
export function scanMoves(bars, symbols, { nowMs, volume = {}, lastFire = {}, logged = {}, P = MW }) {
  const top = Math.floor(nowMs / HOUR) * HOUR, from = top - P.catchUpHours * HOUR, cands = [];
  for (const s of symbols) {
    const bs = bars[s] || [];
    for (let i = bs.length - 1; i >= 0 && bs[i].openTime >= from; i--) {
      const b = bs[i];
      if (b.openTime + HOUR > nowMs) continue;                       // still open
      const t = hourTell(bs, i, P), tier = tierOf(t, P);
      if (!tier) continue;
      const at = new Date(b.openTime).toISOString();
      if (logged[`${s}|${at}`]) continue;
      cands.push({ symbol: s, at, openTime: b.openTime, close: b.close, ratio: t.ratio, move: t.move, tier, band: bandOf(volume[s] ?? 0, P), volume: volume[s] ?? null });
    }
  }
  cands.sort((a, b) => a.openTime - b.openTime || Math.abs(b.move) - Math.abs(a.move));
  const fires = [];
  for (const c of cands) {
    const last = lastFire[c.symbol];
    const since = last ? c.openTime - Date.parse(last.at) : Infinity;
    const upgrade = last && since > 0 && since < P.cooldownHours * HOUR && c.tier === 'A' && last.tier === 'B' && !last.upgraded;
    if (since < P.cooldownHours * HOUR && !upgrade) continue;
    lastFire[c.symbol] = upgrade ? { ...last, upgraded: true, upgradeAt: c.at } : { at: c.at, tier: c.tier, upgraded: false };
    fires.push({ ...c, upgrade: !!upgrade });
  }
  return fires;
}

// The 48 hours after a bar: did price reach 12% above or below the bar's close? Needs all 48 bars with a high and a low
// (bars cached before 2026-12 have neither: those hours are not scored).
export function forwardWindow(bs, i, P = MW) {
  const c = bs[i]?.close;
  if (!pos(c) || i + P.windowHours > bs.length - 1) return null;
  let hi = -Infinity, lo = Infinity;
  for (let k = i + 1; k <= i + P.windowHours; k++) {
    const b = bs[k];
    if (!b || b.openTime !== bs[i].openTime + (k - i) * HOUR || !pos(b.high) || !pos(b.low)) return null;
    if (b.high > hi) hi = b.high; if (b.low < lo) lo = b.low;
  }
  const up = hi >= c * (1 + P.bigMove), down = lo <= c * (1 - P.bigMove);
  return { up, down, big: up || down, maxGain: hi / c - 1, maxFall: lo / c - 1 };
}

const indexAt = (bs, ms) => { for (let i = bs.length - 1; i >= 0; i--) { if (bs[i].openTime === ms) return i; if (bs[i].openTime < ms) return -1; } return -1; };

// Base rate at one hour: the share of the watch's coins whose 48-hour window from that hour's close held a 12% move.
export function baseRateAt(bars, symbols, ms, P = MW) {
  let n = 0, big = 0;
  for (const s of symbols) {
    const bs = bars[s] || [], i = indexAt(bs, ms);
    if (i < 0) continue;
    const w = forwardWindow(bs, i, P);
    if (!w) continue;
    n++; big += w.big ? 1 : 0;
  }
  return n ? { n, rate: big / n } : null;
}

// 24-hour log return against the equal-weight mean of the watch's coins.
export function excess24(bars, symbols, symbol, ms) {
  const r = (s) => {
    const bs = bars[s] || [], i = indexAt(bs, ms);
    if (i < 0 || !bs[i + 24] || bs[i + 24].openTime !== ms + 24 * HOUR || !pos(bs[i].close) || !pos(bs[i + 24].close)) return null;
    return Math.log(bs[i + 24].close / bs[i].close);
  };
  const own = r(symbol);
  if (own == null) return null;
  const all = symbols.map(r).filter((x) => x != null);
  return all.length ? own - all.reduce((a, x) => a + x, 0) / all.length : null;
}

export function scoreFire(bars, symbols, f, P = MW) {
  const bs = bars[f.symbol] || [], i = indexAt(bs, Date.parse(f.at));
  if (i < 0) return null;
  const w = forwardWindow(bs, i, P);
  if (!w) return null;
  const base = baseRateAt(bars, symbols, Date.parse(f.at), P);
  return { ...w, baseRate: base?.rate ?? null, baseN: base?.n ?? 0, x24: excess24(bars, symbols, f.symbol, Date.parse(f.at)) };
}

// Wilson lower bound of a hit rate.
export function wilsonLow(k, n, z = 1.96) {
  if (!n) return 0;
  const p = k / n, d = 1 + z * z / n;
  return (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
}

// The automatic part of the learning: a tier is "on" until it has enough live scored fires, then only while the lower
// bound of its live hit rate stays above its live base rate. Back on as soon as it clears again.
export function gateState(rec, P = MW) {
  if (!rec || rec.n < P.gate.minScored || (rec.days || 0) < P.gate.minDays) return { on: true, why: `live record ${rec?.n || 0} scored, history decides until ${P.gate.minScored} over ${P.gate.minDays} days` };
  const low = wilsonLow(rec.big, rec.n, P.gate.z), base = rec.baseSum / rec.n;
  return low > base
    ? { on: true, why: `live ${rec.big} of ${rec.n} (${Math.round(100 * rec.big / rec.n)}%, lower bound ${Math.round(100 * low)}%) clears the base rate ${Math.round(100 * base)}%` }
    : { on: false, why: `demoted: live ${rec.big} of ${rec.n} (${Math.round(100 * rec.big / rec.n)}%, lower bound ${Math.round(100 * low)}%) does not clear the base rate ${Math.round(100 * base)}%` };
}

const signed = (x, d = 1) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(d)}%`;
const pct = (x) => `${Math.round(100 * x)}%`;
const px = (x) => (x >= 100 ? x.toFixed(2) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
const utcHour = (at) => `${at.slice(11, 16)} UTC`;
const ascii = (s) => s.replace(/[^\x20-\x7E]/g, '');

function liveLine(rec, label) {
  return rec?.n
    ? `Live record (${label}, since ${rec.since?.slice(5, 10) || 'start'}): ${rec.big} of ${rec.n} were followed by a 12%+ move within 48 hours (${rec.up} up, ${rec.down} down); ordinary coin-hours at the same times: ${pct(rec.baseSum / rec.n)}.`
    : `Live record (${label}): none scored yet; each alert is scored 48 hours after it.`;
}

export function moveAlert(f, record = null) {
  const ev = MW_EVIDENCE[evidenceKey(f)], dir = f.move > 0 ? 'up' : 'down';
  const bandText = f.band === '5M+' ? '$5M+ a day' : '$1M to $5M a day';
  const title = `${f.symbol}: big move building (${signed(f.move)} hour on ${f.ratio.toFixed(f.ratio >= 10 ? 0 : 1)}x volume)`;
  const lines = [
    `${f.symbol} closed the ${utcHour(f.at)} hour ${signed(f.move)} at ${px(f.close)}, on ${f.ratio.toFixed(1)}x its usual hourly volume (median of the last 48 hours).${f.upgrade ? ' It was listed earlier today as a smaller move.' : ''}`,
    '',
    `History (Binance perps trading ${bandText}, hours ${dir} 10% or more on 5x+ volume): in 2025-26, ${pct(ev.big)} of ${ev.n.toLocaleString('en-US')} were followed by a 12%+ move within 48 hours, against ${pct(ev.base)} for an ordinary hour `
      + `(2022-24: ${pct(ev.discBig)} of ${ev.discN.toLocaleString('en-US')}, ordinary ${pct(ev.discBase)}). ${pct(ev.up)} went 12%+ higher from the close and ${pct(ev.down)} went 12%+ lower (many did both). `
      + `On average they ${ev.x24 < 0 ? 'trailed' : 'beat'} the market by ${Math.abs(100 * ev.x24).toFixed(1)}% over the next 24 hours.`,
    liveLine(record?.A, 'these alerts'),
    '',
    'Size, not direction: a reason to watch it, tighten stops or cut leverage, not a call to enter.'
  ];
  return { title: ascii(title), message: lines.join('\n') };
}

export function digestAlert(fires, record = null, P = MW) {
  const list = fires.slice().sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  const shown = list.slice(0, P.digestMax), more = list.length - shown.length;
  const names = shown.slice(0, 3).map((f) => f.symbol).join(', ');
  const includesStrong = list.some(f => f.tier === 'A');
  const title = `Moves building: ${names}${list.length > 3 ? ` +${list.length - 3} more` : ''} (5x volume, ${includesStrong ? '5%+ hours' : '5-10% hours'})`;
  const k5 = MW_EVIDENCE['up|5M+|B'], d5 = MW_EVIDENCE['down|5M+|B'], k1 = MW_EVIDENCE['up|1-5M|B'], d1 = MW_EVIDENCE['down|1-5M|B'];
  const lines = shown.map((f) => `${f.symbol} ${signed(f.move)} in the ${utcHour(f.at)} hour on ${f.ratio.toFixed(1)}x volume, ${px(f.close)}${f.band === '1-5M' ? ' (under $5M a day)' : ''}`);
  if (more > 0) lines.push(`and ${more} more in the log`);
  lines.push('');
  lines.push(`History (2025-26): 5-10% hours were followed by a 12%+ move within 48 hours ${pct(Math.min(d5.big, k5.big))}-${pct(Math.max(d5.big, k5.big))} of the time on coins trading $5M+ a day `
    + `(ordinary hour ${pct(k5.base)}) and ${pct(Math.min(d1.big, k1.big))}-${pct(Math.max(d1.big, k1.big))} under $5M (ordinary ${pct(k1.base)}), about as often up as down.`);
  if (includesStrong) {
    for (const key of new Set(list.filter(f => f.tier === 'A').map(evidenceKey))) {
      const ev = MW_EVIDENCE[key];
      const [side, band] = key.split('|');
      lines.push(`10%+ ${side} hours, ${band} USD/day: ${pct(ev.big)} of ${ev.n} moved 12%+ within 48 hours.`);
    }
  }
  lines.push(liveLine(record?.B, '5-10% fires'));
  lines.push('Size, not direction.');
  return { title: ascii(title), message: lines.join('\n') };
}

// ---- the job step (called by standout-watch's runWatch) ---------------------------------------------------

const monthFile = (dir, kind, ms) => join(dir, `${kind}-${new Date(ms).toISOString().slice(0, 7)}.ndjson`);
const newRec = (now) => ({ n: 0, big: 0, up: 0, down: 0, baseSum: 0, days: 0, since: new Date(now).toISOString(), dayKeys: [] });

export async function runMoveStep({ bars, symbols, volume, st, post, dataDir, now, log = console.log, P = MW }) {
  const m = st.move ??= {};
  m.lastFire ??= {}; m.logged ??= {}; m.open ??= []; m.pending ??= []; m.digest ??= [];
  m.record ??= { A: newRec(now), B: newRec(now) };
  m.startedAt ??= Date.parse(m.record.A.since) || now;
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (m.pushDay !== dayKey) { m.pushDay = dayKey; m.pushedToday = 0; }

  // 1. Score fires whose 48 hours have closed; the record feeds the gate and the alert text.
  const scoredNow = [];
  m.open = m.open.filter((o) => {
    const age = now - Date.parse(o.at);
    if (age < (P.windowHours + 1) * HOUR) return true;
    const sc = scoreFire(bars, o.peers || (symbols.includes(o.symbol) ? symbols : [...symbols, o.symbol]), o, P);
    if (!sc) { if (age < P.scoreGiveUpHours * HOUR) return true; scoredNow.push({ ...o, unscored: true, scoredAt: new Date(now).toISOString() }); return false; }
    const r = m.record[o.tier];
    r.n++; r.big += sc.big ? 1 : 0; r.up += sc.up ? 1 : 0; r.down += sc.down ? 1 : 0; r.baseSum += sc.baseRate ?? 0;
    const dk = o.at.slice(0, 10);
    if (!r.dayKeys.includes(dk)) { r.dayKeys.push(dk); r.days = r.dayKeys.length; if (r.dayKeys.length > 400) r.dayKeys.shift(); }
    scoredNow.push({ ...o, ...sc, scoredAt: new Date(now).toISOString() });
    return false;
  });
  if (scoredNow.length) appendFileSync(monthFile(dataDir, 'moves-scored', now), scoredNow.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const gate = { A: gateState(m.record.A, P), B: gateState(m.record.B, P) };

  // 2. New fires.
  const fires = scanMoves(bars, symbols, { nowMs: now, volume, lastFire: m.lastFire, logged: m.logged, P });

  // 3. Phone: tier A one by one (strongest first, daily cap, retried for catchUpHours), tier B into the digest.
  //    A demoted tier A goes to the digest; a demoted tier B is logged only.
  const retry = m.pending.filter((f) => now - (Date.parse(f.at) + HOUR) < P.catchUpHours * HOUR);
  const tierA = gate.A.on ? [...retry, ...fires.filter((f) => f.tier === 'A')] : [];
  tierA.sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  const room = Math.max(0, P.pushPerDay - m.pushedToday);
  const chosen = tierA.slice(0, room), sentKeys = new Set(), failed = [];
  for (const f of chosen) {
    if (!post) continue;
    try { await post({ ...moveAlert(f, m.record), tags: 'zap' }); m.pushedToday++; sentKeys.add(`${f.symbol}|${f.at}`); }
    catch (e) { failed.push(f); log(`move-watch push failed: ${e.message || e}`); }
  }
  for (const f of retry) {
    if (!sentKeys.has(`${f.symbol}|${f.at}`)) continue;
    const open = m.open.find(o => o.at === f.at && o.symbol === f.symbol);
    if (open) open.pushed = true;
    appendFileSync(monthFile(dataDir, 'moves-deliveries', now), JSON.stringify({ symbol: f.symbol, at: f.at, deliveredAt: new Date(now).toISOString() }) + '\n');
  }
  m.pending = [...new Map([...retry, ...failed].map((f) => [`${f.symbol}|${f.at}`, f])).values()].filter((f) => !sentKeys.has(`${f.symbol}|${f.at}`));
  // Tier A fires the cap held back (or all of them while tier A is demoted) go to the digest instead of being dropped.
  const toDigest = fires.filter((f) => (f.tier === 'B' && gate.B.on) || (f.tier === 'A' && (!gate.A.on || (!chosen.includes(f) && !m.pending.includes(f)))));
  m.digest.push(...toDigest.map((f) => ({ symbol: f.symbol, at: f.at, close: f.close, ratio: f.ratio, move: f.move, tier: f.tier, band: f.band })));
  let digestSent = 0;
  const hourUtc = new Date(now).getUTCHours();
  if (m.digest.length && post && hourUtc % P.digestEveryHours === 0 && m.digestHour !== Math.floor(now / HOUR)) {
    try { await post({ ...digestAlert(m.digest, m.record, P), tags: 'eyes' }); digestSent = m.digest.length; m.digest = []; m.digestHour = Math.floor(now / HOUR); }
    catch (e) { log(`move-watch digest failed: ${e.message || e}`); }
  }
  m.digest = m.digest.filter((f) => now - Date.parse(f.at) < 2 * P.digestEveryHours * HOUR);

  // 4. Log every fire, pushed or not, so the record counts the ones that came to nothing.
  if (fires.length) {
    appendFileSync(monthFile(dataDir, 'moves', now), fires.map((f) => JSON.stringify({
      version: P.id, symbol: f.symbol, at: f.at, close: f.close, ratio: f.ratio, move: f.move, tier: f.tier, band: f.band, volume: f.volume,
      upgrade: f.upgrade, pushed: sentKeys.has(`${f.symbol}|${f.at}`), gateA: gate.A.on, gateB: gate.B.on, loggedAt: new Date(now).toISOString()
    })).join('\n') + '\n');
  }
  for (const f of fires) {
    m.logged[`${f.symbol}|${f.at}`] = now;
    m.open.push({ peers: symbols, symbol: f.symbol, at: f.at, close: f.close, ratio: f.ratio, move: f.move, tier: f.tier, band: f.band, pushed: sentKeys.has(`${f.symbol}|${f.at}`) });
  }
  for (const [k, t] of Object.entries(m.logged)) if (now - t > 4 * DAY) delete m.logged[k];
  for (const [s, v] of Object.entries(m.lastFire)) if (now - Date.parse(v.at) > 2 * DAY) delete m.lastFire[s];

  // 5. The daily scorecard at the first run after 00:00 UTC: the fires of the day whose windows have just closed, the
  //    ordinary hours of that day, and the big moves that came with no fire.
  let summary = null;
  if (m.summaryDay !== dayKey && Math.floor(now / DAY) * DAY - P.windowHours * HOUR > m.startedAt) {
    summary = dailyScorecard({ bars, symbols, now, P, dataDir, gate, record: m.record, startedAt: m.startedAt });
    if (summary && post) {
      try { await post({ ...summary.alert, tags: 'bar_chart' }); m.summaryDay = dayKey; } catch (e) { log(`move-watch scorecard failed: ${e.message || e}`); }
    } else if (summary && !post) m.summaryDay = dayKey;
    if (summary) appendFileSync(monthFile(dataDir, 'moves-scorecard', now), JSON.stringify({ ...summary.stats, at: new Date(now).toISOString() }) + '\n');
  }
  log(`move-watch: ${symbols.length} coins, fires ${fires.length} (${fires.map((f) => `${f.symbol} ${f.tier}${signed(f.move, 0)}`).join(', ') || 'none'}), `
    + `pushed ${sentKeys.size} (today ${m.pushedToday}/${P.pushPerDay}), digest ${digestSent ? `sent ${digestSent}` : `queued ${m.digest.length}`}, scored ${scoredNow.length}, `
    + `A ${m.record.A.big}/${m.record.A.n} big (${gate.A.on ? 'on' : 'demoted'}), B ${m.record.B.big}/${m.record.B.n} big (${gate.B.on ? 'on' : 'demoted'})`);
  return { fires, pushed: [...sentKeys], digestSent, scoredNow, gate, summary };
}

// The day being scored is the UTC day that ended 48 hours before this run's hour (its 48-hour windows have all closed).
export function dailyScorecard({ bars, symbols, now, P = MW, dataDir = null, gate = null, record = null, fireLog = null, startedAt = null }) {
  const midnight = Math.floor(now / DAY) * DAY, d1 = midnight - P.windowHours * HOUR, d0 = d1 - DAY;
  const firstWarning = d0 - P.windowHours * HOUR;
  const day = new Date(d0).toISOString().slice(0, 10);
  let fires = fireLog;
  if (!fires && dataDir) {
    fires = [];
    for (const ms of new Set([firstWarning, d0, d1 - 1, now].map((x) => new Date(x).toISOString().slice(0, 7)))) {
      try {
        const txt = readText(join(dataDir, `moves-${ms}.ndjson`));
        for (const l of txt.split('\n')) if (l) { const x = JSON.parse(l); if (Date.parse(x.at) >= firstWarning && Date.parse(x.at) < d1) fires.push(x); }
      } catch { /* no log yet */ }
    }
  }
  fires = fires || [];
  const firedHours = new Map();
  for (const f of fires) { const a = firedHours.get(f.symbol) || []; a.push(Date.parse(f.at)); firedHours.set(f.symbol, a); }
  const inDay = fires.filter((f) => Date.parse(f.at) >= d0 && Date.parse(f.at) < d1);
  const tally = { A: { n: 0, big: 0, up: 0, down: 0 }, B: { n: 0, big: 0, up: 0, down: 0 } };
  for (const f of inDay) {
    const sc = scoreFire(bars, symbols, f, P);
    if (!sc) continue;
    const t = tally[f.tier]; t.n++; t.big += sc.big ? 1 : 0; t.up += sc.up ? 1 : 0; t.down += sc.down ? 1 : 0;
  }
  // Ordinary hours: the share of the day's coin-hours whose 48-hour window held a 12% move (the alerts' base rate).
  let hours = 0, bigHours = 0;
  for (const s of symbols) {
    const bs = bars[s] || [];
    for (let i = 0; i < bs.length; i++) {
      const ms = bs[i].openTime;
      if (ms < d0) continue;
      if (ms >= d1) break;
      const w = forwardWindow(bs, i, P);
      if (w) { hours++; bigHours += w.big ? 1 : 0; }
    }
  }
  // Big moves of the day, dated to the hour they completed 12%: that hour's high (low) is 12%+ above (below) the lowest
  // (highest) close of the 48 hours before it; one per coin a day. Warned = a fire in the 48 hours before that hour
  // (a fire on the hour itself came with the move, not before it).
  let moves = 0, warned = 0; const misses = [];
  for (const s of symbols) {
    const bs = bars[s] || [], fired = firedHours.get(s) || []; let lastHit = -Infinity;
    for (let i = P.windowHours; i < bs.length; i++) {
      const ms = bs[i].openTime;
      // Seed the 24-hour cooldown from all available cached bars, including the previous UTC days.
      if (ms >= d1) break;
      const b = bs[i];
      if (!pos(b.high) || !pos(b.low) || bs[i - P.windowHours].openTime !== ms - P.windowHours * HOUR) continue;
      let lo = Infinity, hi = -Infinity;
      for (let k = i - P.windowHours; k < i; k++) { const c = bs[k].close; if (pos(c)) { if (c < lo) lo = c; if (c > hi) hi = c; } }
      if (!Number.isFinite(lo)) continue;
      const up = b.high >= lo * (1 + P.bigMove), down = b.low <= hi * (1 - P.bigMove);
      if (!(up || down) || ms - lastHit < DAY) continue;
      lastHit = ms;
      if (ms < d0) continue;
      moves++;
      if (fired.some((t) => t < ms && t >= ms - P.windowHours * HOUR)) { warned++; continue; }
      let best = 0;
      for (let k = Math.max(0, i - 24); k < i; k++) { const t = hourTell(bs, k, P); if (t && t.ratio > best) best = t.ratio; }
      misses.push({ symbol: s, at: new Date(ms).toISOString(), move: up ? b.high / lo - 1 : b.low / hi - 1, bestRatio: best });
    }
  }
  if (!hours && !inDay.length) return null;
  misses.sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  const stats = { day, coins: symbols.length, fires: inDay.length, tally, hours, base: hours ? bigHours / hours : null, moves, warned, topMisses: misses.slice(0, 5) };
  const line = (k, label) => { const t = tally[k]; return t.n ? `${label}: ${t.n} scored, ${t.big} followed by a 12%+ move within 48 hours (${t.up} up, ${t.down} down).` : `${label}: none.`; };
  const lines = [
    `Early-move watch, fires on ${day} (UTC), now that their 48 hours have closed:`,
    line('A', 'Tier A fires (10%+ hours)'),
    line('B', 'Tier B fires (5-10% hours)'),
    stats.base != null ? `Ordinary coin-hours that day: ${pct(stats.base)} were followed by a 12%+ move (${symbols.length} coins).` : 'Ordinary coin-hours: not enough bars yet.',
    `Big moves that day (12%+ from the 48-hour low or high): ${moves}; ${warned} had a fire in the 48 hours before. In the $5M+ historical study, 28% had an earlier fire. This watch includes $1M+ coins and uses a shared cooldown across both directions.`
  ];
  if (startedAt != null && startedAt > firstWarning) lines.push(`Partial warning history: monitoring began ${new Date(startedAt).toISOString().slice(0, 16)} UTC.`);
  if (misses.length) lines.push(`Largest without one: ${misses.slice(0, 3).map((x) => `${x.symbol} ${signed(x.move, 0)} (busiest hour in the 24 before it: ${x.bestRatio.toFixed(1)}x volume)`).join(', ')}.`);
  if (gate) lines.push(`Gate: one-by-one alerts ${gate.A.on ? 'on' : 'DEMOTED to the digest'} (${gate.A.why}); digests ${gate.B.on ? 'on' : 'DEMOTED to the log'} (${gate.B.why}).`);
  if (record?.A?.n || record?.B?.n) lines.push(`All scored so far: one-by-one ${record.A.big} of ${record.A.n}, digests ${record.B.big} of ${record.B.n}.`);
  return { stats, alert: { title: ascii(`Early-move scorecard ${day}: ${tally.A.big + tally.B.big} of ${tally.A.n + tally.B.n} fires moved 12%+`), message: lines.join('\n') } };
}

function readText(p) { if (!existsSync(p)) throw new Error('missing'); return readFileSync(p, 'utf8'); }
