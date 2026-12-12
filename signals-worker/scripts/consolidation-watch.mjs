// Consolidation and calm-creep watch for the 8 tracked coins: forecasting lab E052, DECISIONS L41 (b) and (c).
//
// Kwame, 2026-12-09: "there is this sort of creep where the assets sort of sits calm then creeps in one direction,
// dips/spike before reversing, evaluate that and lets see what we can use", then "recheck your work and what codex has
// proposed for inrpovemts then add a, b, c, and deploy". (a) is the squeeze input in model-tournament.py.
//
// (b) Calm-creep size line (E052 Part C, C2). A calm day, then a steady 24-hour move of at least 1.5 normal days with no
//     hour carrying more than a third of it. On the 8 coins 2018-26 (856 creeps), an hour whose high or low reached 3x
//     the usual hourly move from its open, in the creep's direction, came within the next 24 hours 38.8% of the time
//     against 28.1% of ordinary days (Holm < 1e-5, every period). In 2026 the lift nearly vanished: 30.3% vs 29.6%.
//     The spike's reversal is no more likely than any spike's (52% vs 49%) and fading it lost 0.33% a trade, so the push
//     says size, never direction. Each creep is scored after 24 hours; the push quotes the live record.
// (c) Paper record of hourly squeeze breakouts (E052 Part A, A4). A squeeze is a 24-hour high-low box at or below the
//     10th percentile of the previous 8,760 hourly boxes; the break is the first close outside it within 120 hours.
//     Squeeze breaks ran 0.41% further over 24 hours than ordinary breaks, but as a trade they paid after 0.13% costs
//     only in 2025-26 (+0.14%, +0.21%; entering an hour later +0.13%, +0.17%) and lost in 2018-24. Codex's review asked
//     for a forward record with real quotes and fill times. Each break is logged with the venue's bid and ask at the
//     minute the job sees it, and closed 24 hours later the same way. Nothing is pushed, nothing is ordered.
//
// Data: Binance USD-M perpetual hourly candles (the research used spot for 7 coins and the perp for HYPE), cached per
// coin (11,000 hours: 8,760 for the squeeze percentile plus room to walk). Runs inside the stand-out watch's hourly job
// at :03 UTC; its failure never stops that job. Ledger: consolidation-YYYY-MM.ndjson. No D1, no orders.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const HOUR = 3_600_000;
const FAPI = 'https://fapi.binance.com';
export const CW = Object.freeze({
  id: 'consolidation-watch-v1',
  coins: Object.freeze(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'HYPE']),
  cacheHours: 11_000,
  walkHours: 2_000,      // bars replayed on the first run (or after a long outage) to rebuild both state machines
  // squeeze (Part A, hourly)
  N: 24, K: 8760, q: 0.10, searchBars: 120, fakeoutBars: 6, holdBars: 24,
  // calm creep (Part C, hourly)
  Wn: 24, REF: 720, MINREF: 600, KS: 3.0, creepMult: 1.5, calmMult: 0.75, declusterHours: 48,
  catchUpHours: 3,
  pushPerDay: 4,
  cost: 0.0013,          // the registered round-trip cost
  takerFee: 0.0005,      // Binance USD-M taker fee per side, regular tier
  fillGapMs: 400
});

// E052 figures quoted in the creep push (README Part C, EVIDENCE E052-C and its amendment).
export const CW_EVIDENCE = Object.freeze({
  creeps: 856, withShare: 0.388, withBase: 0.281, against: 0.340, againstBase: 0.274,
  with2026: 0.303, base2026: 0.296, spikeRev: 0.52, ordRev: 0.49, fade: -0.33
});

// ---- pure parts ------------------------------------------------------------------------------------

const fin = Number.isFinite;

