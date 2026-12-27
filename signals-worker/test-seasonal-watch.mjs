// Seasonal watch: past-year matching, no look-ahead, lateness, scoring with adverse moves, and the issue/settle/message cycle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SEASONAL, forecast, formatSeason, outcome, pastYears, record, replay, runSeasonal, schedule, score, series, stamp, timing } from './scripts/seasonal-watch.mjs';
import { engineVH, runSimWatch, SIM } from './scripts/sim-watch.mjs';
import { ON, phoneOn } from './push-policy.js';

const DAY = 86_400_000, H = 3_600_000, num = (d) => Math.round(Date.parse(d + 'T00:00:00Z') / DAY), iso = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function walk(from, to, seed, sd = 0.03, bump = () => 0) {
  const r = rng(seed), out = []; let c = 100;
  for (let n = num(from); n <= num(to); n++) { const day = iso(n), o = c; c *= Math.exp(sd * Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r()) + bump(day)); out.push({ day, c, h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99 }); }
  return out;
}
const at = (S, day) => num(day) - S.first;
const tmp = () => mkdtempSync(join(tmpdir(), 'seasonal-'));
const rows = (dir, prefix) => readdirSync(dir).filter((f) => f.startsWith(prefix)).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('past years: same calendar date, only years already over, signs of the 14 and 30 days before, Feb 29 falls back', () => {
  const S = series(walk('2018-01-01', '2026-12-26', 1)), t = at(S, '2026-12-26'), past = pastYears(S, t, 5, 14);
  assert.deepEqual(past.map((p) => p.year), [2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025]);
  for (const p of past) {
    assert.equal(S.days[p.s], `${p.year}-12-26`);
    assert.equal(p.d30, S.lp[p.s] >= S.lp[p.s - 30]); assert.equal(p.d14, S.lp[p.s] >= S.lp[p.s - 14]);
    assert.ok(Math.abs(p.r - (S.lp[p.s + 19] - S.lp[p.s + 5])) < 1e-12, 'P-56 runs from the Dec 31 close to the Jan 14 close');
    assert.equal(S.days[p.s + 5], `${p.year}-12-31`); assert.equal(S.days[p.s + 19], `${p.year + 1}-01-14`);
  }
  const L = series(walk('2020-01-01', '2024-03-30', 2)), leap = pastYears(L, at(L, '2024-02-29'), 0, 7);
  assert.deepEqual(leap.map((p) => L.days[p.s]), ['2021-02-28', '2022-02-28', '2023-02-28']);
});

test('no look-ahead: a forecast is the same whatever happens after its close', () => {
  const full = walk('2018-01-01', '2026-12-26', 3), cut = '2025-06-01';
  const wild = full.map((b) => (b.day > cut ? { day: b.day, c: b.c * 9, h: b.h * 20, l: b.l * 0.1 } : b));
  for (const [gap, h] of [[0, 7], [0, 30], [5, 14]]) {
    const [a, b, c] = [series(full), series(wild), series(full, cut)].map((S) => forecast(S, at(S, cut), gap, h));
    assert.ok(a.base.q.length === 19 && a.groups.all.n >= 6); assert.deepEqual(a, b); assert.deepEqual(a, c);
  }
});

test('the baseline is the weekly simulation\'s own plain history, from the same close', () => {
  const S = series(walk('2019-01-01', '2026-12-20', 4)), t = S.n - 1;
  for (const h of SEASONAL.weekly) engineVH(S, t, h).q[h - 1].forEach((v, i) => assert.ok(Math.abs(v - forecast(S, t, 0, h).base.q[i]) < 1e-6));
  assert.deepEqual([...SEASONAL.weekly], [...SIM.horizons]);
});

