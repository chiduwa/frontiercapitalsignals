// Seasonal watch: what a coin did at this time of year in past years, frozen before the outcome and scored against plain history.
// RESEARCH ONLY. It feeds no bot, no weight and no published signal. Doc: docs/SEASONAL_WATCH.md. No D1 writes, no orders.
//
// Kwame, 2026-12-26: "how they usually behave specifically now and the first two weeks in the new year especially based on their
// performace in the immediate preceeding weeks" (lab PATTERNS P-55 and P-56), then recurring forecasts like it, scored per coin.
//
// Runs inside sim-watch.mjs (same timer, feeds and engine), in its own folder. The weekly 7/14/30-day simulations are untouched.
//  1. ISSUE, once each, append-only, with a sha256:
//       weekly  every Monday from Sunday's close, 7, 14 and 30 days, all year, every coin.
//       P-55    Dec 27 to 31, from the Dec 26 close.
//       P-56    Jan 1 to 14, judged on the weeks before the Dec 26 close as in the lab, issued before Jan 1.
//     Past years are the same calendar date in every earlier year. Four groups: all of them, those with the same 30-day sign as
//     now (the main one, fixed in advance), the same 14-day sign, and both.
//  2. THE FORECAST is plain history moved a little towards those past years: weight n / (n + 10). With 3 to 9 years it can only
//     lean. Under 3 past years there is no forecast, only the count.
//  3. SCORE when the window has closed: chance of a rise (Brier) and range (quantile loss) against plain history, plus the
//     furthest price went against and for the entry. Coins move together, so the record counts start dates, not coins.
//     The entry of a weekly or P-55 start is the close frozen in its row, even if the feed later revises that day.
//  4. HONEST GAPS. Every row says how many hours of its first day had passed when it was issued. Over 1 hour is labelled. Issued more than 8 hours after its start: late, scored apart, never in the record. After 36 hours: missed, written
//     down as missed, never filled in afterwards. Candles that never arrive: unscored.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SETUP_COINS } from './setups.mjs';
import { splitMessage } from './levels-watch.mjs';
import { QS, completedDay, cover80, dailyBars, fmtPrice, pinball, prepare, quantileSorted } from './sim-watch.mjs';

const DAY = 86_400_000, HOUR = 3_600_000, finite = Number.isFinite;
export const dayNum = (day) => Math.round(Date.parse(day + 'T00:00:00Z') / DAY);
export const isoDay = (n) => new Date(n * DAY).toISOString().slice(0, 10);

export const SEASONAL = Object.freeze({
  id: 'seasonal-watch-v1',
  assets: SETUP_COINS,
  weekly: [7, 14, 30],
  // cond: the close the preceding weeks are judged on. gap: days from there to the entry close. H: days held.
  windows: [{ lane: 'P-55', name: 'Dec 27 to 31', cond: '12-26', gap: 0, H: 5 }, { lane: 'P-56', name: 'Jan 1 to 14', cond: '12-26', gap: 5, H: 14 }],
  main: 'same30',
  shrink: 10,             // past years are worth n / (n + 10); chosen before any forward outcome, not tuned
  minYears: 3,
  minHistory: 365,
  wholeHours: 1,          // the 00:41 run; a start issued later than this is labelled as part of the way into its first day
  onTimeHours: 8,         // the 00:41 and 06:41 runs
  lateHours: 36,          // as the weekly simulations
  giveUpDays: 10,
  minDates: 20            // start dates before the record is described as better or worse
});
export const GROUPS = Object.freeze({ all: () => true, same30: (p, now) => p.d30 === now.d30, same14: (p, now) => p.d14 === now.d14, both: (p, now) => p.d30 === now.d30 && p.d14 === now.d14 });

// ---- engine (pure) ----------------------------------------------------------------------------------