// Linear-interpolated quantile of an ascending array (pandas' default).
export function quantileSorted(s, q) {
  if (!s.length) return NaN;
  const pos = q * (s.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
function lowerBound(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }

// W[i] = ln(max high / min low) over bars i-N+1..i (NaN unless all N bars have both and the box has width).
export function boxWidths(bars, N = CW.N) {
  const n = bars.length, W = new Float64Array(n).fill(NaN);
  for (let i = N - 1; i < n; i++) {
    let H = -Infinity, L = Infinity, ok = true;
    for (let k = i - N + 1; k <= i; k++) {
      const h = bars[k].high, l = bars[k].low;
      if (!(fin(h) && fin(l) && h > 0 && l > 0)) { ok = false; break; }
      if (h > H) H = h; if (l < L) L = l;
    }
    if (ok) { const w = Math.log(H / L); if (w > 0) W[i] = w; }
  }
  return W;
}

// q10[i] over the previous K widths (i-K..i-1), at least K/2 finite, for i in [from, to]; a sliding sorted window.
export function squeezeThresholds(W, from, to, P = CW) {
  const out = new Map(), win = [];
  for (let k = Math.max(0, from - P.K); k < from; k++) if (fin(W[k])) win.push(W[k]);
  win.sort((a, b) => a - b);
  for (let i = from; i <= to; i++) {
    out.set(i, win.length >= P.K / 2 ? quantileSorted(win, P.q) : NaN);
    const drop = i - P.K;                         // window for i+1 is i-K+1..i
    if (drop >= 0 && fin(W[drop])) win.splice(lowerBound(win, W[drop]), 1);
    if (fin(W[i])) win.splice(lowerBound(win, W[i]), 0, W[i]);
  }
  return out;
}

const mean = (xs) => xs.reduce((a, v) => a + v, 0) / xs.length;
function sd(xs) { if (xs.length < 2) return NaN; const m = mean(xs); return Math.sqrt(xs.reduce((a, v) => a + (v - m) ** 2, 0) / (xs.length - 1)); }

// Hourly log returns, r[0] = NaN.
export function logReturns(bars) {
  return bars.map((b, i) => (i && bars[i - 1].close > 0 && b.close > 0 ? Math.log(b.close / bars[i - 1].close) : NaN));
}

// The creep statistics at bar i (E052 Part C): sigma from the 720 returns ending 24 bars before i (600 finite),
// R, sd and largest move over the last 24 returns, and the same for the 24 before them.
export function creepAt(r, i, P = CW) {
  const W = P.Wn;
  const win = (end) => { const xs = r.slice(end - W + 1, end + 1); return xs.length === W && xs.every(fin) ? xs : null; };
  const now = win(i), prev = win(i - W);
  const refEnd = i - W, ref = refEnd - P.REF + 1 >= 0 ? r.slice(refEnd - P.REF + 1, refEnd + 1).filter(fin) : [];
  if (!now || !prev || ref.length < P.MINREF) return null;
  const sigma = sd(ref), R = now.reduce((a, v) => a + v, 0), sl = sd(now), mx = Math.max(...now.map(Math.abs));
  const Rp = prev.reduce((a, v) => a + v, 0), slp = sd(prev), sW = sigma * Math.sqrt(W);
  const big = Math.abs(R) >= P.creepMult * sW, steady = sl <= sigma, spread = mx <= Math.abs(R) / 3;
  const calmBefore = Math.abs(Rp) <= P.calmMult * sW && slp <= sigma;
  return { sigma, R, calm: big && steady && spread && calmBefore, dir: Math.sign(R) };
}

// What followed a creep at bar i over bars i+1..i+Wn: a 3-sigma hour with / against it, and the first one's side.
export function creepOutcome(bars, i, sigma, dir, P = CW) {
  if (i + P.Wn > bars.length - 1) return null;
  const thr = P.KS * sigma;
  let withHit = false, againstHit = false, first = null;
  for (let k = i + 1; k <= i + P.Wn; k++) {
    const b = bars[k];
    const up = b.open > 0 && b.high > 0 ? Math.log(b.high / b.open) : NaN, dn = b.open > 0 && b.low > 0 ? Math.log(b.open / b.low) : NaN;
    const w = dir > 0 ? up : dn, a = dir > 0 ? dn : up;
    if (w >= thr) withHit = true;
    if (a >= thr) againstHit = true;
    if (!first && Math.max(fin(w) ? w : -1, fin(a) ? a : -1) >= thr) first = (fin(w) ? w : -1) >= (fin(a) ? a : -1) ? 'with' : 'against';
  }
  return { withHit, againstHit, first };
}

// Replay bars from index `from` through both state machines. `m` = { prevSq, open, endAt, creepAt } per coin, mutated.
// Returns what happened on each bar: squeeze events, breaks, no-breaks, re-entries, paper exits due, creeps.
export function stepCoin(bars, from, m, P = CW) {
  const out = [];
  if (from >= bars.length) return out;
  const W = boxWidths(bars, P.N);
  const q10 = squeezeThresholds(W, Math.max(0, from - 1), bars.length - 1, P);
  const r = logReturns(bars);
  const isSq = (i) => fin(W[i]) && fin(q10.get(i)) && W[i] <= q10.get(i);
  if (m.prevSq == null) m.prevSq = from > 0 ? isSq(from - 1) : false;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i], at = new Date(b.openTime).toISOString();
    // 1. an open box: the first close outside it within searchBars bars, else no break
    if (m.open) {
      m.open.seen++;
      if (b.close > m.open.top || b.close < m.open.bottom) {
        const dir = b.close > m.open.top ? 1 : -1;
        out.push({ kind: 'break', at, index: i, dir, close: b.close, event: m.open });
        m.endAt = b.openTime; m.open = null;
      } else if (m.open.seen >= P.searchBars) {
        out.push({ kind: 'nobreak', at, event: m.open });
        m.endAt = b.openTime; m.open = null;
      }
    }
    // 2. a new squeeze: the first squeeze bar after a non-squeeze bar, after the previous event has ended
    const sq = isSq(i);
    if (sq && !m.prevSq && !m.open && !(b.openTime <= (m.endAt ?? -Infinity))) {
      let top = -Infinity, bottom = Infinity;
      for (let k = i - P.N + 1; k <= i; k++) { top = Math.max(top, bars[k].high); bottom = Math.min(bottom, bars[k].low); }
      m.open = { at, top, bottom, widthPct: 100 * Math.expm1(W[i]), q10Pct: 100 * Math.expm1(q10.get(i)), seen: 0 };
      out.push({ kind: 'squeeze', at, index: i, event: { ...m.open } });
    }
    m.prevSq = sq;
    // 3. a calm creep, at least declusterHours after the last one
    const c = creepAt(r, i, P);
    if (c?.calm && (m.creepAt == null || b.openTime - m.creepAt >= P.declusterHours * HOUR)) {
      m.creepAt = b.openTime;
      out.push({ kind: 'creep', at, index: i, dir: c.dir, creepPct: 100 * Math.expm1(Math.abs(c.R)), sigma: c.sigma, close: b.close });
    }
    m.lastAt = b.openTime;
  }
  return out;
}