test('counts are kept for one or two past years, but no forecast is made from them', () => {
  const S = series(walk('2024-08-01', '2026-12-26', 5)), f = forecast(S, S.n - 1, 0, 5);
  assert.equal(f.groups.all.n, 2); assert.equal(f.groups.all.q, undefined); assert.equal(f.groups.all.pUp, undefined); assert.ok(Number.isFinite(f.groups.all.typical));
});

test('past years pull the forecast only part of the way, and a strong season does move it', () => {
  const S = series(walk('2018-01-01', '2026-12-26', 6, 0.02, (d) => (/-(01)-(0[1-9]|1[0-4])$/.test(d) ? 0.02 : 0))), f = forecast(S, at(S, '2026-12-26'), 5, 14), g = f.groups.all;
  assert.equal(g.up, 8); assert.ok(Math.abs(g.pUp - (8 + 10 * f.base.pUp) / 18) < 1e-5);
  assert.ok(g.pUp > f.base.pUp && g.pUp < 0.95); assert.ok(g.q[9] > f.base.q[9] && g.q[9] < g.typical);
  g.q.forEach((v, i) => assert.ok(Math.abs((v - f.base.q[i]) - (g.q[9] - f.base.q[9])) < 1e-5, 'moved, not reshaped'));
});

test('schedule: every Monday all year, both year-end windows, and lateness', () => {
  const jobs = schedule('2026-01-01', '2027-01-20'), wk = jobs.filter((j) => j.lane === 'weekly');
  for (let m = 1; m <= 12; m++) assert.ok(wk.filter((j) => j.start.startsWith(`2026-${String(m).padStart(2, '0')}`)).length >= 12, `month ${m}`);
  assert.ok(wk.every((j) => new Date(j.start).getUTCDay() === 1));
  const by = Object.fromEntries(jobs.filter((j) => j.lane !== 'weekly').map((j) => [j.lane, j]));
  assert.deepEqual([by['P-55'].start, by['P-55'].end, by['P-56'].start, by['P-56'].end], ['2026-12-27', '2026-12-31', '2027-01-01', '2027-01-14']);
  const t = by['P-55'].startMs;
  assert.deepEqual([t + 41 * 60000, t + 8 * H, t + 8 * H + 1, t + 36 * H, t + 36 * H + 1].map((x) => timing(by['P-55'], x)), ['on time', 'on time', 'late', 'late', 'missed']);
  assert.equal(timing(by['P-56'], t), 'on time');
});

test('scoring: return, chance, range, and how far price went against and for the entry', () => {
  const flat = walk('2020-01-01', '2026-06-30', 7), S0 = series(flat), t = at(S0, '2026-06-20'), f = forecast(S0, t, 0, 7), c = S0.daily[t].c;
  const bars = flat.map((b) => (b.day > '2026-06-20' && b.day <= '2026-06-27' ? { day: b.day, c: c * 1.02, h: c * 1.05, l: b.day === '2026-06-23' ? c * 0.7 : c * 0.99 } : b));
  const S = series(bars), s = score(f, outcome(S, t, 0, 7));
  assert.ok(Math.abs(s.ret - Math.log(1.02)) < 1e-5); assert.ok(Math.abs(s.low - Math.log(0.7)) < 1e-5, 'the dip counts even though the window ended higher'); assert.ok(Math.abs(s.high - Math.log(1.05)) < 1e-5);
  assert.equal(s.up, true); assert.equal(s.lowReached, true); assert.ok(Math.abs(s.base.brier - (1 - f.base.pUp) ** 2) < 1e-5);
  assert.equal(outcome(series(bars.filter((b) => b.day !== '2026-06-24')), t, 0, 7), null, 'a missing day is not scored around');
  assert.equal(outcome(series(bars.map((b) => (b.day === '2026-06-24' ? { ...b, l: b.c * 2 } : b))), t, 0, 7), null, 'an impossible candle is a missing day');
});

