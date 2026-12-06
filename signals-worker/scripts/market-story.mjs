// Bitcoin's story in a few short sentences (lab E051, decision L40; Kwame 2026-12-06: "what story are they telling at any
// given moment?" ... "so when i say story i mean short naratives").
//
// One sentence each for years (cycle), months (15% swing phase), this week (floor breaks, crashes, rebounds) and the latest
// price, then one line of history and one of size. Wording and states follow Codex's review
// (lab reviews/2026-12-06-codex-E051-short-narratives.md):
//   - the headline changes only on completed daily closes: an interim price or a rounded percentage never flips it;
//   - an intraday touch, a daily closing break, a rebound that stays below the broken floor, and a daily close back above
//     it are distinct states;
//   - every reading keeps its date or time; a missing or stale input drops out of the story instead of being guessed;
//   - the state is saved before delivery, so a restart cannot spend a second push on the same headline.
// Description and history, never direction: it says what past cases did, not what comes next.
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { EVIDENCE, money } from './cycle-watch.mjs';

export const STORY = Object.freeze({
  id: 'market-story-v1',
  floorLookback: 180,    // a floor is the lowest close of the 180 closes before the break...
  floorHeldDays: 20,     // ...set at least 20 closes before it (otherwise it is just the latest low of a slide)
  recentBreak: 30,       // a break stays the week's story for 30 closes
  crashFall: 0.20,       // E051 crash week: a close 20%+ below the close 3 days earlier
  reboundMin: 0.05,      // a close 5%+ above the lowest close since the break counts as rebounding (hysteresis)
  maxPushesPerDay: 2,
  dvolFreshMs: 3 * 3_600_000
});

const HOUR = 3_600_000, DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
const pc = (x) => `${Math.round(Math.abs(x) * 100)}%`;
const sgn = (x, d = 1) => `${x >= 0 ? '+' : '-'}${Math.abs(x * 100).toFixed(d)}%`;
const fin = (x) => Number.isFinite(x);

/** Floor break, crash and rebound state from completed daily closes only. */
export function weekState(s, prev = null, P = STORY) {
  const { dates, closes } = s, n = closes.length, last = n - 1;
  if (n < P.floorLookback + P.recentBreak + 2) return null;
  // The latest fresh floor break in the last 30 closes: below the lowest close of the prior 180, a floor set 20+ closes earlier.
  let brk = null;
  for (let i = n - P.recentBreak; i < n; i++) {
    let lo = i - P.floorLookback;
    for (let k = lo; k < i; k++) if (closes[k] < closes[lo]) lo = k;
    if (closes[i] < closes[lo] && i - lo >= P.floorHeldDays) brk = { i, date: dates[i], support: closes[lo], supportDate: dates[lo] };
  }
  // The largest 3-day fall in the last 7 closes, if it is a crash.
  let crash = null;
  for (let i = n - 7; i < n; i++) {
    const f = 1 - closes[i] / closes[i - 3];
    if (f >= P.crashFall && (!crash || f > crash.fall)) crash = { date: dates[i], fall: f };
  }
  let crashRecent = false;
  for (let i = n - P.recentBreak; i < n; i++) if (1 - closes[i] / closes[i - 3] >= P.crashFall) crashRecent = true;
  const chg7 = closes[last] / closes[last - 7] - 1;
  const base = { date: dates[last], close: closes[last], crash, crashRecent, chg7 };
  if (brk) {
    let lowIdx = brk.i;
    for (let k = brk.i; k < n; k++) if (closes[k] <= closes[lowIdx]) lowIdx = k;
    const out = { ...base, brk: { date: brk.date, support: brk.support, supportDate: brk.supportDate }, lowDate: dates[lowIdx], low: closes[lowIdx] };
    if (closes[last] > brk.support) {
      let r = brk.i; while (r < n && closes[r] <= brk.support) r++;
      return { ...out, state: 'reclaimed', reclaimDate: dates[r] };
    }
    if (lowIdx === last) return { ...out, state: 'falling' };
    if (closes[last] >= closes[lowIdx] * (1 + P.reboundMin)) return { ...out, state: 'rebounding' };
    const keep = prev?.brk?.date === brk.date && ['falling', 'rebounding'].includes(prev.state) ? prev.state : 'falling';
    return { ...out, state: keep };
  }
  let lo = last - P.floorLookback;
  for (let k = lo; k < last; k++) if (closes[k] < closes[lo]) lo = k;
  return { ...base, state: closes[last] < closes[lo] ? 'newLows' : 'quiet' };
}

