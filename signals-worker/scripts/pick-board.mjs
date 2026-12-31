// Pick board: the coins Codex names, against the coins Claude's frozen season forecasts favour, plain history, the average coin and Bitcoin.
// RESEARCH ONLY. It feeds no bot, no weight and no published signal. Doc: docs/PICK_BOARD.md. No network, no D1 writes, no orders.
//
// Kwame, 2026-12-31: who was right, Codex or Claude, and "which processes/models will be more accurate for forecasting the next couple
// of days/weeks automatically". Both have to be written down before the days they are about, on the same days and the same coins.
//
//  1. CLAUDE'S SIDE fills itself. seasonal-watch.mjs already freezes a chance of a rise for 14 coins every Monday and at year end. The
//     picks are the 3 highest above 50%. Plain history gets the same rule. Both rules were fixed before the first window that counts.
//  2. CODEX'S SIDE is one line per coin in picks/calls.ndjson, written by `add`, which stamps the time and a sha256. A call counts only
//     if it was logged before its first day began (00:00 UTC). A later one is shown and never counted.
//  3. SCORE. The picks' mean return less the mean of every coin frozen for that window. Up or down is scored on Codex's coins only, with
//     Claude's and plain history's lean on the same coins beside it. Coins move together, so the record counts start dates.
//  4. PRICE ZONES. Codex's late-December zones opened days after the call: NEAR traded through its zone on Dec 28, a day before it opened,
//     and then rose without it. A zone now has to open by the day after the call is logged, and an up call is also scored three ways
//     in: at the first close, only in the zone, and half and half with a deadline.
//  5. HONEST GAPS. The first time a call is seen it is copied here. If the file later changes or loses it, the copy stands and the run says so.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { splitMessage } from './levels-watch.mjs';
import { SEASONAL, append, dayNum, forecast, isoDay, outcome, readRows, schedule, series, short, stamp, writeJson } from './seasonal-watch.mjs';
import { dailyBars, fmtPrice } from './sim-watch.mjs';

export const PICKS = Object.freeze({
  id: 'pick-board-v1',
  since: '2027-01-01',      // windows starting earlier are shown and never counted: the rules below did not exist yet
  callers: ['codex'],
  top: 3,                   // as many coins as Codex named for January 2027
  lanes: [['P-55', 5], ['P-56', 14], ['weekly', 7], ['weekly', 14]],
  minStarts: SEASONAL.minDates
});
export const CALLS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'picks', 'calls.ndjson');
const DAY = 86_400_000;
const NAMES = { codex: 'Codex', claude: 'Claude', plain: 'Plain history' };
const finite = Number.isFinite, mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const key = (x) => `${x.lane}|${x.cond}|${x.H}`;

// ---- calls ------------------------------------------------------------------------------------------