const pct = (x, d = 1) => `${x >= 0 ? '+' : ''}${x.toFixed(d)}%`;
const share = (x) => `${Math.round(x * 100)}%`;

export function creepAlert(coin, c, record) {
  const E = CW_EVIDENCE, closeUtc = new Date(Date.parse(c.at) + HOUR).toISOString().slice(11, 16);
  const moved = c.dir > 0 ? 'rose' : 'fell', thrPct = 100 * Math.expm1(CW.KS * c.sigma);
  const lines = [
    `${coin} ${moved} ${Math.abs(c.creepPct).toFixed(1)}% in the 24 hours to ${closeUtc} UTC, steadily (no hour carried more than a third of it), after a calm day.`,
    '',
    `History (the 8 tracked coins, 2018-26, ${E.creeps} such creeps): an hour reaching 3 times the usual hourly move in the same direction came within the next 24 hours ${share(E.withShare)} of the time, against ${share(E.withBase)} on ordinary days. In 2026 the gap has nearly closed: ${share(E.with2026)} against ${share(E.base2026)}. An hour the other way: ${share(E.against)} against ${share(E.againstBase)}.`,
    `For ${coin} now, 3 times the usual hourly move is about ${thrPct.toFixed(1)}% from an hour's open.`,
    `What did not hold: such a spike reversed no more often than any spike (${share(E.spikeRev)} vs ${share(E.ordRev)}), and fading it lost ${Math.abs(E.fade).toFixed(2)}% a trade after fees.`,
    record?.n ? `This watch so far (since 12-09): ${record.withHits} of ${record.n} creeps had a same-direction 3x hour within 24 hours, ${record.againstHits} an opposite one.` : 'This watch so far (since 12-09): no creeps scored yet.',
    '',
    'Size, not direction: a reason to watch it or cut leverage, not to enter.'
  ];
  return { title: `${coin} calm creep: ${pct(c.dir * Math.abs(c.creepPct))} in 24h`.replace(/[^\x20-\x7E]/g, ''), message: lines.join('\n') };
}

// Paper result of one squeeze break: the registered (signal-close) version and the quoted version.
export function paperResult(p, P = CW) {
  const research = fin(p.exitClose) && fin(p.signalClose) ? p.dir * Math.log(p.exitClose / p.signalClose) - P.cost : null;
  const quoted = fin(p.entryPx) && fin(p.exitPx) ? p.dir * Math.log(p.exitPx / p.entryPx) - 2 * P.takerFee : null;
  // Funding paid or received while holding (positive rates: longs pay). Codex review 2026-12-12.
  const quotedFunded = fin(quoted) && fin(p.funding) ? quoted + p.funding : null;
  return { research, quoted, quotedFunded };
}