// bars: [{day, c, h, l}] in any order. Index = calendar day; a missing or impossible candle is a hole, never carried forward.
export function series(bars, upTo = null) {
  const ok = (b) => completedDay(b.day, '9999-12-31') && b.c > 0 && b.l > 0 && b.l <= b.c && b.c <= b.h && finite(b.h);
  const by = new Map(bars.filter((b) => ok(b) && (!upTo || b.day <= upTo)).map((b) => [b.day, b])), days = [...by.keys()].sort();
  if (!days.length) return null;
  const daily = [];
  for (let n = dayNum(days[0]); n <= dayNum(days.at(-1)); n++) { const day = isoDay(n), b = by.get(day); daily.push({ day, c: b ? b.c : NaN, h: b ? b.h : NaN, l: b ? b.l : NaN }); }
  return { ...prepare(daily), first: dayNum(days[0]), daily, windows: new Map() };
}
// The holding window after day s: log return, and the furthest below and above the entry close. null if any day is missing.
// ref: the entry close frozen at issue. Without it the entry is the feed's own close.
export function outcome(A, s, gap, H, ref = null) {
  const e = s + gap;
  if (e < 0 || e + H >= A.n || A.cf[e + H + 1] - A.cf[e + 1] !== H || !(ref > 0 || finite(A.lp[e]))) return null;
  let lo = Infinity, hi = -Infinity;
  for (let i = e + 1; i <= e + H; i++) { lo = Math.min(lo, A.daily[i].l); hi = Math.max(hi, A.daily[i].h); }
  const c = ref > 0 ? Math.log(ref) : A.lp[e];
  return { r: A.lp[e + H] - c, lo: Math.min(0, Math.log(lo) - c), hi: Math.max(0, Math.log(hi) - c) };
}
function outcomes(A, gap, H) {
  const key = `${gap}|${H}`;
  if (!A.windows.has(key)) A.windows.set(key, Array.from({ length: A.n }, (_, s) => (A.sig[s] > 0 ? outcome(A, s, gap, H) : null)));
  return A.windows.get(key);
}
const sortedNum = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => quantileSorted(sortedNum(xs), 0.5);
const r6 = (x) => +x.toFixed(6);
const change = (A, t, n) => (t >= n ? A.lp[t] - A.lp[t - n] : NaN);
const signs = (A, t) => { const a = change(A, t, 30), b = change(A, t, 14); return finite(a) && finite(b) ? { d30: a >= 0, d14: b >= 0 } : null; };