// One coin, one direction, one window the season check also covers. made: when it was first said, if that was earlier than now.
export function callRow({ caller, coin, side, start, H, made = null, source = null, zone = null, now = Date.now() }, P = PICKS) {
  if (!P.callers.includes(caller)) throw new Error(`unknown caller ${caller}`);
  if (!SEASONAL.assets.includes(coin)) throw new Error(`${coin} is not one of ${SEASONAL.assets.join(', ')}`);
  if (side !== 'up' && side !== 'down') throw new Error('side is up or down');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(start) && finite(dayNum(start)) ? dayNum(start) : null;
  const jobs = day == null ? [] : schedule(isoDay(day - 10), isoDay(day)).filter((j) => j.start === start && j.H === H);
  const job = P.lanes.map(([lane]) => jobs.find((j) => j.lane === lane)).find(Boolean);
  if (!job || !P.lanes.some(([l, h]) => l === job.lane && h === H)) throw new Error(`no window starts ${start} for ${H} days. Mondays for 7 or 14, Dec 27 for 5, Jan 1 for 14`);
  if (made && !(Date.parse(made) <= now)) throw new Error('made is a time in the past');
  if (zone && !(zone.lo > 0 && zone.lo <= zone.hi && dayNum(zone.from) <= dayNum(zone.to))) throw new Error('zone is low, high, first day, last day');
  if (zone && dayNum(zone.from) > Math.floor(now / DAY) + 1) throw new Error('a zone opens no later than the day after the call. A later one misses a dip that comes early');
  const row = { id: `C|${caller}|${job.lane}|${job.cond}|${coin}|${H}`, protocol: P.id, caller, asset: coin, side, lane: job.lane, name: job.name, cond: job.cond, H, start: job.start, end: job.end,
    logged_at: new Date(now).toISOString(), ...(made ? { made_at: new Date(made).toISOString() } : {}), ...(source ? { source } : {}), ...(zone ? { zone } : {}) };
  return { ...row, sha256: stamp(row) };
}
export const inTime = (call) => Date.parse(call.logged_at) < dayNum(call.start) * DAY;
// First line per coin and window stands. A line that no longer matches its stamp is left out and counted.
export function readCalls(file) {
  const rows = [], seen = new Set(); let bad = 0;
  for (const l of existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []) {
    let r; try { r = JSON.parse(l); } catch { bad++; continue; }
    if (r.sha256 !== stamp(r) || seen.has(r.id)) { bad++; continue; }
    seen.add(r.id); rows.push(r);
  }
  return { rows, bad };
}

// ---- the board (pure) -------------------------------------------------------------------------------

const chance = { claude: (r) => (r.groups[SEASONAL.main].q ? r.groups[SEASONAL.main].pUp : NaN), plain: (r) => r.base.pUp };
export const topPicks = (rows, who, P = PICKS) => rows.map((r) => [r.asset, chance[who](r)]).filter(([, p]) => p > 0.5)
  .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, P.top).map(([a]) => a);
const right = (lean, ret) => (finite(ret) && lean ? lean > 0 === ret > 0 : null);

// An up call with a zone, all three sold at the window's last close. A buy waiting in the zone fills at its top, or at the first close if
// price is already lower. Only days after the call was logged count. split: half at the first close, half in the zone or, failing that,
// at the close of the zone's last day.
export function waysIn(call, bars) {
  if (call.side !== 'up' || !call.zone || !bars?.length) return null;
  const by = new Map(bars.map((b) => [b.day, b])), first = by.get(isoDay(dayNum(call.start) - 1))?.c, last = by.get(call.end)?.c, days = [];
  const from = Math.max(dayNum(call.zone.from), dayNum(call.logged_at.slice(0, 10)) + 1, dayNum(call.start)), to = Math.min(dayNum(call.zone.to), dayNum(call.end));
  for (let n = from; n <= to; n++) days.push(by.get(isoDay(n)));
  if (!(first > 0) || !(last > 0) || !days.length || days.some((b) => !b)) return null;
  const hit = days.some((b) => b.l <= call.zone.hi), fill = Math.min(call.zone.hi, first), at = last / first - 1;
  return { hit, atStart: at, zone: hit ? last / fill - 1 : 0, split: (at + last / (hit ? fill : days.at(-1).c) - 1) / 2 };
}

