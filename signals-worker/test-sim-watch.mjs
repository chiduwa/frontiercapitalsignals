// Simulation watch: engine (no look-ahead, calibration on a random walk), scoring, and the job's issue/settle/digest cycle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildDigest, formatDigest, invNorm, quantileSorted, toDaily, prepare, issueAt, engineVH, engineAN, engineZ0, pitOf, pinball, cover80, trackLabel, scaleBack,
  readSim, liveSims, bestFamily, runSimWatch, replay, QS, SIM } from './scripts/sim-watch.mjs';

const DAY = 86_400_000;
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function normal(r) { const u = Math.max(r(), 1e-12), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const iso = (t) => new Date(t).toISOString().slice(0, 10);
// n daily closes of a random walk (sd per day), ending on `endDay`.
function walk(n, sd, seed, endDay = '2026-12-13', start = 100) {
  const r = rng(seed), end = Date.parse(endDay + 'T00:00:00Z'), out = []; let c = start;
  for (let i = 0; i < n; i++) { c *= Math.exp(sd * normal(r)); out.push({ day: iso(end - (n - 1 - i) * DAY), c }); }
  return out;
}

test('invNorm and quantileSorted match known values', () => {
  assert.ok(Math.abs(invNorm(0.975) - 1.959963985) < 1e-8);
  assert.ok(Math.abs(invNorm(0.05) + 1.644853627) < 1e-8);
  assert.ok(Math.abs(invNorm(0.5)) < 1e-12);
  assert.equal(quantileSorted([1, 2, 3, 4], 0.25), 1.75);      // numpy linear
  assert.equal(QS.length, 19); assert.equal(QS[0], 0.05); assert.equal(QS[18], 0.95);
});

test('toDaily fills missing days with NaN and keeps calendar positions', () => {
  const d = toDaily([{ day: '2026-01-01', c: 1 }, { day: '2026-01-03', c: 3 }]);
  assert.equal(d.length, 3); assert.ok(Number.isNaN(d[1].c)); assert.equal(d[2].day, '2026-01-03');
});

test('an issue at day t never changes when later days change (no look-ahead), every engine and horizon', () => {
  const full = walk(1200, 0.03, 11); const t = 900;
  const altered = [...full.slice(0, t + 1), ...walk(299, 0.2, 99, full[1199].day, full[t].c)];
  const A = prepare(toDaily(full)), B = prepare(toDaily(altered)), C = prepare(toDaily(full.slice(0, t + 1)));
  for (const H of SIM.horizons) {
    const a = issueAt(A, t, H), b = issueAt(B, t, H), c = issueAt(C, t, H);
    for (const f of ['VH', 'AN', 'Z0']) {
      assert.deepEqual(a[f].q, b[f].q, `${f} ${H}`); assert.deepEqual(a[f].q, c[f].q, `${f} ${H} cut`);
    }
    assert.deepEqual(a.AN.ends, c.AN.ends);
  }
});

test('analog picks are 20, nearest first, none within 30 days of another', () => {
  const A = prepare(toDaily(walk(1500, 0.03, 5))); const an = engineAN(A, 1400, 14);
  assert.equal(an.ends.length, 20);
  const idx = an.ends.map((d) => A.days.indexOf(d));
  for (let i = 0; i < idx.length; i++) for (let j = i + 1; j < idx.length; j++) assert.ok(Math.abs(idx[i] - idx[j]) > 30);
  for (let i = 1; i < an.dist.length; i++) assert.ok(an.dist[i] >= an.dist[i - 1] - 1e-12);
});

test('on a random walk, VH and Z0 80% ranges hold about 80% of the time', () => {
  const daily = toDaily(walk(2600, 0.035, 3)); const A = prepare(daily);
  const hits = { VH: [0, 0], Z0: [0, 0] };
  for (let t = 400; t + 14 < daily.length; t += 7) {
    const y = Math.log(daily[t + 14].c / daily[t].c);
    for (const [f, e] of [['VH', engineVH(A, t, 14)], ['Z0', engineZ0(A, t, 14)]]) { hits[f][0] += cover80(e.q[13], y) ? 1 : 0; hits[f][1]++; }
  }
  for (const f of ['VH', 'Z0']) { const r = hits[f][0] / hits[f][1]; assert.ok(r > 0.72 && r < 0.88, `${f} ${r}`); }
});

test('pit, pinball, labels and scale-back behave at the edges', () => {
  const q = QS.map((p) => invNorm(p) * 0.1);
  assert.equal(pitOf(q, -1), 0.025); assert.equal(pitOf(q, 1), 0.975);
  assert.ok(Math.abs(pitOf(q, 0) - 0.5) < 1e-9);
  assert.ok(pinball(q, 0) >= 0); assert.ok(pinball(q, 0.5) > pinball(q, 0));
  assert.equal(cover80(q, 0), true); assert.equal(cover80(q, 0.2), false);
  assert.equal(trackLabel(0.5), 'on track'); assert.equal(trackLabel(0.05), 'off track, below'); assert.equal(trackLabel(0.8), 'running above');
  const half = scaleBack(q, 5, 20); assert.ok(Math.abs(half[18] - q[18] * 0.5) < 1e-12);
});

test('readSim: per-day percentile today, target-only approximate, point gap, and live sims settle only at their end', () => {
  const q = QS.map((p) => invNorm(p) * 0.05);
  const perDay = { id: 'x', kind: 'per-day', ref: 100, ref_day: '2026-12-05', days: ['2026-12-06', '2026-12-07', '2026-12-08'], q: [q, q, q] };
  const prices = new Map([['2026-12-06', 100], ['2026-12-07', 100]]);
  let r = readSim(perDay, prices);
  assert.ok(Math.abs(r.pct - 0.5) < 1e-9); assert.equal(r.matured.length, 0); assert.equal(r.nextTarget, '2026-12-08');
  prices.set('2026-12-08', 200); r = readSim(perDay, prices);
  assert.equal(r.matured.length, 1); assert.equal(r.matured[0].held, false); assert.equal(r.matured[0].pct, 0.975);
  const tgt = { id: 'y', kind: 'target-only', ref: 100, start_day: '2026-12-01', days: ['2026-12-21'], q: [q] };
  r = readSim(tgt, new Map([['2026-12-11', 100]])); assert.equal(r.approx, true); assert.ok(Math.abs(r.pct - 0.5) < 1e-9);
  const pt = { id: 'z', kind: 'point', ref: 100, start_day: '2026-12-01', days: ['2026-12-03', '2026-12-30'], levels: [90, 80] };
  r = readSim(pt, new Map([['2026-12-03', 99], ['2026-12-10', 88]]));
  assert.equal(r.matured.length, 1); assert.ok(Math.abs(r.matured[0].gap - (99 / 90 - 1)) < 1e-12); assert.ok(Math.abs(r.gapToNext - (88 / 80 - 1)) < 1e-12);
  const live = liveSims([{ id: 'F|2026-12-06|BTC|7', ref_day: '2026-12-06', asset: 'BTC', H: 7, ref: 100, engines: { VH: { q: Array(7).fill(q) } } }])[0];
  const lp = new Map(); for (let i = 1; i <= 5; i++) lp.set(iso(Date.parse('2026-12-06T00:00:00Z') + i * DAY), 100);
  assert.equal(readSim(live, lp).matured.length, 0);
  lp.set('2026-12-12', 101); lp.set('2026-12-13', 101); assert.equal(readSim(live, lp).matured.length, 1);
});

test('duplicate issue lines are read once', () => {
  const is = { id: 'F|2026-12-06|BTC|7', ref_day: '2026-12-06', asset: 'BTC', H: 7, ref: 1, engines: { VH: { q: [[0]] }, Z0: { q: [[0]] } } };
  assert.equal(liveSims([is, is]).length, 2);
});

test('bestFamily uses the forward record once it has enough, otherwise the replay', () => {
  assert.equal(bestFamily({}, { replay_best: 'VH' }).family, 'VH');
  const rec = { VH: { n: 30, held: 24, meanPit: 0.5 }, AN: { n: 30, held: 15, meanPit: 0.3 } };
  assert.deepEqual(bestFamily(rec, { replay_best: 'AN' }), { family: 'VH', basis: 'forward record' });
});

// ---- the job --------------------------------------------------------------------------------------
function fakeMarket(nowMs) {
  const series = {}; let seed = 1;
  for (const a of SIM.assets) series[a] = walk(1500, 0.035, seed++, iso(nowMs - DAY), 50 + seed);
  series.TOTAL = walk(200, 0.02, 77, iso(nowMs - DAY), 1e12);
  for (const a of ['SPX', 'IXIC', 'RUT']) series[a] = walk(300, 0.01, seed++, iso(nowMs - DAY), 5000);
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    const m = url.match(/symbol=([A-Z]+)USDT.*startTime=(\d+)/);
    if (m) {
      const s = series[m[1]].filter((x) => Date.parse(x.day + 'T00:00:00Z') >= +m[2]).slice(0, 1000);
      return s.map((x) => { const t = Date.parse(x.day + 'T00:00:00Z'); return [t, '0', '0', '0', String(x.c), '0', t + DAY - 1]; });
    }
    if (url.includes('coinmarketcap')) return { data: { quotes: series.TOTAL.map((x) => ({ timestamp: iso(Date.parse(x.day + 'T00:00:00Z') + DAY) + 'T05:50:00.000Z', quote: [{ totalMarketCap: x.c }] })) } };
    const y = url.match(/chart\/([^?]+)/);
    if (y) { const a = { '%5EGSPC': 'SPX', '%5EIXIC': 'IXIC', '%5ERUT': 'RUT' }[y[1]]; return { chart: { result: [{ timestamp: series[a].map((x) => Date.parse(x.day + 'T14:30:00Z') / 1000), indicators: { quote: [{ close: series[a].map((x) => x.c) }] } }] } }; }
    throw new Error('unexpected ' + url);
  };
  const postJson = async (url, body) => series.HYPE.filter((x) => Date.parse(x.day + 'T00:00:00Z') >= body.req.startTime)
    .map((x) => ({ t: Date.parse(x.day + 'T00:00:00Z'), T: Date.parse(x.day + 'T00:00:00Z') + DAY - 1, c: String(x.c) }));
  return { series, fetchJson, postJson, calls };
}