// The same calendar date in every earlier year (Feb 29 becomes Feb 28).
export function pastYears(A, t, gap, H) {
  const [y, m, d] = A.days[t].split('-').map(Number), all = outcomes(A, gap, H), out = [];
  for (let yy = new Date(A.first * DAY).getUTCFullYear(); yy < y; yy++) {
    const dd = m === 2 && d === 29 && new Date(Date.UTC(yy, 1, 29)).getUTCMonth() !== 1 ? 28 : d;
    const s = Math.round(Date.UTC(yy, m - 1, dd) / DAY) - A.first;
    if (s < 0 || s + gap + H > t || !all[s]) continue;
    const g = signs(A, s); if (g) out.push({ year: yy, s, ...g, ...all[s] });
  }
  return out;
}
// Everything known at the close of day t. Nothing after t is read: past windows must have ended by t.
export function forecast(A, t, gap, H, P = SEASONAL) {
  const now = signs(A, t), sig = A.sig[t];
  if (!now || !(sig > 0)) return null;
  const all = outcomes(A, gap, H), base = [];
  for (let s = A.L; s <= t - gap - H; s++) if (all[s]) base.push({ k: sig / A.sig[s], ...all[s] });
  if (base.length < 30) return null;
  const q = QS.map(((v) => (p) => r6(quantileSorted(v, p)))(sortedNum(base.map((b) => b.r * b.k))));
  const up = base.filter((b) => b.r > 0).length / base.length, lows = sortedNum(base.map((b) => b.lo * b.k)), highs = sortedNum(base.map((b) => b.hi * b.k));
  const past = pastYears(A, t, gap, H), groups = {};
  for (const [name, keep] of Object.entries(GROUPS)) {
    const x = past.filter((p) => keep(p, now)), n = x.length;
    const g = groups[name] = { n, years: x.map((p) => p.year), up: x.filter((p) => p.r > 0).length };
    if (!n) continue;
    Object.assign(g, { typical: r6(median(x.map((p) => p.r))), typicalLow: r6(median(x.map((p) => p.lo))), worstLow: r6(Math.min(...x.map((p) => p.lo))) });
    if (n < P.minYears) continue;
    const w = n / (n + P.shrink), move = w * (median(x.map((p) => p.r * sig / A.sig[p.s])) - q[9]);
    g.pUp = r6((g.up + P.shrink * up) / (n + P.shrink)); g.q = q.map((v) => r6(v + move));
  }
  return { sig: r6(sig), d30: r6(change(A, t, 30)), d14: r6(change(A, t, 14)), groups,
    base: { n: base.length, pUp: r6(up), q, low20: r6(quantileSorted(lows, 0.2)), high80: r6(quantileSorted(highs, 0.8)) } };
}
const brier = (p, up) => r6((p - (up ? 1 : 0)) ** 2);
const lean = (p) => (p > 0.5 ? 1 : p < 0.5 ? -1 : 0);
export function score(issue, o) {
  const up = o.r > 0, one = (f) => ({ brier: brier(f.pUp, up), loss: r6(pinball(f.q, o.r)), held: cover80(f.q, o.r), lean: lean(f.pUp), right: lean(f.pUp) ? (lean(f.pUp) > 0) === up : null });
  return { ret: r6(o.r), low: r6(o.lo), high: r6(o.hi), up, lowReached: o.lo <= issue.base.low20, highReached: o.hi >= issue.base.high80, base: one(issue.base),
    groups: Object.fromEntries(Object.entries(issue.groups).filter(([, g]) => g.q).map(([k, g]) => [k, { n: g.n, ...one(g) }])) };
}

// ---- what is due when -------------------------------------------------------------------------------

// Every start whose conditions closed on or after `from`, up to `today` (an unfinished day). opens: when it can first be issued.
export function schedule(from, today, P = SEASONAL) {
  const out = [], T = dayNum(today);
  const add = (lane, name, cond, gap, H) => out.push({ lane, name, cond: isoDay(cond), gap, H, start: isoDay(cond + gap + 1), end: isoDay(cond + gap + H), startMs: (cond + gap + 1) * DAY });
  for (let n = dayNum(from); n < T; n++) {
    if (new Date(n * DAY).getUTCDay() === 0) for (const H of P.weekly) add('weekly', `${H} days`, n, 0, H);
    for (const w of P.windows) if (isoDay(n).slice(5) === w.cond) add(w.lane, w.name, n, w.gap, w.H);
  }
  return out;
}
export const timing = (job, now, P = SEASONAL) => { const h = (now - job.startMs) / HOUR; return h <= P.onTimeHours ? 'on time' : h <= P.lateHours ? 'late' : 'missed'; };
const hoursIn = (job, now) => Math.max(0, +((now - job.startMs) / HOUR).toFixed(2));
const frozen = (is) => (is.gap === 0 ? is.ref : null);          // the one entry price known when the row was written
const jobId = (job, asset) => `S|${job.lane}|${job.cond}|${asset}|${job.H}`;
// Everything but the stamp itself, so an edited row is caught before it is scored.
export const stamp = (row) => { const { sha256, ...rest } = row; return createHash('sha256').update(JSON.stringify(rest)).digest('hex'); };