// ---- the job step ----------------------------------------------------------------------------------

const monthFile = (dir, ms) => join(dir, `consolidation-${new Date(ms).toISOString().slice(0, 7)}.ndjson`);
function loadJson(p, dflt) { if (!existsSync(p)) return dflt; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return dflt; } }
function saveJson(p, v) { const tmp = `${p}.tmp`; writeFileSync(tmp, JSON.stringify(v)); renameSync(tmp, p); }
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : null);

async function loadBars(fetchJson, dataDir, coin, now, P, log) {
  const p = join(dataDir, 'cw-bars', `${coin}.json`), oldest = now - P.cacheHours * HOUR;
  let cached = loadJson(p, []).filter((b) => b[0] >= oldest);
  const lastOpen = cached.length ? cached[cached.length - 1][0] : null;
  const missing = lastOpen == null ? P.cacheHours : Math.ceil((now - lastOpen) / HOUR) + 1;
  const fill = missing > 900;
  const rows = [];
  let endTime = null;
  const pages = fill ? Math.ceil(P.cacheHours / 1000) : 1;
  for (let page = 0; page < pages; page++) {
    const limit = fill ? 1000 : Math.max(2, missing);
    const k = await fetchJson(`${FAPI}/fapi/v1/klines?symbol=${coin}USDT&interval=1h&limit=${limit}${endTime != null ? `&endTime=${endTime}` : ''}`);
    if (!Array.isArray(k) || !k.length) break;
    rows.unshift(...k);
    if (!fill || k.length < limit || Number(k[0][0]) <= oldest) break;
    endTime = Number(k[0][0]) - 1;
    await sleep(P.fillGapMs);
  }
  const m = new Map(cached.map((b) => [b[0], b]));
  // [open time, open, high, low, close]; only closed hours
  for (const x of rows) if (Number(x[6]) < now) m.set(Number(x[0]), [Number(x[0]), Number(x[1]), Number(x[2]), Number(x[3]), Number(x[4])]);
  cached = [...m.values()].filter((b) => b[0] >= oldest).sort((a, b) => a[0] - b[0]);
  saveJson(p, cached);
  if (fill) log(`consolidation-watch ${coin}: cache filled, ${cached.length} hours`);
  return cached.map(([openTime, open, high, low, close]) => ({ openTime, open, high, low, close }));
}

// Sum of funding over the hold, signed for the position: -dir x the rates settled after entry, up to the exit.
async function fundingOver(fetchJson, coin, dir, fromMs, toMs) {
  try {
    const rows = await fetchJson(`${FAPI}/fapi/v1/fundingRate?symbol=${coin}USDT&startTime=${fromMs + 1}&endTime=${toMs}&limit=20`);
    if (!Array.isArray(rows)) return null;
    return -dir * rows.filter((r) => Number(r.fundingTime) > fromMs && Number(r.fundingTime) <= toMs).reduce((a, r) => a + Number(r.fundingRate), 0);
  } catch { return null; }
}

async function quote(fetchJson, coin, now) {
  try {
    const q = await fetchJson(`${FAPI}/fapi/v1/ticker/bookTicker?symbol=${coin}USDT`);
    const bid = Number(q?.bidPrice), ask = Number(q?.askPrice);
    if (!(bid > 0 && ask > 0)) return null;
    return { bid, ask, at: new Date(Number(q.time) || now).toISOString(), spreadBp: 1e4 * (ask - bid) / ((ask + bid) / 2) };
  } catch { return null; }
}

const newCreepRecord = () => ({ n: 0, withHits: 0, againstHits: 0, firstWith: 0, firstAgainst: 0 });
const newPaperRecord = () => ({ n: 0, researchSum: 0, researchWins: 0, quotedN: 0, quotedSum: 0, missed: 0 });