test('the record leaves out late starts and counts start dates, not coins', () => {
  const row = (asset, cond, timing_, right, b = 0.2) => ({ status: 'scored', timing: timing_, asset, lane: 'weekly', H: 7, cond, base: { brier: 0.25, right: false }, groups: { same30: { n: 5, brier: b, right, held: true } } });
  const r = record([row('XLM', '2026-12-27', 'on time', true), row('NEAR', '2026-12-27', 'on time', true), row('BTC', '2027-01-03', 'on time', false, 0.3), row('BTC', '2027-01-10', 'late', true),
    { status: 'unscored', timing: 'on time', cond: '2027-01-17', groups: {} }]);
  assert.deepEqual([r.rows, r.starts, r.tests, r.better, r.right, r.leaned, r.late], [3, 2, 2, 1, 2, 3, 1]);
});

// ---- the job ----
function market(coins, end = '2027-03-10') {
  const by = Object.fromEntries(coins.map((a, i) => [a, walk(a === 'HYPE' ? '2024-12-01' : '2019-01-01', end, 20 + i)])), asked = [];
  const f = { by, asked, down: new Set(),
    fetchJson: async (url) => {
      asked.push(url); const m = url.match(/symbol=([A-Z]+)USDT.*startTime=(\d+)/); if (!m) throw new Error('unexpected ' + url); if (f.down.has(m[1])) throw new Error('feed down');
      return by[m[1]].filter((b) => num(b.day) * DAY >= +m[2]).slice(0, 1000).map((b) => [num(b.day) * DAY, '0', String(b.h), String(b.l), String(b.c), '0', num(b.day) * DAY + DAY - 1]);
    },
    postJson: async (_u, b) => by[b.req.coin].filter((x) => num(x.day) * DAY >= b.req.startTime).map((x) => ({ t: num(x.day) * DAY, T: num(x.day) * DAY + DAY - 1, c: String(x.c), h: String(x.h), l: String(x.l) })) };
  return f;
}
const P3 = { ...SEASONAL, assets: ['XLM', 'NEAR', 'HYPE'] }, T = (s) => Date.parse(s + 'Z'), quiet = () => {};