// ---- the record -------------------------------------------------------------------------------------

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
// On-time rows that had a forecast in the main group. dates: one vote per lane, length and start date, whatever the number of coins.
export function record(settled, P = SEASONAL, group = P.main) {
  const rows = settled.filter((s) => s.status === 'scored' && s.timing === 'on time' && s.groups[group]), by = new Map();
  for (const s of rows) { const k = `${s.lane}|${s.H}|${s.cond}`; by.set(k, [...(by.get(k) || []), s]); }
  const gains = [...by.values()].map((v) => mean(v.map((s) => s.base.brier - s.groups[group].brier))), leaned = rows.filter((s) => s.groups[group].right != null);
  return { rows: rows.length, starts: new Set(rows.map((s) => s.cond)).size, tests: gains.length, better: gains.filter((g) => g > 0).length, gain: mean(gains),
    leaned: leaned.length, right: leaned.filter((s) => s.groups[group].right).length, baseRight: leaned.filter((s) => s.base.right).length,
    held: rows.filter((s) => s.groups[group].held).length, partial: rows.filter((s) => s.first_day_hours > P.wholeHours).length,
    late: settled.filter((s) => s.status === 'scored' && s.timing === 'late').length };
}
export function scoreboard(settled, P = SEASONAL) {
  const out = { byCoin: {}, groups: {} };
  for (const g of Object.keys(GROUPS)) out.groups[g] = record(settled, P, g);
  for (const a of P.assets) for (const [lane, H] of [...P.weekly.map((h) => ['weekly', h]), ...P.windows.map((w) => [w.lane, w.H])]) {
    const rows = settled.filter((s) => s.asset === a && s.lane === lane && s.H === H), r = record(rows, P);
    const done = rows.filter((s) => s.status === 'scored' && s.timing === 'on time');
    if (rows.length) (out.byCoin[a] ||= {})[`${lane} ${H}d`] = { scored: r.rows, right: r.right, leaned: r.leaned, plainRight: r.baseRight, brierGain: finite(r.gain) ? r6(r.gain) : null, inRange: r.held, partialFirstDay: r.partial,
      worstLow: done.length ? Math.min(...done.map((s) => s.low)) : null, late: r.late, noForecast: done.length - r.rows, unscored: rows.filter((s) => s.status === 'unscored').length };
  }
  return out;
}

// ---- the message ------------------------------------------------------------------------------------