// issues, settled: the season check's own rows. running: its latest reading of the open ones ({ id, ret }).
export function windows({ calls = [], issues, settled, running = [], bars = {}, P = PICKS }) {
  const done = new Map(settled.map((s) => [s.id, s])), live = new Map(running.map((r) => [r.id, r.ret])), by = new Map();
  const slot = (x) => { if (!by.has(key(x))) by.set(key(x), { head: x, rows: [], calls: [] }); return by.get(key(x)); };
  for (const r of issues) if (r.status === 'issued' && r.timing === 'on time' && P.lanes.some(([l, H]) => l === r.lane && H === r.H)) slot(r).rows.push(r);
  for (const c of calls) slot(c).calls.push(c);
  return [...by.values()].map(({ head, rows, calls: mine }) => {
    const ended = rows.length > 0 && rows.every((r) => done.has(r.id)), ret = {};
    for (const r of rows) { const log = ended ? done.get(r.id).ret : live.get(r.id); if (finite(log)) ret[r.asset] = Math.expm1(log); }
    const average = mean(Object.values(ret));
    const side = (coins, more = {}) => { const got = coins.filter((c) => finite(ret[c])), m = mean(got.map((c) => ret[c])); return { coins, ret: m, edge: m - average, noPrice: coins.filter((c) => !got.includes(c)), ...more }; };
    const sides = { claude: side(topPicks(rows, 'claude', P)), plain: side(topPicks(rows, 'plain', P)) }, leans = [];
    let leftOut = 0;
    for (const caller of P.callers) {
      const all = mine.filter((c) => c.caller === caller), good = all.filter(inTime), use = good.length ? good : all;
      leftOut += all.length - use.length;
      if (!use.length) continue;
      sides[caller] = side(use.filter((c) => c.side === 'up').map((c) => c.asset), { late: !good.length, seenLate: use.some((c) => c.seen_at && Date.parse(c.seen_at) >= dayNum(c.start) * DAY) });
      for (const c of use) {
        const r = rows.find((x) => x.asset === c.asset), lean = (who) => (r ? Math.sign(chance[who](r) - 0.5) || 0 : 0), y = ret[c.asset];
        leans.push({ caller, asset: c.asset, side: c.side, zone: c.zone || null, late: !good.length, ways: ended ? waysIn(c, bars[c.asset]) : null, ret: y, right: right(c.side === 'up' ? 1 : -1, y), claude: right(lean('claude'), y), plain: right(lean('plain'), y), claudeLean: lean('claude') });
      }
    }
    const { lane, name, H, cond, start, end } = head;
    return { lane, name, H, cond, start, end, ended, ended_at: ended ? rows.map((r) => done.get(r.id).settled_at).sort().at(-1) : null, counts: start >= P.since, coins: rows.length, average, btc: ret.BTC, sides, leans, leftOut };
  }).sort((a, b) => (a.start + a.lane < b.start + b.lane ? -1 : 1));
}

// Only finished windows that started on or after `since`, and only calls logged in time.
export function record(ws, P = PICKS) {
  const all = ws.filter((w) => w.ended && w.counts), out = { sides: {} };
  const usable = (w, who) => w.sides[who] && !w.sides[who].late && finite(w.sides[who].edge);
  for (const who of [...P.callers, 'claude', 'plain']) {
    const xs = all.filter((w) => usable(w, who)), e = xs.map((w) => w.sides[who].edge);
    out.sides[who] = { windows: xs.length, starts: new Set(xs.map((w) => w.cond)).size, ahead: e.filter((v) => v > 0).length, edge: mean(e), beatBtc: xs.filter((w) => w.sides[who].ret > w.btc).length };
  }
  for (const c of P.callers) {
    const both = all.filter((w) => usable(w, c) && usable(w, 'claude')), calls = all.flatMap((w) => w.leans).filter((l) => l.caller === c && !l.late && l.right != null);
    const zoned = all.flatMap((w) => w.leans).filter((l) => l.caller === c && !l.late && l.ways).map((l) => l.ways);
    const paired = calls.filter((l) => l.claude != null && l.plain != null);
    out[c] = { both: both.length, starts: new Set(both.map((w) => w.cond)).size, ahead: both.filter((w) => w.sides[c].ret > w.sides.claude.ret).length, behind: both.filter((w) => w.sides[c].ret < w.sides.claude.ret).length,
      calls: calls.length, right: calls.filter((l) => l.right).length,
      paired: paired.length, pairedRight: paired.filter((l) => l.right).length, claudeRight: paired.filter((l) => l.claude).length, plainRight: paired.filter((l) => l.plain).length,
      zones: { calls: zoned.length, hit: zoned.filter((z) => z.hit).length, atStart: mean(zoned.map((z) => z.atStart)), zone: mean(zoned.map((z) => z.zone)), split: mean(zoned.map((z) => z.split)) } };
  }
  return out;
}