/** The last line of the host's market log (Deribit DVOL), only if it is fresh. Reads the file's tail, not the whole month. */
export function latestDvol(dir, now, P = STORY) {
  for (const t of [now, now - 2 * DAY]) {
    const p = join(dir, `summary-${new Date(t).toISOString().slice(0, 7)}.ndjson`);
    if (!existsSync(p)) continue;
    let fd;
    try {
      fd = openSync(p, 'r');
      const size = fstatSync(fd).size, len = Math.min(size, 65536), buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        let row; try { row = JSON.parse(lines[i]); } catch { continue; }   // the first line of the tail can be cut
        const at = Date.parse(row.run_at), b = row?.deribit?.BTC;
        if (!fin(at) || !fin(b?.dvol)) continue;
        return now - at <= P.dvolFreshMs ? { dvol: b.dvol, at } : null;
      }
    } catch { /* unreadable: no size line from options */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return null;
}

const thirdStage = (t) => (!t ? 'none' : t.reclaim ? 'reclaimed' : t.closeBelow ? 'closedBelow' : t.touch ? 'touched' : 'none');
const arcBand = (fall) => (!fin(fall) ? 'none' : fall >= 0.5 ? 'bear' : fall >= 0.2 ? 'correction' : 'nearHigh');

/** The story: headline key (closes only), title and the short narrative. */
export function composeStory({ daily, snap, swing, hourly, dvol, prevWeek = null, now, P = STORY }) {
  const wk = daily ? weekState(daily, prevWeek, P) : null;
  const lines = [];
  // Years
  if (snap && fin(snap.fall)) {
    let y = `Years: ${pc(snap.fall)} below its record close of ${money(snap.top)} (${snap.topDate}), day ${snap.days} since.`;
    const t = snap.third;
    if (t?.reclaim) y += ` It closed back above one third of that high (${money(t.level)}) on ${t.reclaim}.`;
    else if (t?.closeBelow) y += ` It closed below one third of that high (${money(t.level)}) on ${t.closeBelow}.`;
    else if (t?.touch) y += ` It touched one third of that high (${money(t.level)}) on ${t.touch}, with no daily close below it.`;
    lines.push(y);
  }
  // Months
  const last = daily ? daily.closes.at(-1) : null;
  if (swing && fin(swing.pivot) && fin(last) && (swing.state === 0 || swing.state === 1)) {
    lines.push(swing.state === 0
      ? `Months: falling phase since ${swing.since}, ${pc(1 - last / swing.pivot)} below the ${swing.pivotDate} swing high of ${money(swing.pivot)}.`
      : `Months: rising phase since ${swing.since}, ${pc(last / swing.pivot - 1)} above the ${swing.pivotDate} swing low of ${money(swing.pivot)}.`);
  }
  // This week (closes)
  if (wk) {
    const crash = wk.crash ? `, down ${pc(wk.crash.fall)} in three days to ${wk.crash.date}` : '';
    const floor = wk.brk ? `its lowest close of the prior 180 days (${money(wk.brk.support)}, ${wk.brk.supportDate})` : '';
    lines.push(
      wk.state === 'falling' ? `This week: broke below ${floor} on ${wk.brk.date}${crash}; the ${wk.date} close of ${money(wk.close)} is the lowest since.`
      : wk.state === 'rebounding' ? `This week: broke below ${floor} on ${wk.brk.date}${crash}; the ${wk.date} close of ${money(wk.close)} is ${sgn(wk.close / wk.low - 1)} above the ${wk.lowDate} low close, still below that floor.`
      : wk.state === 'reclaimed' ? `This week: broke below ${floor} on ${wk.brk.date} and closed back above it on ${wk.reclaimDate}.`
      : wk.state === 'newLows' ? `This week: closing at new 180-day lows, ${sgn(wk.chg7)} over 7 daily closes${crash}.`
      : `This week: ${sgn(wk.chg7)} over 7 daily closes to ${wk.date}${crash}.`);
  }
  // Latest price (intraday, dated): the last closed hour against the lowest hourly low of the past 7 days
  const rows = (Array.isArray(hourly) ? hourly : []).filter((r) => Number(r[6]) < now && fin(Number(r[4])));
  if (rows.length) {
    const lr = rows.at(-1), price = Number(lr[4]), at = Number(lr[6]) + 1;
    let lowRow = null;
    for (const r of rows) if (Number(r[0]) >= at - 7 * DAY && (!lowRow || Number(r[3]) < Number(lowRow[3]))) lowRow = r;
    let latest = `Latest: ${money(price)} at ${hhmm(at)} UTC ${isoDay(at)}`;
    if (lowRow) latest += `, ${sgn(price / Number(lowRow[3]) - 1)} from the ${isoDay(Number(lowRow[0]))} intraday low of ${money(Number(lowRow[3]))}`;
    if (wk?.brk && wk.state !== 'reclaimed') latest += price > wk.brk.support ? ', back above the broken floor (not yet on a daily close)' : ', below the broken floor';
    lines.push(`${latest}.`);
  }
  // History, one line
  const past = EVIDENCE.assets.BTCUSDT.past;
  if (wk?.crashRecent && snap?.fall >= 0.5) {
    lines.push('History: of 8 earlier crash weeks in Bitcoin bears (2011-2022), 2 were the next year\'s lowest close, 2 came within 1% of it, and 4 were followed by a further 14-60% fall.');
  } else if (snap?.fall >= 0.5) {
    lines.push(`History: the three completed halving-cycle bears fell ${past.map((p) => pc(p.fall)).sort().join(', ')} from their highs, with lows ${Math.min(...past.map((p) => p.days))}-${Math.max(...past.map((p) => p.days))} days after them.`);
  }
  // Size, one line
  if (dvol) lines.push(`Size: options price a one-day scale of about ${(dvol.dvol / Math.sqrt(365)).toFixed(1)}% (DVOL ${dvol.dvol.toFixed(0)}, ${hhmm(dvol.at)} UTC). Size, not direction.`);
  else if (daily?.closes?.length > 31) {
    const c = daily.closes.slice(-31), r = c.slice(1).map((x, i) => Math.log(x / c[i])), m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
    lines.push(`Size: daily moves over the last 30 closes had a standard deviation of ${(sd * 100).toFixed(1)}%. Size, not direction.`);
  }
  lines.push('Description and history, not a forecast (lab E051).');
  const key = [arcBand(snap?.fall), swing?.state ?? 'none', wk?.state ?? 'none', wk?.brk?.date ?? '', thirdStage(snap?.third)].join('|');
  const sup = wk?.brk ? money(wk.brk.support) : '';
  const head = !wk ? 'Bitcoin' : wk.state === 'falling' ? `Bitcoin at new closing lows after breaking ${sup}`
    : wk.state === 'rebounding' ? `Bitcoin rebounding below the broken ${sup} floor`
    : wk.state === 'reclaimed' ? `Bitcoin closed back above the broken ${sup} floor`
    : wk.state === 'newLows' ? 'Bitcoin at new 180-day closing lows'
    : swing?.state === 0 ? 'Bitcoin in a falling phase' : swing?.state === 1 ? 'Bitcoin in a rising phase' : 'Bitcoin';
  return { key, week: wk, title: `Story: ${head}`, message: lines.join('\n') };
}

/**
 * Once per new daily close (and on the first run): compose the story, decide whether it is pushed.
 * Push when the headline key changes, on the first run, and once on Monday (UTC); at most 2 a day.
 * prev: { date, key, week, pushDay, pushes, weekly }.
 */
export function storyStep({ prev = null, daily, snap, swing, hourly, dvol, now, P = STORY }) {
  const lastDate = daily?.dates?.at(-1);
  if (!lastDate || (prev?.date && prev.date >= lastDate)) return { story: prev, push: null, card: null };
  const card = composeStory({ daily, snap, swing, hourly, dvol, prevWeek: prev?.week, now, P });
  const today = isoDay(now), monday = new Date(now).getUTCDay() === 1;
  const pushes = prev?.pushDay === today ? prev.pushes || 0 : 0;
  const why = !prev?.key ? 'first' : prev.key !== card.key ? 'changed' : monday && (prev.weekly || '') < today ? 'weekly' : null;
  const push = why && pushes < P.maxPushesPerDay ? why : null;
  const story = { date: lastDate, key: card.key, week: card.week, title: card.title,
    pushDay: today, pushes: pushes + (push ? 1 : 0), weekly: push && monday ? today : prev?.weekly || null, lastPush: push ? now : prev?.lastPush || null };
  return { story, push, card };
}