const pc = (logMove) => { const v = 100 * Math.expm1(logMove); return Math.abs(v) < 0.05 ? '0%' : `${v >= 0 ? '+' : ''}${v.toFixed(Math.abs(v) < 9.95 ? 1 : 0)}%`; };
export const short = (day) => new Date(dayNum(day) * DAY).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const yearsUp = (g, P) => (g.n >= P.minYears ? `${g.up} of ${g.n}` : g.n ? `only ${g.n} past year${g.n === 1 ? '' : 's'}` : 'no past years');
const word = (l) => (l > 0 ? 'up' : l < 0 ? 'down' : 'no lean');
const issuedNote = (xs, P) => {
  const late = xs.filter((x) => x.timing === 'late'), part = xs.filter((x) => x.timing !== 'late' && x.first_day_hours > P.wholeHours);
  const who = (v) => (v.length === xs.length ? '' : `${v.map((x) => x.asset).join(', ')} `), h = (v) => Math.round(Math.max(...v.map((x) => x.first_day_hours)));
  return [part.length && `${who(part)}issued ${h(part)} hours into the first day`, late.length && `${who(late)}issued late, not counted`].filter(Boolean).map((x) => ` (${x})`).join('');
};
// ended: rows settled since the last message, however long after their end the candles arrived.
export function formatSeason({ today, running, settled, ended = [], closes, stale = [], P = SEASONAL }) {
  const L = ['How often each coin rose at this time of year, in years when its last 30 days pointed the same way as now. Few years, so history and not odds.'];
  const progress = (x) => (x.now ? `${pc(x.now.r)}, lowest ${pc(x.now.lo)}` : 'no price yet');
  for (const w of P.windows) {
    const xs = running.filter((x) => x.issue.lane === w.lane); if (!xs.length) continue;
    const one = xs[0].issue, wait = dayNum(one.start) - dayNum(today);
    L.push('', `${w.name.toUpperCase()}: ${wait > 0 ? `starts in ${wait} day${wait === 1 ? '' : 's'}` : wait === 0 ? 'started today' : `${-wait} of ${w.H} days done`}${issuedNote(xs.map((x) => x.issue), P)}`);
    for (const { issue, now } of xs) {
      const g = issue.groups[P.main];
      L.push(`${issue.asset}: ${g.q ? `rose ${yearsUp(g, P)}${wait < 0 ? '' : `, typical ${pc(g.typical)}, dip ${pc(g.typicalLow)}`}, leans ${word(lean(g.pUp))}` : yearsUp(g, P)}${wait < 0 ? `. Now ${progress({ now })}` : ''}`);
    }
  }
  const weekly = running.filter((x) => x.issue.lane === 'weekly'), newest = weekly.map((x) => x.issue.cond).sort().at(-1);
  if (newest) {
    const xs = weekly.filter((x) => x.issue.cond === newest);
    L.push('', `FROM THE ${short(newest).toUpperCase()} CLOSE: rose in the next ${P.weekly.join(' / ')} days, and the lean${issuedNote(P.assets.map((a) => xs.find((x) => x.issue.asset === a)?.issue).filter(Boolean), P)}`);
    for (const a of P.assets) {
      const mine = P.weekly.map((H) => xs.find((x) => x.issue.asset === a && x.issue.H === H)), any = mine.find(Boolean); if (!any) continue;
      const gs = mine.map((x) => x?.issue.groups[P.main]), few = gs.every((g) => !g || g.n < P.minYears);
      L.push(`${a} ${fmtPrice(closes[a])}: ${few ? yearsUp(gs.find(Boolean), P) : gs.map((g) => (g ? (g.q ? `${yearsUp(g, P)} ${word(lean(g.pUp))}` : yearsUp(g, P)) : 'ended')).join(' / ')}${any.now ? `. Now ${progress(any)}` : ''}`);
    }
  }
  if (ended.length) {
    L.push('', 'RESULTS');
    const by = new Map();
    for (const s of ended) { const k = [s.name, s.start, s.timing].join('|'); by.set(k, [...(by.get(k) || []), s]); }
    const slow = (s) => (dayNum(s.settled_at.slice(0, 10)) > dayNum(s.end) + 1 ? ', came late' : '');
    for (const v of by.values()) {
      const s0 = v[0], g = (s) => s.groups?.[P.main], done = v.filter((s) => s.status === 'scored'), pick = (right) => done.filter((s) => g(s) && g(s).right === right);
      const right = pick(true), miss = pick(false), none = done.filter((s) => !right.includes(s) && !miss.includes(s)), lost = v.filter((s) => s.status !== 'scored');
      const list = (label, xs, one) => { if (xs.length) L.push(`${label}: ${xs.map(one).join(', ')}`); };
      L.push(`${s0.name}${s0.lane === 'weekly' ? ` from ${short(s0.start)}` : ''}${issuedNote(v, P)}${right.length + miss.length ? `: ${right.length} of ${right.length + miss.length} right, plain history ${[...right, ...miss].filter((s) => s.base.right).length}` : ''}`);
      const called = (s) => `${s.asset} leaned ${word(g(s).lean)} (${pc(s.ret)}${slow(s)})`;
      list('Right', right, called); list('Miss', miss, called); list('No lean', none, (s) => `${s.asset} (${pc(s.ret)}${slow(s)})`);
      list('No result, prices missing', lost, (s) => s.asset);
      if (done.length) { const worst = done.reduce((x, y) => (y.low < x.low ? y : x)); L.push(`Deepest dip: ${worst.asset} ${pc(worst.low)}`); }
    }
  }
  const r = record(settled, P);
  L.push('', !r.leaned ? 'Record: nothing scored yet.' : `Record: right way ${r.right} of ${r.leaned}, plain history ${r.baseRight}, from ${r.starts} start date${r.starts === 1 ? '' : 's'}.${r.starts < P.minDates ? ' Too few to judge.' : r.better > r.tests / 2 && r.gain > 0 ? ' Slightly closer than plain history so far.' : ' No better than plain history so far.'}`);
  if (stale.length) L.push(`No fresh price for ${stale.join(', ')}.`);
  L.push('On 2021 to 2026 prices the weekly leans did no better than plain history. Not a buy or sell call.');
  return { title: `Season check ${short(today)}`, message: L.join('\n') };
}