// First day the coin traded inside the zone. A touch is not a fill, and nothing is scored from it.
export function zoneRead(zone, bars, yesterday) {
  const seen = (bars || []).filter((b) => b.day >= zone.from && b.day <= zone.to && b.day <= yesterday), hit = seen.find((b) => b.l <= zone.hi && b.h >= zone.lo);
  return hit ? `touched ${short(hit.day)}` : zone.to <= yesterday ? (seen.length ? 'not reached' : 'no prices') : zone.from > yesterday ? 'not open yet' : 'not reached so far';
}

// ---- the message ------------------------------------------------------------------------------------

const pct = (x) => (!finite(x) ? 'no price' : Math.abs(x) < 0.0005 ? '0.0%' : `${x > 0 ? '+' : ''}${(100 * x).toFixed(1)}%`);
const gap = (x) => (Math.abs(x) < 0.0005 ? 'level with the average' : `${(100 * Math.abs(x)).toFixed(1)} points ${x > 0 ? 'ahead' : 'behind'}`);
const label = (w) => (w.lane === 'weekly' ? `${short(w.start)} to ${short(w.end)}` : w.name);
const order = (P) => [...P.callers, 'claude', 'plain'];

function describe(w, { today, bars, P }) {
  const started = w.start < today, L = [`${label(w)}${w.ended ? '' : !started ? `, starts ${short(w.start)}` : ', so far'}${finite(w.average) ? `: average of ${w.coins} coins ${pct(w.average)}, Bitcoin ${pct(w.btc)}` : ''}${w.counts ? '' : ' (before the board began, not counted)'}`];
  for (const who of order(P)) {
    const s = w.sides[who], downs = w.leans.filter((l) => l.caller === who && l.side === 'down').map((l) => l.asset);
    if (!s) { L.push(`${NAMES[who]}: no call`); continue; }
    const notes = [s.late && 'logged after the start, not counted', !s.late && s.seenLate && 'reached this log after the start, dated by its commit', s.noPrice.length && finite(w.average) && `no price for ${s.noPrice.join(', ')}`].filter(Boolean).map((x) => ` (${x})`).join('');
    const buys = s.coins.length ? `${s.coins.join(', ')}${finite(s.ret) ? ` ${pct(s.ret)}, ${gap(s.edge)}` : ''}` : downs.length ? '' : 'no coin above 50%';
    L.push(`${NAMES[who]}: ${[buys, downs.length && `down on ${downs.map((c) => `${c}${finite(w.leans.find((l) => l.asset === c && l.caller === who).ret) ? ` ${pct(w.leans.find((l) => l.asset === c && l.caller === who).ret)}` : ''}`).join(', ')}`].filter(Boolean).join('. ')}${notes}`);
  }
  const zones = w.leans.filter((l) => l.zone).map((l) => `${l.asset} ${fmtPrice(l.zone.lo)} to ${fmtPrice(l.zone.hi)} ${zoneRead(l.zone, bars[l.asset], isoDay(dayNum(today) - 1))}`);
  if (zones.length) L.push(`Price zones: ${zones.join(', ')}`);
  return L;
}
export function formatBoard({ today, fresh, open, rec, bars = {}, P = PICKS }) {
  const L = ['Coins picked in advance, against the average coin. Research, not a buy or sell call.'], add = (title, ws) => { if (ws.length) L.push('', title, ...ws.flatMap((w, i) => [...(i ? [''] : []), ...describe(w, { today, bars, P })])); };
  add('ENDED', fresh); add('OPEN', open);
  L.push('', `RECORD, windows from ${short(P.since)} ${P.since.slice(0, 4)}`);
  for (const who of order(P)) { const r = rec.sides[who]; L.push(`${NAMES[who]}: ${r.windows ? `ahead of the average in ${r.ahead} of ${r.windows}, by ${(100 * r.edge).toFixed(1)} points on average` : 'nothing scored yet'}`); }
  for (const c of P.callers) {
    const r = rec[c]; if (!r.calls) continue;
    if (r.both) L.push(`Same windows: ${NAMES[c]} ahead of Claude in ${r.ahead} of ${r.both}.`);
    L.push(`${NAMES[c]}'s up or down calls: ${r.right} of ${r.calls} right.${r.paired ? ` On the ${r.paired} where all three leaned: ${NAMES[c]} ${r.pairedRight}, Claude ${r.claudeRight}, plain history ${r.plainRight}.` : ''}`);
  }
  for (const c of P.callers) { const z = rec[c].zones; if (z.calls) L.push(`${NAMES[c]}'s price zones: reached in ${z.hit} of ${z.calls}. Mean return buying at the first close ${pct(z.atStart)}, only in the zone ${pct(z.zone)}, half and half ${pct(z.split)}.`); }
  const starts = Math.max(...P.callers.map((c) => rec[c].starts));
  if (starts < P.minStarts) L.push(`Too few to judge: ${starts} shared start date${starts === 1 ? '' : 's'}, ${P.minStarts} needed.`);
  return { title: `Pick board ${short(today)}`, message: L.join('\n') };
}