test('job: Monday issues once, settles once, posts the digest once, retries a failed post', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simw-'));
  try {
    const monday = Date.parse('2026-12-14T00:40:00Z');
    const mk = fakeMarket(monday);
    const q = QS.map((p) => invNorm(p) * 0.05);
    const registry = { sims: [
      { id: 'E048|vol-history|BTC', lab: 'E048', family: 'vol-history', label: 'test', asset: 'BTC', ref: mk.series.BTC.at(-8).c, ref_day: mk.series.BTC.at(-8).day, kind: 'per-day',
        days: Array.from({ length: 7 }, (_, i) => mk.series.BTC.at(-7 + i).day), q: Array(7).fill(q) },
      { id: 'E011|V0_zero|SPX', lab: 'E011', family: 'zero-drift', label: 'test', asset: 'SPX', ref: 5000, start_day: '2026-11-04', ref_day: '2026-11-04', kind: 'target-only', days: ['2027-04-30'], q: [q] }
    ] };
    const posts = []; let fail = true;
    const post = async (m) => { if (fail) throw new Error('down'); posts.push(m); };
    let r = await runSimWatch({ ...mk, post, dataDir: dir, registry, evidence: { replay_best: 'VH', replay: { VH: { cover80: 0.79, n: 100 } } }, now: monday, log: () => {} });
    assert.equal(r.issued.length, SIM.assets.length * SIM.horizons.length);
    assert.equal(r.newlySettled.length, 1);                      // the E048-like sim ended yesterday
    assert.equal(r.sent, false); assert.equal(posts.length, 0);
    fail = false;
    r = await runSimWatch({ ...mk, post, dataDir: dir, registry, evidence: { replay_best: 'VH' }, now: monday + 3_600_000, log: () => {} });
    assert.equal(r.issued.length, 0); assert.equal(r.newlySettled.length, 0); assert.equal(r.sent, true); assert.equal(posts.length, 1);
    assert.ok(Buffer.byteLength(posts[0].message) < 4096, `digest ${Buffer.byteLength(posts[0].message)} bytes`);
    assert.match(posts[0].message, /next 7 days \/ 30 days:\nBTC [0-9.k]+-[0-9.k]+ \/ [0-9.k]+-[0-9.k]+\n/); assert.match(posts[0].message, /Finished this week: [01] of 1 simulation ended inside/);
    assert.ok(posts[0].message.length < 900, 'short enough to read on a phone'); assert.doesNotMatch(posts[0].message, /percentile|\bpct\b|E0[0-9]{2}|vol-scaled|views/);
    r = await runSimWatch({ ...mk, post, dataDir: dir, registry, evidence: null, now: monday + 7_200_000, log: () => {} });
    assert.equal(r.sent, false); assert.equal(posts.length, 1);
    const issues = readdirSync(dir).filter((f) => f.startsWith('issues-'));
    const lines = issues.flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n'));
    assert.equal(lines.length, SIM.assets.length * SIM.horizons.length);
    for (const l of lines) {
      const x = JSON.parse(l); assert.equal(x.ref_day, '2026-12-13'); assert.ok(x.sha256.length === 64); assert.ok(x.engines.VH && x.engines.Z0);
      // with ~2 years of history (HYPE) 20 analogs 30+ days apart cannot always be found: AN is then left out, never padded
      if (x.asset !== 'HYPE') assert.ok(x.engines.AN, `${x.asset} ${x.H}`);
    }
    // too late in the week: no issue
    const dir2 = mkdtempSync(join(tmpdir(), 'simw2-'));
    r = await runSimWatch({ ...fakeMarket(Date.parse('2026-12-16T00:40:00Z')), post: null, dataDir: dir2, registry: { sims: [] }, now: Date.parse('2026-12-16T00:40:00Z'), log: () => {} });
    assert.equal(r.issued.length, 0); rmSync(dir2, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('replay writes scored rows from the same engine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simr-'));
  try {
    writeFileSync(join(dir, 'BTC.json'), JSON.stringify(walk(900, 0.03, 4, '2026-12-13')));
    const n = replay(dir, join(dir, 'out.ndjson'), { firstIssue: '2025-01-01', lastTarget: '2026-12-13' });
    assert.ok(n > 100);
    const row = JSON.parse(readFileSync(join(dir, 'out.ndjson'), 'utf8').split('\n')[0]);
    assert.ok(['VH', 'AN', 'Z0'].includes(row.engine)); assert.ok(row.pit > 0 && row.pit < 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const frozen = JSON.parse(readFileSync(new URL('./scripts/sim-registry.json', import.meta.url), 'utf8'));

test('registry uses frozen E017 read dates and E011 stock settlement sessions', () => {
  const mirrors = frozen.sims.filter((s) => s.lab === 'E017');
  assert.equal(mirrors.length, 4);
  for (const s of mirrors) assert.deepEqual(s.days, ['2026-11-10', '2026-12-03', '2027-02-02', '2027-05-04', '2027-11-03']);
  const views = frozen.sims.filter((s) => s.lab === 'E011');
  assert.equal(views.length, 25);
  for (const s of views) {
    const stock = ['SPX','IXIC','RUT'].includes(s.asset);
    const prices = new Map([['2027-01-29', s.ref * Math.exp(s.q[2][9])]]);
    const r = readSim(s, prices);
    if (stock) {
      assert.equal(r.matured[0].target, '2027-01-31');
      assert.equal(r.matured[0].closeDay, '2027-01-29');
      assert.equal(r.approx, false);
      assert.ok(Math.abs(r.pct - 0.5) < 1e-9);
      assert.equal(r.nextTarget, '2027-04-30');
      assert.equal(readSim(s, new Map([['2027-02-01', s.ref]])).matured.length, 0);
    } else {
      assert.equal(r.matured.length, 0);
      assert.equal(r.approx, true);
      assert.equal(r.nextTarget, '2027-01-31');
    }
  }
});

test('partial Monday issue recovers just missing assets on Tuesday from Sunday history', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sim-retry-'));
  try {
    const now = Date.parse('2026-12-21T00:41:00Z'), mk = fakeMarket(now);
    const opts = { ...mk, now, dataDir, registry: frozen, log: () => {}, post: null };
    const first = await runSimWatch({ ...opts, fetchJson: async (url) => {
      if (url.includes('symbol=ETHUSDT')) throw new Error('offline');
      return mk.fetchJson(url);
    } });
    assert.equal(first.issued.length, 24);
    assert.match(first.digest.message, /ETH unavailable this week/);
    const retry = await runSimWatch({ ...opts, ...fakeMarket(now + DAY), now: now + DAY });
    assert.deepEqual(retry.issued.map((x) => x.asset), ['ETH','ETH','ETH']);
    assert.ok(retry.issued.every((x) => x.ref_day === '2026-12-20'));
    const ids = readFileSync(join(dataDir, 'issues-2026.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
    assert.equal(ids.length, new Set(ids).size);
    assert.equal(ids.length, 27);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('weekly replay ends when the longest horizon is due for all engines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-cutoff-'));
  try {
    writeFileSync(join(dir, 'BTC.json'), JSON.stringify(walk(1200, 0.03, 4, '2026-12-16')));
    const path = join(dir, 'out.ndjson');
    replay(dir, path, { firstIssue: '2026-11-01', lastTarget: '2026-12-14' });
    const rows = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    for (const h of SIM.horizons) assert.equal(rows.filter((x) => x.H === h).at(-1).issue, '2026-11-08');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('full registry digest resumes after an interrupted delivery on the next daily timer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sim-digest-'));
  try {
    const now = Date.parse('2026-12-21T00:41:00Z'), delivered = [];
    const run = (t, post) => runSimWatch({ ...fakeMarket(t), now: t, dataDir, registry: frozen, log: () => {}, post });
    // the digest now usually fits one push: interrupt the first delivery attempt, whatever the number of parts
    const original = await run(now, async () => { throw new Error('interrupted'); });
    assert.equal(original.sent, false);
    const next = await run(now + DAY, async (m) => delivered.push(m));
    assert.equal(next.sent, true);
    assert.ok(delivered.every((m) => Buffer.byteLength(m.message) <= 3900));
    assert.equal(delivered.map((m) => m.message).join('\n'), original.digest.message);
    assert.equal((await run(now + DAY, async () => assert.fail())).digest, null);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('the weekly digest is a few plain sentences, with the numbers that matter', () => {
  const ranges = [{ asset: 'XLM', short: '0.104-0.130', long: '0.0916-0.150' }, { asset: 'NEAR', missing: true }];
  const d = formatDigest({ running: { n: 39, below: 39, above: 0, under: 26, over: 0 }, week: { n: 13, held: 4, lower: 9, higher: 0 }, all: { n: 61, held: 21, lower: 38, higher: 2 }, ranges });
  assert.equal(d.title, 'Simulations this week');
  assert.equal(d.message, [
    'Prices are lower than all 39 running simulations expected, and outside the simulated range in 26.',
    'Finished this week: 4 of 13 simulations ended inside their simulated range. The other 9 all ended lower.',
    'So far: 21 of 61 inside. If the ranges were right, about 49 would be.',
    '', 'Range covering 8 in 10 simulated paths, next 7 days / 30 days:', 'XLM 0.104-0.130 / 0.0916-0.150', 'NEAR unavailable this week',
    '', 'These show how far prices may move, not which way. So far real prices have left the ranges more often than that. Not financial advice.'].join('\n'));
  // Half far above and half far below is mixed, never "close".
  const mixed = formatDigest({ running: { n: 10, below: 5, above: 5, under: 4, over: 4, inside: 2, stale: 1 }, week: { n: 3, held: 1, lower: 1, higher: 1 }, all: { n: 3, held: 1, lower: 1, higher: 1 }, ranges: [] });
  assert.match(mixed.message, /^Mixed: prices are lower than 5 of 10 running simulations expected and higher than 5\. 2 of 10 are still inside their simulated range\.\n1 simulation left out: no recent price\.\nFinished this week: 1 of 3 simulations ended inside their simulated range\. Of the other 2, 1 ended lower and 1 higher\.\n\nThese show how far prices may move, not which way\. Not financial advice\.$/);
  assert.doesNotMatch(mixed.message, /close|chance/);
  assert.match(formatDigest({ running: { n: 39, below: 39, above: 0, under: 26, over: 0 }, week: { n: 61, held: 21, lower: 39, higher: 1 }, all: { n: 61, held: 21, lower: 39, higher: 1 }, ranges: [] }).message,
    /Of the other 40, 39 ended lower and 1 higher\.\nIf the ranges were right, about 49 would be inside\.\n/);
  assert.doesNotMatch(formatDigest({ running: { n: 39, below: 39, above: 0, under: 26, over: 0 }, week: { n: 61, held: 21, lower: 39, higher: 1 }, all: { n: 61, held: 21, lower: 39, higher: 1 }, ranges: [] }).message, /likely|chance|close/);
  assert.match(formatDigest({ running: { n: 0 }, week: { n: 0, held: 0 }, all: { n: 0, held: 0 }, ranges: [] }).message, /^Nothing finished this week\./);
});

test('the digest counts what ended this week by its end date, and leaves out readings on an old close', () => {
  const now = Date.parse('2026-12-21T00:41:00Z'), weekly = (asset, H, latestDay, pct) => ({ sim: { lab: 'weekly', asset, H, family: 'VH', ref_day: '2026-12-20', ref: 1, q: [] }, r: { nextTarget: '2027-01-01', latestDay, pct } });
  const settled = [
    { closeDay: '2026-12-19', target: '2026-12-19', settled_at: '2026-12-20T00:41:00Z', held: true, pct: 0.5 },
    { closeDay: '2026-11-24', target: '2026-11-24', settled_at: '2026-12-17T10:00:00Z', held: false, pct: 0.01 }];
  const reads = [weekly('BTC', 7, '2026-12-20', 0.05), weekly('ETH', 7, '2026-12-14', 0.95), { sim: { lab: 'E011', asset: 'SPX' }, r: { nextTarget: '2026-12-31', latestDay: '2026-12-18', pct: 0.2 } }];
  const m = buildDigest({ nowMs: now, settled, reads }).message;
  assert.match(m, /^Prices are lower than all 2 running simulations expected, and outside the simulated range in 1\.\n1 simulation left out: no recent price\.\nFinished this week: 1 of 1 simulation ended inside their simulated range\.\nSo far: 1 of 2 inside\./);
});

test('Monday counts seven finished UTC dates and rejects unfinished and future observations', () => {
  const nowMs = Date.parse('2026-12-21T00:41:00Z');
  const settled = Array.from({length:10},(_,i)=>({closeDay:iso(nowMs+(i-8)*DAY),held:true,pct:0.5}));
  const reads=['2026-12-20','2026-12-21','2026-12-22'].map(latestDay=>({sim:{asset:'BTC'},r:{pct:.3,nextTarget:'2026-12-30',latestDay}}));
  const m=buildDigest({nowMs,settled,reads}).message;
  assert.match(m,/Finished this week: 7 of 7/);
  assert.match(m,/So far: 8 of 8/);
  assert.match(m,/2 simulations left out/);
});

test('a bad cached date cannot advance the close cursor or settle an open target', async () => {
  const now = Date.parse('2026-12-21T00:41:00Z'), dataDir=mkdtempSync(join(tmpdir(),'sim-date-'));
  try {
    const m=fakeMarket(now), opts={...m,now,dataDir,registry:{sims:[]},post:null,log:()=>{}};
    await runSimWatch(opts);
    const file=join(dataDir,'closes','BTC.json'), before=JSON.parse(readFileSync(file,'utf8'));
    writeFileSync(file,JSON.stringify([...before,{day:'2036-12-22',c:987654},{day:'2026-12-21',c:1},{day:'2026-11-31',c:1}]));
    m.calls.length=0;
    await runSimWatch(opts);
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),before);
    assert.ok(m.calls.some(url=>url.includes('BTCUSDT')&&url.includes('startTime='+Date.parse('2026-11-10T00:00Z'))));
  } finally { rmSync(dataDir,{recursive:true,force:true}); }
});