// ---- I/O --------------------------------------------------------------------------------------------

export const writeJson = (f, x) => { writeFileSync(f + '.tmp', JSON.stringify(x)); renameSync(f + '.tmp', f); };
export function readRows(dir, prefix) {
  const rows = []; let bad = 0;
  for (const f of readdirSync(dir).filter((x) => x.startsWith(prefix) && x.endsWith('.ndjson')).sort()) {
    for (const l of readFileSync(join(dir, f), 'utf8').split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch { bad++; } }
  }
  return { rows, bad };
}
export function append(file, row) {
  const cut = existsSync(file) && !/(^|\n)$/.test(readFileSync(file, 'utf8'));       // a run stopped mid-line: start a new one
  appendFileSync(file, (cut ? '\n' : '') + JSON.stringify(row) + '\n');
}
// Own cache beside the simulations' closes: these rows need the day's high and low. The last 40 days are read again each run.
export async function loadBars(asset, { fetchJson, postJson, dataDir, nowMs }) {
  const dir = join(dataDir, 'bars'), f = join(dir, `${asset}.json`), today = isoDay(Math.floor(nowMs / DAY));
  mkdirSync(dir, { recursive: true });
  const good = (b) => completedDay(b?.day, today) && b.c > 0 && b.l > 0 && b.l <= b.c && b.c <= b.h && finite(b.h);
  let have = []; try { if (existsSync(f)) have = JSON.parse(readFileSync(f, 'utf8')).filter(good); } catch { /* rebuilt from the feed */ }
  const sinceDay = have.length ? isoDay(dayNum(have.at(-1).day) - 40) : asset === 'HYPE' ? '2024-11-01' : '2017-01-01';
  const by = new Map(have.map((b) => [b.day, b]));
  for (const b of await dailyBars(asset, { fetchJson, postJson, sinceDay, nowMs })) if (good(b)) by.set(b.day, b);
  const out = [...by.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  writeJson(f, out);
  return out;
}

export async function runSeasonal({ fetchJson, postJson, post = null, dataDir, now = Date.now(), P = SEASONAL, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const at = new Date(now).toISOString(), today = at.slice(0, 10), yesterday = isoDay(dayNum(today) - 1), errors = [];
  const statePath = join(dataDir, 'state.json');
  // from: the first close this log is answerable for. Earlier starts are not claimed and not listed as missed.
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { from: isoDay(dayNum(today) - 7), firstRun: at, told: [], built: null };
  const save = () => writeJson(statePath, state);
  save();
  const A = {};
  for (const a of P.assets) {
    try { A[a] = series(await loadBars(a, { fetchJson, postJson, dataDir, nowMs: now }), yesterday); if (!A[a]) errors.push(`${a}: no candles`); }
    catch (e) { errors.push(`${a}: ${e.message || e}`); }
  }
  // 1. issue
  const old = readRows(dataDir, 'issues-'), done = readRows(dataDir, 'settled-');
  let damaged = old.bad + done.bad; const seen = new Set(), issues = [], issued = [], missed = [];
  for (const r of old.rows) {
    if (seen.has(r.id)) continue;
    if (r.sha256 !== stamp(r)) { damaged++; seen.add(r.id); continue; }                 // left where it is, not scored, not written again
    seen.add(r.id); issues.push(r);
  }
  if (damaged) errors.push(`${damaged} damaged row(s) left out`);
  const put = (row) => { row.sha256 = stamp(row); append(join(dataDir, `issues-${row.cond.slice(0, 4)}.ndjson`), row); seen.add(row.id); issues.push(row); };
  const holes = new Set();
  for (const job of schedule(state.from, today, P)) for (const a of P.assets) {
    const id = jobId(job, a); if (seen.has(id)) continue;
    const when = timing(job, now, P), { startMs, ...plan } = job, head = { id, protocol: P.id, asset: a, ...plan };
    if (when === 'missed') { const row = { ...head, status: 'missed', reason: 'no run or no complete candles in time', noted_at: at }; put(row); missed.push(row); continue; }
    const S = A[a], t = S ? dayNum(job.cond) - S.first : -1;
    if (!S || t >= S.n || !finite(S.lp[t])) continue;                                    // no close yet: tried again until it counts as missed
    const f = t >= P.minHistory ? forecast(S, t, job.gap, job.H, P) : null;
    if (!f && t >= P.minHistory) { holes.add(a); continue; }                              // a hole in the last 60 days: the feed may still fill it
    const row = f ? { ...head, status: 'issued', timing: when, issued_at: at, first_day_hours: hoursIn(job, now), ref: S.daily[t].c, ...f } : { ...head, status: 'no forecast', reason: 'too little price history', noted_at: at };
    put(row); if (f) issued.push(row);
  }
  if (holes.size) errors.push(`${[...holes].join(', ')}: candles missing in the last 60 days, no forecast yet`);
  // 2. score what has ended
  const settledIds = new Set(done.rows.map((r) => r.id)), settled = [...done.rows], fresh = [], running = [];
  for (const is of issues) {
    if (is.status !== 'issued' || settledIds.has(is.id)) continue;
    const S = A[is.asset], s = S ? dayNum(is.cond) - S.first : -1, over = is.end < today, head = { id: is.id, asset: is.asset, lane: is.lane, name: is.name, H: is.H, cond: is.cond, start: is.start, end: is.end, timing: is.timing, first_day_hours: is.first_day_hours };
    const o = over && S ? outcome(S, s, is.gap, is.H, frozen(is)) : null;
    let row = null;
    if (o) row = { ...head, status: 'scored', settled_at: at, entry: frozen(is) ?? S.daily[s + is.gap].c, feed_entry: S.daily[s + is.gap].c || null, exit: S.daily[s + is.gap + is.H].c, ...score(is, o) };
    else if (over && dayNum(today) - dayNum(is.end) > P.giveUpDays) row = { ...head, status: 'unscored', settled_at: at, reason: 'candles missing' };
    if (row) { append(join(dataDir, `settled-${today.slice(0, 7)}.ndjson`), row); settledIds.add(is.id); settled.push(row); fresh.push(row); continue; }
    if (over) continue;
    const k = dayNum(yesterday) - dayNum(is.start) + 1;
    running.push({ issue: is, day: k, now: k > 0 && S && S.days[S.n - 1] === yesterday ? outcome(S, s, is.gap, k, frozen(is)) : null });
  }
  // 3. the day's reading, kept once a day, and the message
  const latest = P.assets.filter((a) => A[a]?.days[A[a].n - 1] === yesterday), stale = P.assets.filter((a) => !latest.includes(a));
  const closes = Object.fromEntries(P.assets.map((a) => [a, latest.includes(a) ? A[a].daily.at(-1).c : NaN])), board = scoreboard(settled, P);
  writeJson(join(dataDir, 'snapshot.json'), { at, from: state.from, errors, stale, scoreboard: board, missed: issues.filter((r) => r.status === 'missed').length,
    running: running.map(({ issue, day, now: o }) => ({ id: issue.id, timing: issue.timing, day, of: issue.H, ...(o ? { ret: r6(o.r), low: r6(o.lo), high: r6(o.hi) } : {}) })) });
  let digest = null, sent = false;
  if (state.pending && state.pending.day !== today) delete state.pending;                // yesterday's reading is not today's news
  if (latest.length && (state.built !== today || (post && !state.told.includes(today)))) {
    // Results are listed until a message carrying them has gone out (or, while muted, been recorded). shown: { day, from, to }.
    const from = state.shown?.day === today ? state.shown.from : state.shown?.to || '', upTo = state.pending?.upTo || at;
    const mark = () => { state.shown = { day: today, from, to: upTo }; };
    digest = state.pending?.digest || formatSeason({ today, running, settled, ended: settled.filter((s) => s.settled_at > from), closes, stale, P });
    if (state.built !== today) {
      append(join(dataDir, `daily-${today.slice(0, 7)}.ndjson`), { day: today, at, digest, running: running.filter((x) => x.now).map(({ issue, day, now: o }) => [issue.id, day, r6(o.r), r6(o.lo), r6(o.hi)]) });
      state.built = today; if (!post) mark();
    }
    if (post) {
      const batch = state.pending ||= { day: today, upTo, digest, parts: splitMessage(digest), sent: 0 };
      save();
      try {
        while (batch.sent < batch.parts.length) { await post(batch.parts[batch.sent]); batch.sent++; save(); }
        sent = true; mark(); state.told = [...state.told, today].slice(-30); delete state.pending;
      } catch (e) { errors.push(`ntfy: ${e.message || e}`); }
    }
  }
  save();
  if (missed.length) log(`seasonal: ${missed.length} starts recorded as missed`);
  return { issued, missed, settled: fresh, running, digest, sent, errors, damaged, scoreboard: board };
}

// ---- replay: the same engine on past Mondays, each cut at its own close ---------------------------------------
// The P-55 and P-56 windows were found on these same years, so only the weekly lane says anything, and only descriptively.
export function replay(barsBy, { from = '2021-01-01', to, P = SEASONAL } = {}) {
  const rows = [];
  for (const [asset, bars] of Object.entries(barsBy)) {
    const S = series(bars); if (!S) continue;
    for (const job of schedule(from, to || isoDay(S.first + S.n), P)) {
      const t = dayNum(job.cond) - S.first; if (t < P.minHistory || t >= S.n) continue;
      const o = outcome(S, t, job.gap, job.H), f = o && forecast(S, t, job.gap, job.H, P); if (!f) continue;
      rows.push({ status: 'scored', timing: 'on time', asset, lane: job.lane, name: job.name, H: job.H, cond: job.cond, end: job.end, ...score(f, o) });
    }
  }
  return rows;
}

// node scripts/seasonal-watch.mjs replay <out.ndjson>   public candles in, one row per past start out. Nothing else is written or sent.
if (process.argv[2] === 'replay' && import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const json = async (url, init) => { const r = await fetch(url, init); if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 60)}`); return r.json(); };
  const nowMs = Date.now(), io = { fetchJson: (u) => json(u), postJson: (u, b) => json(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }), nowMs };
  const bars = Object.fromEntries(await Promise.all(SEASONAL.assets.map(async (a) => [a, await dailyBars(a, { ...io, sinceDay: a === 'HYPE' ? '2024-11-01' : '2017-01-01' })])));
  const rows = replay(bars);
  writeFileSync(process.argv[3], rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  for (const [name, keep] of [...SEASONAL.weekly.map((H) => [`weekly ${H}d`, (r) => r.lane === 'weekly' && r.H === H]), ...SEASONAL.windows.map((w) => [w.lane, (r) => r.lane === w.lane])]) {
    for (const g of Object.keys(GROUPS)) { const x = record(rows.filter(keep), SEASONAL, g); console.log(`${name} ${g}: right ${x.right}/${x.leaned}, plain ${x.baseRight}, Brier gain ${x.gain.toFixed(4)}, better on ${x.better} of ${x.tests} starts, in range ${x.held}/${x.rows}`); }
  }
}