export async function runConsolidationStep({ fetchJson, st, post, dataDir, now, log = console.log, P = CW }) {
  mkdirSync(join(dataDir, 'cw-bars'), { recursive: true });
  const s = st.consolidation ??= {};
  s.since ??= now;                                   // forward record starts at the first run
  s.m ??= {}; s.creepOpen ??= []; s.paperOpen ??= []; s.pending ??= [];
  s.creepRecord ??= newCreepRecord(); s.paperRecord ??= newPaperRecord();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (s.pushDay !== dayKey) { s.pushDay = dayKey; s.pushedToday = 0; }
  const ledger = [], fresh = [], summary = {};
  const isFresh = (atIso) => { const close = Date.parse(atIso) + HOUR; return close >= s.since && now - close <= P.catchUpHours * HOUR; };

  for (const coin of P.coins) {
    let bars;
    try { bars = await loadBars(fetchJson, dataDir, coin, now, P, log); } catch (e) { log(`consolidation-watch ${coin}: ${e.message || e}`); continue; }
    if (bars.length < P.K + P.N + 2) { log(`consolidation-watch ${coin}: ${bars.length} hours, need ${P.K + P.N + 2}`); continue; }
    const m = s.m[coin] ??= {};
    const handled = m.lastAt ?? -Infinity;            // hours already processed and logged
    let from = m.lastAt != null ? bars.findIndex((b) => b.openTime > m.lastAt) : -1;
    if (m.lastAt == null || (from === -1 && bars[0].openTime > m.lastAt) || (from > 0 && bars[from - 1].openTime !== m.lastAt)) {
      // First run, or the cache no longer reaches the last processed hour: rebuild both machines from history.
      // Nothing is pushed or paper-traded for hours that closed before `since` or were handled before.
      for (const k of Object.keys(m)) delete m[k];
      from = Math.max(P.K + P.N, bars.length - P.walkHours);
      log(`consolidation-watch ${coin}: state rebuilt from ${new Date(bars[from].openTime).toISOString()}`);
    }
    if (from === -1) from = bars.length;
    const byTime = new Map(bars.map((b, i) => [b.openTime, i]));
    const events = stepCoin(bars, from, m, P).filter((ev) => Date.parse(ev.at) > handled);
    for (const ev of events) {
      if (ev.kind === 'squeeze' && Date.parse(ev.at) + HOUR >= s.since) ledger.push({ kind: 'squeeze', coin, at: ev.at, top: ev.event.top, bottom: ev.event.bottom, widthPct: ev.event.widthPct, q10Pct: ev.event.q10Pct });
      if (ev.kind === 'nobreak' && Date.parse(ev.at) + HOUR >= s.since) ledger.push({ kind: 'nobreak', coin, at: ev.at, eventAt: ev.event.at });
      if (ev.kind === 'break' && Date.parse(ev.at) + HOUR >= s.since) {
        const p = { coin, eventAt: ev.event.at, top: ev.event.top, bottom: ev.event.bottom, breakAt: ev.at, dir: ev.dir, signalClose: ev.close };
        if (isFresh(ev.at)) {
          const q = await quote(fetchJson, coin, now);
          if (q) Object.assign(p, { entryQuote: q, entryPx: ev.dir > 0 ? q.ask : q.bid });
          else p.missed = 'no quote at entry';
        } else p.missed = 'job late at entry';
        s.paperOpen.push(p);
        ledger.push({ kind: 'paper-entry', ...p });
      }
      if (ev.kind === 'creep' && Date.parse(ev.at) + HOUR >= s.since) {
        const c = { coin, at: ev.at, dir: ev.dir, creepPct: ev.creepPct, sigma: ev.sigma, close: ev.close };
        s.creepOpen.push(c);
        ledger.push({ kind: 'creep', ...c, thrPct: 100 * Math.expm1(P.KS * ev.sigma), fresh: isFresh(ev.at) });
        if (isFresh(ev.at)) fresh.push(c);
      }
    }
    // Score creeps and close paper trades whose windows have closed (index by time in the current cache).
    s.creepOpen = s.creepOpen.filter((c) => {
      if (c.coin !== coin) return true;
      const i = byTime.get(Date.parse(c.at));
      if (i == null) { ledger.push({ kind: 'creep-unscored', ...c }); return false; }
      const o = creepOutcome(bars, i, c.sigma, c.dir, P);
      if (!o) return true;
      const r = s.creepRecord; r.n++; r.withHits += o.withHit ? 1 : 0; r.againstHits += o.againstHit ? 1 : 0;
      r.firstWith += o.first === 'with' ? 1 : 0; r.firstAgainst += o.first === 'against' ? 1 : 0;
      ledger.push({ kind: 'creep-scored', ...c, ...o, scoredAt: new Date(now).toISOString() });
      return false;
    });
    const keep = [];
    for (const p of s.paperOpen) {
      if (p.coin !== coin) { keep.push(p); continue; }
      const j = byTime.get(Date.parse(p.breakAt));
      if (j == null) { ledger.push({ kind: 'paper-lost', ...p }); continue; }
      if (j + P.holdBars > bars.length - 1) { keep.push(p); continue; }
      let reentry = null;
      for (let k = j + 1; k <= Math.min(j + P.fakeoutBars, bars.length - 1); k++) {
        if (p.dir > 0 ? bars[k].close <= p.top : bars[k].close >= p.bottom) { reentry = new Date(bars[k].openTime).toISOString(); break; }
      }
      const exitBar = bars[j + P.holdBars], exitAt = new Date(exitBar.openTime).toISOString();
      const x = { ...p, exitAt, exitClose: exitBar.close, reentry, hourLaterClose: bars[j + 1].close };
      if (isFresh(exitAt) && fin(p.entryPx)) {
        const q = await quote(fetchJson, coin, now);
        if (q) Object.assign(x, { exitQuote: q, exitPx: p.dir > 0 ? q.bid : q.ask });
        else x.exitMissed = 'no quote at exit';
      } else if (fin(p.entryPx)) x.exitMissed = 'job late at exit';
      if (fin(x.entryPx) && fin(x.exitPx)) {
        const from = Date.parse(p.entryQuote?.at) || Date.parse(p.breakAt) + HOUR, to = Date.parse(x.exitQuote?.at) || exitBar.openTime + HOUR;
        x.funding = await fundingOver(fetchJson, coin, p.dir, from, to);
      }
      const res = paperResult(x, P);
      Object.assign(x, { netResearch: res.research, netQuoted: res.quoted, netQuotedFunded: res.quotedFunded });
      const r = s.paperRecord; r.n++;
      if (fin(res.quotedFunded)) { r.fundedN = (r.fundedN || 0) + 1; r.fundedSum = (r.fundedSum || 0) + res.quotedFunded; }
      if (fin(res.research)) { r.researchSum += res.research; r.researchWins += res.research > 0 ? 1 : 0; }
      if (fin(res.quoted)) { r.quotedN++; r.quotedSum += res.quoted; } else r.missed++;
      ledger.push({ kind: 'paper-exit', ...x, closedAt: new Date(now).toISOString() });
    }
    s.paperOpen = keep;
    summary[coin] = { open: m.open ? m.open.at : null, lastCreep: m.creepAt ? new Date(m.creepAt).toISOString() : null };
  }

  // (b) the phone: fresh creeps, oldest first, within the day's cap; failed sends retried for catchUpHours.
  const retry = s.pending.filter((c) => isFresh(c.at));
  const queue = [...retry, ...fresh].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const failed = [], sent = [];
  for (const c of queue) {
    if (!post) break;
    if (s.pushedToday >= P.pushPerDay) { ledger.push({ kind: 'creep-capped', coin: c.coin, at: c.at }); continue; }
    try { await post({ ...creepAlert(c.coin, c, s.creepRecord), tags: 'eyes' }); s.pushedToday++; sent.push(c); ledger.push({ kind: 'creep-pushed', coin: c.coin, at: c.at, deliveredAt: new Date(now).toISOString() }); }
    catch (e) { failed.push(c); log(`consolidation-watch push failed: ${e.message || e}`); }
  }
  s.pending = failed;
  if (ledger.length) appendFileSync(monthFile(dataDir, now), ledger.map((x) => JSON.stringify({ version: P.id, ...x })).join('\n') + '\n');
  const pr = s.paperRecord, cr = s.creepRecord;
  log(`consolidation-watch: creeps new ${fresh.length}, pushed ${sent.length} (today ${s.pushedToday}/${P.pushPerDay}), record ${cr.withHits}/${cr.n} with; `
    + `paper open ${s.paperOpen.length}, closed ${pr.n} (signal-close net ${pr.n ? (100 * pr.researchSum / pr.n).toFixed(3) : '-'}%, quoted ${pr.quotedN ? (100 * pr.quotedSum / pr.quotedN).toFixed(3) : '-'}%, with funding ${pr.fundedN ? (100 * pr.fundedSum / pr.fundedN).toFixed(3) : '-'}%); `
    + `boxes open: ${Object.entries(summary).filter(([, v]) => v.open).map(([k, v]) => `${k} ${v.open.slice(5, 13)}`).join(', ') || 'none'}`);
  return { fresh, sent, ledger, summary };
}
