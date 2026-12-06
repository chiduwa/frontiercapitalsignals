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

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Dec 5" in the current year, "Oct 6, 2025" otherwise. */
export function plainDate(d, now) {
  const [y, m, day] = d.split('-').map(Number);
  return `${MON[m - 1]} ${day}${y === new Date(now).getUTCFullYear() ? '' : `, ${y}`}`;
}
const whole = (x) => `${Math.round(Math.abs(x) * 100)}%`;

/**
 * The story in plain words (Kwame 12-06: "as concise as possible, also explain what such phrases lke rebounding below broken
 * floor"): no trading terms, each line one short fact. The headline key (closes only) and the states are unchanged.
 * The times of the inputs go to the ledger (`seen`), not the text, except the latest price's hour.
 */
export function composeStory({ daily, snap, swing, hourly, dvol, prevWeek = null, now, P = STORY }) {
  const wk = daily ? weekState(daily, prevWeek, P) : null;
  const D = (d) => plainDate(d, now);
  const lines = [], seen = {};
  // Big picture: distance from the record close, and one third of it
  if (snap && fin(snap.fall)) {
    let y = `${whole(snap.fall)} below its record close (${money(snap.top)}, ${D(snap.topDate)}).`;
    const t = snap.third;
    if (t?.reclaim) y += ` Closed back above a third of it (${money(t.level)}) on ${D(t.reclaim)}.`;
    else if (t?.closeBelow) y += ` Closed below a third of it (${money(t.level)}) on ${D(t.closeBelow)}.`;
    else if (t?.touch) y += ` Dipped to a third of it (${money(t.level)}) on ${D(t.touch)} but closed above.`;
    lines.push(y);
    seen.cycle = snap.date;
  }
  // Months: the 15% swing phase, in words
  const last = daily ? daily.closes.at(-1) : null;
  if (swing && fin(swing.pivot) && fin(last) && (swing.state === 0 || swing.state === 1)) {
    lines.push(swing.state === 0
      ? `Down ${whole(1 - last / swing.pivot)} from its ${D(swing.pivotDate)} peak (${money(swing.pivot)}), with no 15% bounce since.`
      : `Up ${whole(last / swing.pivot - 1)} from its ${D(swing.pivotDate)} low (${money(swing.pivot)}), with no 15% drop since.`);
  }
  // This week, from daily closes. "Floor" = the lowest close of the prior 6 months, set 20+ days before the break.
  if (wk) {
    const sup = wk.brk ? money(wk.brk.support) : '';
    const crash = wk.crash ? `, then fell ${whole(wk.crash.fall)} in 3 days` : '';
    lines.push(
      wk.state === 'falling' ? `Closed below ${sup} (its lowest close of the previous 6 months) on ${D(wk.brk.date)}${crash}. The ${D(wk.date)} close, ${money(wk.close)}, is the lowest since.`
      : wk.state === 'rebounding' ? `Closed below ${sup} (its lowest close of the previous 6 months) on ${D(wk.brk.date)}. Now ${whole(wk.close / wk.low - 1)} above the lowest close since (${money(wk.low)}, ${D(wk.lowDate)}), still under ${sup}.`
      : wk.state === 'reclaimed' ? `Fell below ${sup} (its lowest close of the previous 6 months) on ${D(wk.brk.date)}; closed back above it on ${D(wk.reclaimDate)}.`
      : wk.state === 'newLows' ? `Lowest close in 6 months; ${wk.chg7 >= 0 ? 'up' : 'down'} ${whole(wk.chg7)} in 7 days${crash}.`
      : `${wk.chg7 >= 0 ? 'Up' : 'Down'} ${whole(wk.chg7)} in 7 days${crash}.`);
    seen.close = wk.date;
  }
  // Latest price, with its hour
  const rows = (Array.isArray(hourly) ? hourly : []).filter((r) => Number(r[6]) < now && fin(Number(r[4])));
  if (rows.length) {
    const lr = rows.at(-1), price = Number(lr[4]), at = Number(lr[6]) + 1;
    let lowRow = null;
    for (const r of rows) if (Number(r[0]) >= at - 7 * DAY && (!lowRow || Number(r[3]) < Number(lowRow[3]))) lowRow = r;
    const lowPart = lowRow && price > Number(lowRow[3]) ? `, ${whole(price / Number(lowRow[3]) - 1)} above the ${D(isoDay(Number(lowRow[0])))} low` : '';
    lines.push(`Now ${money(price)} (${hhmm(at)} UTC${isoDay(at) === isoDay(now) ? '' : ` ${D(isoDay(at))}`})${lowPart}.`);
    seen.latest = new Date(at).toISOString();
  }
  // History, one line
  const past = EVIDENCE.assets.BTCUSDT.past;
  if (wk?.crashRecent && snap?.fall >= 0.5) {
    lines.push('After 8 similar crashes in past bear markets: 4 were at or within 1% of the bottom, 4 fell another 14-60%.');
  } else if (snap?.fall >= 0.5) {
    lines.push(`The last 3 bear markets fell ${Math.round(Math.min(...past.map((p) => p.fall)) * 100)}-${Math.round(Math.max(...past.map((p) => p.fall)) * 100)}% from the record and bottomed ${Math.min(...past.map((p) => p.days))}-${Math.max(...past.map((p) => p.days))} days after it.`);
  }
  // Size, one line
  if (dvol) {
    lines.push(`Typical daily move now: about ${(dvol.dvol / Math.sqrt(365)).toFixed(1)}%, up or down.`);
    seen.dvol = new Date(dvol.at).toISOString();
  } else if (daily?.closes?.length > 31) {
    const c = daily.closes.slice(-31), r = c.slice(1).map((x, i) => Math.log(x / c[i])), m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
    lines.push(`Typical daily move lately: about ${(sd * 100).toFixed(1)}%, up or down.`);
  }
  lines.push('History, not a forecast.');
  const key = [arcBand(snap?.fall), swing?.state ?? 'none', wk?.state ?? 'none', wk?.brk?.date ?? '', thirdStage(snap?.third)].join('|');
  const sup = wk?.brk ? money(wk.brk.support) : '';
  const head = !wk ? 'Bitcoin' : wk.state === 'falling' ? `Bitcoin: lowest close since falling below ${sup}`
    : wk.state === 'rebounding' ? `Bitcoin: up from its low, still under ${sup}`
    : wk.state === 'reclaimed' ? `Bitcoin: back above ${sup}`
    : wk.state === 'newLows' ? 'Bitcoin: lowest close in 6 months'
    : swing?.state === 0 ? 'Bitcoin: still falling, no 15% bounce yet' : swing?.state === 1 ? 'Bitcoin: still rising, no 15% drop yet' : 'Bitcoin';
  return { key, week: wk, seen, title: head, message: lines.join('\n') };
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