test('job: weekly and year-end starts are frozen once, scored once, and a rerun changes nothing', async () => {
  const dir = tmp(), m = market(P3.assets), sent = [], go = (s, o = {}) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet, post: async (x) => { sent.push(x); }, ...o });
  try {
    let r = await go('2026-12-27T00:41:00'); assert.deepEqual(r.errors, []);
    assert.equal(r.issued.filter((x) => x.lane === 'P-55').length, 3); assert.equal(r.issued.filter((x) => x.lane === 'P-56').length, 3);
    assert.ok(r.issued.every((x) => x.timing === 'on time' && x.sha256 === stamp(x)));
    assert.equal(r.missed.length, 9, 'the Monday before this log existed is missed, not made up');
    assert.equal(sent.length, 1);
    const frozen = readFileSync(join(dir, 'issues-2026.ndjson'), 'utf8');
    r = await go('2026-12-27T06:41:00'); assert.equal(r.issued.length + r.settled.length + r.missed.length, 0); assert.equal(sent.length, 1, 'one message a day');
    assert.equal(readFileSync(join(dir, 'issues-2026.ndjson'), 'utf8'), frozen);
    r = await go('2026-12-28T00:41:00'); assert.equal(r.issued.length, 9); assert.ok(r.issued.every((x) => x.lane === 'weekly' && x.cond === '2026-12-27'));
    r = await go('2027-01-01T00:41:00'); assert.deepEqual([...new Set(r.settled.map((x) => x.lane))], ['P-55']); assert.equal(r.settled.length, 3);
    const s = r.settled.find((x) => x.asset === 'XLM'), bars = m.by.XLM.filter((b) => b.day >= '2026-12-27' && b.day <= '2026-12-31'), entry = m.by.XLM.find((b) => b.day === '2026-12-26').c;
    assert.ok(Math.abs(s.low - Math.min(0, Math.log(Math.min(...bars.map((b) => b.l)) / entry))) < 1e-5); assert.equal(s.exit, bars.at(-1).c);
    r = await go('2027-01-15T00:41:00'); const n56 = r.settled.filter((x) => x.lane === 'P-56');
    assert.equal(n56.length, 3); assert.equal(n56.find((x) => x.asset === 'NEAR').entry, m.by.NEAR.find((b) => b.day === '2026-12-31').c, 'entry is the Dec 31 close');
    r = await go('2027-01-15T06:41:00'); assert.equal(r.settled.length, 0);
    const ids = rows(dir, 'settled-').map((x) => x.id); assert.equal(new Set(ids).size, ids.length);
    assert.ok(rows(dir, 'issues-').filter((x) => x.asset === 'HYPE' && x.status === 'issued').every((x) => !x.groups.same30.q), 'HYPE has too few years for a forecast');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('job: late is marked and kept out of the record, too late is missed for good, a silent week is written down', async () => {
  const dir = tmp(), m = market(P3.assets), go = (s) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet });
  try {
    m.down.add('NEAR');
    let r = await go('2026-12-28T00:41:00'); assert.equal(r.issued.filter((x) => x.lane === 'weekly' && x.asset === 'NEAR').length, 0); assert.equal(r.errors.length, 1);
    assert.ok(r.issued.filter((x) => x.lane === 'P-55').every((x) => x.timing === 'late'), '24 hours into Dec 27');
    m.down.clear(); r = await go('2026-12-28T12:41:00');
    assert.deepEqual([...new Set(r.issued.filter((x) => x.lane === 'weekly').map((x) => `${x.asset} ${x.timing}`))], ['NEAR late']);
    assert.ok(r.missed.filter((x) => x.asset === 'NEAR' && x.lane === 'P-55').length === 1);
    r = await go('2027-01-13T00:41:00');                                       // nothing ran on Jan 4 or Jan 11
    assert.equal(r.missed.filter((x) => x.lane === 'weekly').length, 18); assert.equal(r.issued.length, 0);
    r = await go('2027-01-13T06:41:00'); assert.equal(r.missed.length + r.issued.length, 0);
    const done = rows(dir, 'settled-'); assert.ok(done.some((x) => x.timing === 'late' && x.asset === 'NEAR'));
    assert.equal(record(done, P3).rows, done.filter((x) => x.timing === 'on time' && x.groups.same30).length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('job: missing candles wait, then are unscored; an edited or half-written row is left out and reported', async () => {
  const dir = tmp(), m = market(P3.assets), go = (s) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet });
  try {
    await go('2027-01-04T00:41:00'); m.by.XLM = m.by.XLM.filter((b) => b.day !== '2027-01-06');
    let r = await go('2027-01-11T00:41:00'); assert.ok(!r.settled.some((x) => x.asset === 'XLM')); assert.ok(r.settled.some((x) => x.asset === 'NEAR'));
    r = await go('2027-01-21T00:41:00'); assert.equal(r.settled.find((x) => x.asset === 'XLM' && x.H === 7).status, 'unscored');
    const f = join(dir, 'issues-2027.ndjson'), lines = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), i = lines.findIndex((x) => x.asset === 'NEAR' && x.H === 30 && x.status === 'issued');
    lines[i].groups.all.up += 1; writeFileSync(f, lines.map((x) => JSON.stringify(x)).join('\n') + '\n'); appendFileSync(f, '{"id":"S|wee');
    r = await go('2027-02-04T00:41:00'); assert.equal(r.damaged, 2); assert.match(r.errors.join(), /2 damaged/); assert.ok(!r.settled.some((x) => x.id === lines[i].id));
    assert.ok(!r.issued.some((x) => x.id === lines[i].id) && !r.missed.some((x) => x.id === lines[i].id));
    r = await go('2027-02-08T00:41:00'); assert.equal(r.issued.length, 6); assert.equal(r.damaged, 2, 'new rows start on a clean line');
    assert.match(r.errors.join(), /XLM: candles missing in the last 60 days/);
    m.by.XLM = market(P3.assets).by.XLM; writeFileSync(join(dir, 'bars', 'XLM.json'), '[]');
    r = await go('2027-02-08T06:41:00'); assert.deepEqual(r.issued.map((x) => `${x.asset} ${x.timing}`), ['XLM on time', 'XLM on time', 'XLM on time'], 'issued once the feed is whole');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('job: a muted day is still recorded, a failed push is sent again unchanged, yesterday\'s is dropped', async () => {
  const dir = tmp(), m = market(P3.assets), got = []; let fail = true;
  const go = (s, post) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet, post });
  const post = async (x) => { if (fail) throw new Error('ntfy down'); got.push(x); };
  try {
    let r = await go('2027-01-04T00:41:00', null); assert.ok(r.digest && !r.sent); assert.equal(rows(dir, 'daily-').length, 1);
    r = await go('2027-01-05T00:41:00', post); assert.equal(r.sent, false); const first = r.digest;
    fail = false; r = await go('2027-01-05T06:41:00', post); assert.ok(r.sent); assert.equal(got[0].message, first.message);
    fail = true; await go('2027-01-06T18:41:00', post); fail = false; await go('2027-01-07T00:41:00', post);
    assert.deepEqual(got.map((x) => x.title), ['Season check 5 Jan', 'Season check 7 Jan']); assert.equal(rows(dir, 'daily-').length, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the message is short, says the counts, and never sounds like odds or advice', async () => {
  const dir = tmp(), P = SEASONAL, m = market(P.assets), sent = [];
  try {
    for (const s of ['2026-12-27T00:41:00', '2026-12-28T00:41:00', '2026-12-30T00:41:00', '2027-01-01T00:41:00', '2027-01-04T00:41:00']) await runSeasonal({ ...m, dataDir: dir, now: T(s), post: async (x) => sent.push(x), log: quiet });
    assert.equal(sent.length, 5, 'one part each day');
    for (const x of sent) { assert.ok(x.message.length < 3000, String(x.message.length)); assert.doesNotMatch(x.message, /undefined|NaN|null|Infinity|—|;|\b(will|guarantee|entry|target)\b/); assert.match(x.message, /history and not odds/); assert.match(x.message, /Not a buy or sell call/); }
    const all = sent.map((x) => x.message).join('\n'); for (const a of P.assets) assert.match(all, new RegExp(`^${a}[ :]`, 'm'));
    assert.match(sent[2].message, /DEC 27 TO 31: 3 of 5 days done/); assert.match(sent[2].message, /JAN 1 TO 14: starts in 2 days/); assert.match(sent[2].message, /HYPE.*past year/);
    assert.match(sent[3].message, /RESULTS\nDec 27 to 31: \d+ of \d+ right, plain history \d+\n/); assert.match(sent[3].message, /Too few to judge/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const line = (re) => (sent[3].message.match(re)?.[1] || '').split(/, (?=[A-Z])/).filter(Boolean).map((x) => x.split(' ')[0]);
  const listed = [...line(/^Right: (.+)$/m), ...line(/^Miss: (.+)$/m), ...line(/^No lean: (.+)$/m)]; assert.deepEqual(listed.sort(), [...P.assets].sort(), 'every coin has its own result');
  assert.match(sent[3].message, /leaned (up|down) \([+-][\d.]+%\)/); assert.match(sent[0].message, /^XLM: rose .*, leans (up|down)$/m); assert.match(sent[1].message, /^BTC [\d.,$]+: \d of \d (up|down)/m);
  const empty = formatSeason({ today: '2027-02-01', running: [], settled: [], closes: {}, stale: ['XLM'] }); assert.match(empty.message, /nothing scored yet/); assert.match(empty.message, /No fresh price for XLM/);
});

test('results whose prices arrive late still reach the message, once, and a failed or muted day loses none', async () => {
  const dir = tmp(), m = market(P3.assets), got = []; let fail = false;
  const go = (s, on = true) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet, post: on ? async (x) => { if (fail) throw new Error('down'); got.push(x.message); } : null });
  const has = (msg, a) => new RegExp(`7 days from 4 Jan[^]*${a}[^\\n]*\\([+-]`).test(msg.split('RESULTS')[1]?.split('Record:')[0] || '');
  try {
    await go('2027-01-04T00:41:00'); m.down.add('NEAR');
    await go('2027-01-11T00:41:00'); assert.ok(has(got.at(-1), 'XLM')); assert.ok(!has(got.at(-1), 'NEAR'));
    m.down.clear(); await go('2027-01-11T12:41:00'); assert.equal(got.length, 2, 'still one message a day');
    fail = true; await go('2027-01-12T00:41:00'); fail = false;
    await go('2027-01-13T00:41:00'); assert.ok(has(got.at(-1), 'NEAR'), 'carried over the failed day'); assert.ok(!has(got.at(-1), 'XLM'));
    await go('2027-01-14T00:41:00'); assert.doesNotMatch(got.at(-1), /7 days from 4 Jan/);
    const quiet18 = await go('2027-01-18T00:41:00', false); assert.match(quiet18.digest.message, /14 days from 4 Jan/);
    await go('2027-01-18T06:41:00'); assert.match(got.at(-1), /14 days from 4 Jan/, 'unmuted the same day: the message is whole');
    await go('2027-01-19T00:41:00'); assert.doesNotMatch(got.at(-1), /14 days from 4 Jan/);
    m.down.add('NEAR'); await go('2027-01-25T00:41:00'); m.down.clear(); await go('2027-01-27T00:41:00'); assert.match(got.at(-1), /NEAR[^,]*, came late\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the frozen entry is what gets scored, whatever the feed says afterwards', async () => {
  const dir = tmp(), m = market(P3.assets), go = (s) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet });
  try {
    const ref = (await go('2026-12-28T00:41:00')).issued.find((x) => x.asset === 'XLM' && x.H === 7).ref;
    m.by.XLM = m.by.XLM.map((b) => (b.day === '2026-12-27' ? { ...b, c: b.c * 1.2, h: b.h * 1.3 } : b));
    const s = (await go('2027-01-04T00:41:00')).settled.find((x) => x.asset === 'XLM' && x.H === 7);
    assert.equal(s.entry, ref); assert.ok(Math.abs(s.feed_entry / ref - 1.2) < 1e-9); assert.ok(Math.abs(s.ret - Math.log(s.exit / ref)) < 1e-5);
    const low = Math.min(...m.by.XLM.filter((b) => b.day >= '2026-12-28' && b.day <= '2027-01-03').map((b) => b.l)); assert.ok(Math.abs(s.low - Math.min(0, Math.log(low / ref))) < 1e-5);
    m.by.NEAR = m.by.NEAR.filter((b) => b.day !== '2026-12-27'); writeFileSync(join(dir, 'bars', 'NEAR.json'), '[]');
    assert.equal((await go('2027-01-11T00:41:00')).settled.find((x) => x.asset === 'NEAR' && x.lane === 'weekly' && x.H === 14).status, 'scored', 'a vanished entry candle does not matter once frozen');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('impossible calendar dates never enter, from the feed list or the cache', async () => {
  const bad = ['2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '2025-02-29', 'soon', null].map((day) => ({ day, c: 5, h: 6, l: 4 }));
  const clean = walk('2025-01-01', '2026-06-30', 8), S = series([...clean, ...bad]);
  assert.equal(S.n, clean.length); assert.ok(S.daily.every((b) => b.c !== 5));
  const dir = tmp(), m = market(P3.assets);
  try {
    await runSeasonal({ ...m, dataDir: dir, now: T('2027-01-04T00:41:00'), P: P3, log: quiet });
    const f = join(dir, 'bars', 'XLM.json'), rows0 = JSON.parse(readFileSync(f, 'utf8')); writeFileSync(f, JSON.stringify([...rows0, ...bad]));
    const r = await runSeasonal({ ...m, dataDir: dir, now: T('2027-01-05T00:41:00'), P: P3, log: quiet });
    assert.deepEqual(r.errors, []); assert.equal(JSON.parse(readFileSync(f, 'utf8')).length, rows0.length + 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a start issued part of the way into its first day says so, in the row, the board and the message', async () => {
  const dir = tmp(), m = market(P3.assets), go = (s) => runSeasonal({ ...m, dataDir: dir, now: T(s), P: P3, log: quiet });
  try {
    let r = await go('2026-12-27T06:41:00'); const p55 = r.issued.filter((x) => x.lane === 'P-55'), p56 = r.issued.filter((x) => x.lane === 'P-56');
    assert.ok(p55.every((x) => x.timing === 'on time' && x.first_day_hours === 6.68)); assert.ok(p56.every((x) => x.first_day_hours === 0));
    assert.match(r.digest.message, /DEC 27 TO 31: started today \(issued 7 hours into the first day\)/); assert.match(r.digest.message, /JAN 1 TO 14: starts in 5 days\n/);
    r = await go('2026-12-28T00:41:00'); assert.match(r.digest.message, /and the lean\n/, 'the first run of the day is not labelled');
    r = await go('2027-01-01T00:41:00'); assert.ok(r.settled.every((x) => x.first_day_hours === 6.68)); assert.match(r.digest.message, /Dec 27 to 31 \(issued 7 hours into the first day\)/);
    assert.ok(r.scoreboard.byCoin.XLM['P-55 5d'].partialFirstDay >= 0); assert.equal(r.scoreboard.groups.all.partial, r.scoreboard.groups.all.rows);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('switched on: the unit records, the phone message sends, and the weekly simulations are unchanged', async () => {
  assert.equal(phoneOn('season-check'), true); assert.ok(ON['season-check']);
  assert.match(read('../trading-bot/deploy/fcs-sim-watch.service'), /^Environment=SEASONAL_WATCH=on$/m);
  const src = read('./scripts/sim-watch.mjs'); assert.match(src, /process\.env\.SEASONAL_WATCH === 'on'/); assert.match(src, /phone\('season-check'/);
  assert.match(read('../trading-bot/deploy/update.sh'), /test-seasonal-watch\.mjs/);
  assert.deepEqual([...read('./scripts/seasonal-watch.mjs').matchAll(/^import .* from '(.+)';$/gm)].map((x) => x[1]), ['node:fs', 'node:crypto', 'node:path', 'node:url', './setups.mjs', './levels-watch.mjs', './sim-watch.mjs'], 'no database, bot or weight code');
  const dir = tmp(), m = market(SIM.assets);
  try {
    const r = await runSimWatch({ ...m, post: null, dataDir: dir, registry: { sims: [] }, now: T('2027-01-04T00:41:00'), log: quiet });
    assert.equal(r.issued.length, SIM.assets.length * 3); assert.ok(readdirSync(dir).every((f) => !f.startsWith('seasonal')));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'closes', 'XLM.json'), 'utf8'))[0]), ['day', 'c'], 'its cache keeps its shape');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('replay uses the same engine and scorer', () => {
  const r = replay({ XLM: walk('2019-01-01', '2026-12-20', 9) }, { from: '2025-01-01', to: '2026-01-01' });
  assert.ok(r.filter((x) => x.H === 7).length >= 50); assert.ok(r.every((x) => x.low <= 0 && x.high >= 0 && x.base.loss >= 0)); assert.ok(new Set(r.map((x) => x.cond)).size >= 50); assert.ok(record(r).starts > 0);
});