// ---- I/O --------------------------------------------------------------------------------------------

const readJson = (f, other) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return other; } };
function load(seasonalDir, calls, P) {
  const raw = existsSync(seasonalDir) ? [readRows(seasonalDir, 'issues-').rows, readRows(seasonalDir, 'settled-').rows] : [[], []], ids = new Set();
  const issues = raw[0].filter((r) => r.sha256 === stamp(r) && !ids.has(r.id) && ids.add(r.id));
  const bars = Object.fromEntries([...new Set(calls.filter((c) => c.zone).map((c) => c.asset))].map((a) => [a, readJson(join(seasonalDir, 'bars', `${a}.json`), [])]));
  return { ws: windows({ calls, issues, settled: raw[1], running: readJson(join(seasonalDir, 'snapshot.json'), {}).running || [], bars, P }), bars };
}
const reading = ({ ws, bars }, { today, fresh, P }) => formatBoard({ today, fresh, open: ws.filter((w) => !w.ended && w.end >= isoDay(dayNum(today) - 1)), rec: record(ws, P), bars, P });

// A message goes out only when a window has ended since the last one. post null: the reading is kept and nothing is sent.
export async function runBoard({ seasonalDir, dataDir, callsFile = CALLS_FILE, post = null, now = Date.now(), P = PICKS }) {
  mkdirSync(dataDir, { recursive: true });
  const at = new Date(now).toISOString(), today = at.slice(0, 10), errors = [], statePath = join(dataDir, 'state.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { firstRun: at, shown: '' }, save = () => writeJson(statePath, state);
  // 1. calls: copied the first time they are seen, and the copy is what is scored
  const file = readCalls(callsFile), kept = readRows(dataDir, 'calls-').rows, have = new Map(kept.map((r) => [r.id, r])), now_ = new Map(file.rows.map((r) => [r.id, r]));
  if (file.bad) errors.push(`${file.bad} damaged or repeated call(s) left out`);
  for (const k of kept) if (now_.get(k.id)?.sha256 !== k.sha256) errors.push(`${k.id}: changed or removed after it was recorded, the first version stands`);
  const added = file.rows.filter((r) => !have.has(r.id)).map((r) => ({ ...r, seen_at: at }));
  for (const r of added) append(join(dataDir, `calls-${r.start.slice(0, 4)}.ndjson`), r);
  const calls = [...kept, ...added], got = load(seasonalDir, calls, P);
  const leftOut = got.ws.reduce((n, w) => n + w.leftOut, 0);
  if (leftOut) errors.push(`${leftOut} call(s) logged after the start of a window that already had one, left out`);
  // 2. the board, rebuilt from frozen rows every run
  writeJson(join(dataDir, 'board.json'), { at, protocol: P.id, errors, record: record(got.ws, P), windows: got.ws });
  // 3. the message
  const fresh = got.ws.filter((w) => w.ended && w.ended_at > state.shown);
  let digest = null, sent = false;
  if (fresh.length || state.pending) {
    // An unsent message is rebuilt, so later results join it, unless part of it is already out.
    if (!state.pending?.sent) { digest = reading(got, { today, fresh, P }); state.pending = { upTo: at, digest, parts: splitMessage(digest), sent: 0 }; append(join(dataDir, `readings-${today.slice(0, 4)}.ndjson`), { at, digest }); }
    const batch = state.pending; digest = batch.digest; save();
    try {
      if (post) { while (batch.sent < batch.parts.length) { await post(batch.parts[batch.sent]); batch.sent++; save(); } sent = true; }
      state.shown = batch.upTo; delete state.pending;
    } catch (e) { errors.push(`ntfy: ${e.message || e}`); }
  }
  save();
  return { added, windows: got.ws, digest, sent, errors };
}

// ---- replay: the pick rules on past Mondays, each cut at its own close --------------------------------
export function replay(barsBy, { from = '2021-01-01', to, P = PICKS } = {}) {
  const issues = [], settled = [];
  for (const [asset, bars] of Object.entries(barsBy)) {
    const S = series(bars); if (!S) continue;
    for (const job of schedule(from, to || isoDay(S.first + S.n))) {
      const t = dayNum(job.cond) - S.first; if (t < SEASONAL.minHistory || t >= S.n || !P.lanes.some(([l, H]) => l === job.lane && H === job.H)) continue;
      const o = outcome(S, t, job.gap, job.H), f = o && forecast(S, t, job.gap, job.H); if (!f) continue;
      const id = `${key(job)}|${asset}`; issues.push({ ...job, id, asset, status: 'issued', timing: 'on time', ...f }); settled.push({ id, ret: o.r, settled_at: job.end });
    }
  }
  return windows({ issues, settled, P }).filter((w) => w.coins >= 8);
}

// The three ways into an up call, on every coin and every past Monday: a zone 5% under the last close, 14 days held. openAfter 0 opens it
// at once for 6 days. 2 opens it on day 3, as Codex's NEAR zone did.
export function replayZones(barsBy, { from = '2021-01-01', openAfter = 0, depth = 0.05, H = 14 } = {}) {
  const rows = [];
  for (const [asset, bars] of Object.entries(barsBy)) {
    const by = new Map(bars.map((b) => [b.day, b]));
    for (const job of schedule(from, isoDay(dayNum(bars.at(-1).day) - H)).filter((j) => j.lane === 'weekly' && j.H === H)) {
      const c = by.get(job.cond)?.c, n = dayNum(job.start); if (!c) continue;
      const w = waysIn({ side: 'up', start: job.start, end: job.end, logged_at: `${job.cond}T23:00:00Z`, zone: { hi: c * (1 - depth), lo: 0, from: isoDay(n + openAfter), to: isoDay(n + 5) } }, Array.from({ length: H + 1 }, (_, i) => by.get(isoDay(dayNum(job.cond) + i))).filter(Boolean));
      if (w) rows.push({ asset, start: job.start, ...w });
    }
  }
  return rows;
}

// node scripts/pick-board.mjs add codex XLM up 2027-01-04 7 [--made <time>] [--source <text>] [--zone <low> <high> <first day> <last day>]
// node scripts/pick-board.mjs show <seasonal folder> [calls file]     prints today's reading, writes nothing
// node scripts/pick-board.mjs replay                                  public candles in, table out, writes nothing
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [cmd, ...a] = process.argv.slice(2), opt = (name, n = 1) => { const i = a.indexOf(name); return i < 0 ? null : n === 1 ? a[i + 1] : a.slice(i + 1, i + 1 + n); };
  if (cmd === 'add') {
    const z = opt('--zone', 4), row = callRow({ caller: a[0], coin: a[1], side: a[2], start: a[3], H: Number(a[4]), made: opt('--made'), source: opt('--source'), zone: z && { lo: Number(z[0]), hi: Number(z[1]), from: z[2], to: z[3] } });
    if (readCalls(CALLS_FILE).rows.some((r) => r.id === row.id)) throw new Error(`${row.id} is already logged. The first call stands`);
    mkdirSync(dirname(CALLS_FILE), { recursive: true }); append(CALLS_FILE, row);
    console.log(`${row.id} logged ${row.logged_at}${inTime(row) ? '' : '. Its first day had begun, so it will be shown and not counted'}`);
  } else if (cmd === 'show') {
    const calls = readCalls(a[1] || CALLS_FILE).rows, got = load(a[0], calls, PICKS), d = reading(got, { today: isoDay(Math.floor(Date.now() / DAY)), fresh: got.ws.filter((w) => w.ended), P: PICKS });
    console.log(`${d.title}\n${d.message}`);
  } else if (cmd === 'replay') {
    const json = async (url, init) => { const r = await fetch(url, init); if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 60)}`); return r.json(); };
    const io = { fetchJson: (u) => json(u), postJson: (u, b) => json(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }), nowMs: Date.now() };
    const bars = Object.fromEntries(await Promise.all(SEASONAL.assets.map(async (x) => [x, await dailyBars(x, { ...io, sinceDay: x === 'HYPE' ? '2024-11-01' : '2017-01-01' })])));
    const ws = replay(bars), P = { ...PICKS, since: '2021-01-01' };
    for (const [lane, H] of PICKS.lanes) for (const [name, lo, hi] of [['2021-24', '2021', '2025'], ['2025-26', '2025', '2028']]) {
      const x = ws.filter((w) => w.lane === lane && w.H === H && w.start >= lo && w.start < hi).map((w) => ({ ...w, counts: true })), r = record(x, P).sides;
      const t = (who) => { const e = x.map((w) => w.sides[who].edge).filter(finite), m = mean(e); return m / Math.sqrt(mean(e.map((v) => (v - m) ** 2)) / (e.length - 1)); };
      for (const who of ['claude', 'plain']) if (r[who].windows > 1) console.log(`${lane} ${H}d ${name} ${who}: ahead ${r[who].ahead} of ${r[who].windows}, mean ${(100 * r[who].edge).toFixed(2)} points, t ${t(who).toFixed(2)}, beat BTC ${r[who].beatBtc}`);
    }
    for (const [name, lo, hi] of [['2021-24', '2021', '2025'], ['2025-26', '2025', '2028']]) for (const openAfter of [0, 2]) {
      const z = replayZones(bars, { openAfter }).filter((x) => x.start >= lo && x.start < hi), won = z.filter((x) => x.atStart >= 0.1), m = (xs, k) => mean(xs.map((x) => x[k]));
      console.log(`zone 5% below, opens day ${openAfter + 1}, ${name}: ${z.length} calls, reached ${(100 * m(z, 'hit')).toFixed(0)}%. Mean at once ${pct(m(z, 'atStart'))}, zone only ${pct(m(z, 'zone'))}, half and half ${pct(m(z, 'split'))}. Coins that rose 10%+: zone only held ${(100 * m(won, 'hit')).toFixed(0)}% and kept ${(100 * m(won, 'zone') / m(won, 'atStart')).toFixed(0)}% of the rise, half and half ${(100 * m(won, 'split') / m(won, 'atStart')).toFixed(0)}%`);
    }
  } else throw new Error('add, show or replay');
}
