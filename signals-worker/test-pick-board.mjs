// Pick board: calls stamped before their window, the same pick rule for both baselines, zones, the record, and one message per result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CALLS_FILE, PICKS, callRow, formatBoard, inTime, readCalls, record, replay, replayZones, runBoard, topPicks, waysIn, windows, zoneRead } from './scripts/pick-board.mjs';
import { stamp } from './scripts/seasonal-watch.mjs';
import { MUTED, phoneOn } from './push-policy.js';

const T = (s) => Date.parse(s + 'Z'), near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} is not ${b}`);
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const W = { lane: 'weekly', name: '7 days', H: 7, cond: '2027-01-03', start: '2027-01-04', end: '2027-01-10' };
const issue = (asset, claude, plain, w = W, more = {}) => { const r = { id: `S|${w.lane}|${w.cond}|${asset}|${w.H}`, asset, ...w, status: 'issued', timing: 'on time', base: { pUp: plain }, groups: { same30: claude == null ? { n: 1 } : { n: 5, pUp: claude, q: [0] } }, ...more }; return { ...r, sha256: stamp(r) }; };
const settle = (r, simple, at = '2027-01-11T00:41:00.000Z') => ({ id: r.id, status: 'scored', settled_at: at, ...(simple == null ? {} : { ret: Math.log(1 + simple) }) });
const ROWS = [issue('BTC', 0.52, 0.55), issue('ETH', 0.61, 0.51), issue('SOL', 0.7, 0.49), issue('XRP', 0.65, 0.4), issue('XLM', 0.45, 0.6), issue('NEAR', null, 0.58)];
const RET = { BTC: 0.01, ETH: 0.02, SOL: -0.05, XRP: 0.06, XLM: 0.1, NEAR: 0.16 }, DONE = ROWS.map((r) => settle(r, RET[r.asset]));
const call = (coin, side = 'up', more = {}) => callRow({ caller: 'codex', coin, side, start: '2027-01-04', H: 7, now: T('2027-01-03T20:00:00'), ...more });

test('a call is one coin, one side and a window the season check also covers, stamped when logged', () => {
  const c = call('NEAR'); assert.deepEqual([c.lane, c.cond, c.end], ['weekly', '2027-01-03', '2027-01-10']); assert.equal(c.sha256, stamp(c)); assert.ok(inTime(c));
  const jan = callRow({ caller: 'codex', coin: 'XLM', side: 'up', start: '2027-01-01', H: 14, now: T('2026-12-31T15:00:00') });
  assert.deepEqual([jan.lane, jan.cond, jan.end], ['P-56', '2026-12-26', '2027-01-14']);
  assert.ok(inTime(call('NEAR', 'up', { now: T('2027-01-03T23:59:59') }))); assert.ok(!inTime(call('NEAR', 'up', { now: T('2027-01-04T00:00:00') })), 'midnight is already the first day');
  assert.ok(!inTime(call('NEAR', 'up', { now: T('2027-01-05T00:00:00'), made: '2027-01-01T00:00:00Z' })), 'when it was first said does not make a late entry count');
  for (const bad of [{ coin: 'PEPE' }, { side: 'buy' }, { start: '2027-01-05' }, { start: 'soon' }, { H: 30 }, { H: 8 }, { caller: 'me' }, { made: '2028-01-01T00:00:00Z' }, { zone: { lo: 2, hi: 1, from: '2027-01-04', to: '2027-01-05' } }])
    assert.throws(() => callRow({ caller: 'codex', coin: 'NEAR', side: 'up', start: '2027-01-04', H: 7, now: T('2027-01-03T20:00:00'), ...bad }), undefined, JSON.stringify(bad));
});

test('a zone has to open by the day after the call', () => {
  const zone = (from) => ({ lo: 2, hi: 2.15, from, to: '2027-01-08' });
  assert.ok(call('NEAR', 'up', { zone: zone('2027-01-04') })); assert.throws(() => call('NEAR', 'up', { zone: zone('2027-01-05') }), /no later than the day after/);
});

test('both baselines pick the 3 highest chances above 50%, and nothing where there is no forecast', () => {
  assert.deepEqual(topPicks(ROWS, 'claude'), ['SOL', 'XRP', 'ETH']); assert.deepEqual(topPicks(ROWS, 'plain'), ['XLM', 'NEAR', 'BTC']);
  assert.deepEqual(topPicks([issue('BTC', 0.5, 0.5), issue('ETH', 0.4, 0.3)], 'claude'), []);
  assert.deepEqual(topPicks([issue('XRP', 0.6, 0.6), issue('ETH', 0.6, 0.6)], 'claude'), ['ETH', 'XRP'], 'a tie never depends on file order');
});

test('scoring: picks against the average coin, and up or down on the same coins for all three', () => {
  const [w] = windows({ calls: [call('NEAR'), call('XLM'), call('SOL', 'down')], issues: ROWS, settled: DONE });
  assert.ok(w.ended && w.counts); near(w.average, 0.05); near(w.btc, 0.01);
  assert.deepEqual(w.sides.codex.coins, ['NEAR', 'XLM'], 'a down call is not a coin to buy'); near(w.sides.codex.ret, 0.13); near(w.sides.codex.edge, 0.08);
  near(w.sides.claude.ret, 0.01); near(w.sides.plain.ret, 0.09);
  assert.deepEqual(w.leans.map((l) => [l.asset, l.right, l.claude, l.plain]), [['NEAR', true, null, true], ['XLM', true, false, true], ['SOL', true, false, true]]);
  const r = record([w]); assert.deepEqual([r.sides.codex.ahead, r.sides.claude.ahead, r.sides.plain.ahead], [1, 0, 1]);
  assert.deepEqual([r.codex.both, r.codex.ahead, r.codex.calls, r.codex.right, r.codex.paired, r.codex.pairedRight, r.codex.claudeRight, r.codex.plainRight], [1, 1, 3, 3, 2, 2, 0, 2]);
});

test('never counted: a window from before the board, a late call, an unfinished window, a late forecast', () => {
  const old = { ...W, cond: '2026-12-27', start: '2026-12-28', end: '2027-01-03' }, rows = ROWS.map((r) => issue(r.asset, 0.6, 0.6, old));
  const before = windows({ issues: rows, settled: rows.map((r) => settle(r, 0.1)) }); assert.equal(before[0].counts, false); assert.equal(record(before).sides.claude.windows, 0);
  const late = windows({ calls: [call('NEAR', 'up', { now: T('2027-01-06T00:00:00') })], issues: ROWS, settled: DONE }), r = record(late);
  assert.equal(late[0].sides.codex.late, true); assert.deepEqual([r.sides.codex.windows, r.codex.calls, r.sides.claude.windows], [0, 0, 1]);
  const mixed = windows({ calls: [call('XLM'), call('NEAR', 'up', { now: T('2027-01-06T00:00:00') })], issues: ROWS, settled: DONE })[0];
  assert.deepEqual([mixed.sides.codex.coins, mixed.leftOut], [['XLM'], 1], 'a winner cannot be added after the start');
  const open = windows({ issues: ROWS, settled: DONE.slice(1), running: [{ id: ROWS[0].id, ret: Math.log(1.03) }] })[0]; assert.equal(open.ended, false); near(open.average, 0.03);
  assert.equal(windows({ issues: ROWS.map((x) => ({ ...x, timing: 'late' })), settled: DONE }).length, 0);
});

test('a coin that never got a price drops out of both sides of the comparison', () => {
  const [w] = windows({ calls: [call('NEAR'), call('XLM')], issues: ROWS, settled: DONE.map((d) => (d.id.includes('NEAR') ? { id: d.id, status: 'unscored', settled_at: d.settled_at } : d)) });
  assert.ok(w.ended); assert.deepEqual(w.sides.codex.noPrice, ['NEAR']); near(w.sides.codex.ret, 0.1); near(w.average, 0.028);
});

const bars = (xs) => xs.map(([day, c, l, h]) => ({ day, c, l, h }));
const PATH = bars([['2027-01-03', 100, 99, 101], ['2027-01-04', 97, 96, 100], ['2027-01-05', 96, 94, 98], ['2027-01-06', 99, 95.5, 100], ['2027-01-07', 104, 99, 105], ['2027-01-08', 110, 103, 111], ['2027-01-09', 112, 109, 113], ['2027-01-10', 114, 111, 115]]);
test('zones: the touch, and three ways in sold at the same close', () => {
  const z = (lo, hi, from, to) => ({ lo, hi, from, to }), hit = call('NEAR', 'up', { zone: z(93, 95, '2027-01-04', '2027-01-06') }), miss = call('NEAR', 'up', { zone: z(88, 90, '2027-01-04', '2027-01-06') });
  assert.equal(zoneRead(hit.zone, PATH, '2027-01-10'), 'touched 5 Jan'); assert.equal(zoneRead(miss.zone, PATH, '2027-01-10'), 'not reached'); assert.equal(zoneRead(miss.zone, PATH, '2027-01-05'), 'not reached so far'); assert.equal(zoneRead(miss.zone, PATH, '2027-01-03'), 'not open yet');
  const a = waysIn(hit, PATH), b = waysIn(miss, PATH);
  assert.equal(a.hit, true); near(a.atStart, 0.14); near(a.zone, 114 / 95 - 1); near(a.split, (0.14 + 114 / 95 - 1) / 2);
  assert.equal(b.hit, false); assert.equal(b.zone, 0, 'waiting for a dip that never comes earns nothing'); near(b.split, (0.14 + 114 / 99 - 1) / 2, 1e-9);
  near(waysIn(call('NEAR', 'up', { zone: z(100, 130, '2027-01-04', '2027-01-06') }), PATH).zone, 0.14, 1e-9);           // already under the zone: fills at the price, not above it
  assert.equal(waysIn(call('NEAR', 'down', { zone: hit.zone }), PATH), null); assert.equal(waysIn(hit, PATH.slice(0, 5)), null); assert.equal(waysIn(hit, PATH.filter((x) => x.day !== '2027-01-05')), null);
  const seenOnly = { ...hit, logged_at: '2027-01-05T10:00:00.000Z' }; assert.equal(waysIn(seenOnly, PATH).hit, false, 'a dip on or before the day of the call is not a fill');
  const w = windows({ calls: [hit], issues: ROWS, settled: DONE, bars: { NEAR: PATH } }); assert.equal(record(w).codex.zones.hit, 1);
  assert.match(formatBoard({ today: '2027-01-11', fresh: w, open: [], rec: record(w), bars: { NEAR: PATH } }).message, /price zones: reached in 1 of 1\. Mean return buying at the first close \+14\.0%, only in the zone \+20\.0%/);
});

function folder() {
  const root = mkdtempSync(join(tmpdir(), 'picks-')), seasonalDir = join(root, 'seasonal'), dataDir = join(root, 'picks'), callsFile = join(root, 'calls.ndjson'); mkdirSync(seasonalDir);
  const lines = (f, xs) => writeFileSync(f, xs.map((x) => JSON.stringify(x)).join('\n') + '\n');
  lines(join(seasonalDir, 'issues-2027.ndjson'), ROWS); lines(callsFile, [call('NEAR'), call('XLM')]);
  return { root, seasonalDir, dataDir, callsFile, lines, run: (now, post = null) => runBoard({ seasonalDir, dataDir, callsFile, now: T(now), post }), end: () => lines(join(seasonalDir, 'settled-2027-01.ndjson'), DONE), rm: () => rmSync(root, { recursive: true, force: true }) };
}
test('the first version of a call stands, whatever happens to the file', async () => {
  const f = folder();
  try {
    assert.equal((await f.run('2027-01-03T21:00:00')).added.length, 2); assert.equal((await f.run('2027-01-04T01:00:00')).added.length, 0);
    f.lines(f.callsFile, [call('NEAR', 'down')]); const r = await f.run('2027-01-05T01:00:00');
    assert.equal(r.errors.filter((e) => /changed or removed/.test(e)).length, 2); assert.deepEqual(r.windows[0].sides.codex.coins, ['NEAR', 'XLM']);
    f.lines(f.callsFile, [{ ...call('NEAR'), side: 'down' }]); assert.equal(readCalls(f.callsFile).bad, 1, 'an edited line fails its stamp');
    appendFileSync(join(f.seasonalDir, 'issues-2027.ndjson'), JSON.stringify({ ...issue('TRX', 0.6, 0.6), base: { pUp: 0.99 } }) + '\n'); assert.equal((await f.run('2027-01-05T02:00:00')).windows[0].coins, 6, 'an edited forecast is not read');
  } finally { f.rm(); }
});

test('one message when a window ends, tried again after a failure, and no backlog when the phone is off', async () => {
  const f = folder(), got = [];
  try {
    assert.equal((await f.run('2027-01-04T01:00:00', async (m) => got.push(m))).digest, null); f.end();
    assert.equal((await f.run('2027-01-11T00:42:00', async () => { throw new Error('429'); })).sent, false);
    assert.equal((await f.run('2027-01-11T06:42:00', async (m) => got.push(m))).sent, true); assert.equal((await f.run('2027-01-11T12:42:00', async (m) => got.push(m))).digest, null); assert.equal(got.length, 1);
    const m = got[0].message; assert.match(m, /Codex: NEAR, XLM \+13\.0%, 8\.0 points ahead/); assert.match(m, /Claude: SOL, XRP, ETH \+1\.0%, 4\.0 points behind/); assert.match(m, /Codex ahead of Claude in 1 of 1/); assert.match(m, /Too few to judge: 1 shared start date, 20 needed/); assert.match(m, /not a buy or sell call/);
    assert.ok(Buffer.byteLength(m) < 3900); assert.ok(!/[\u2013\u2014;]|NaN|undefined|null/.test(m), m);
  } finally { f.rm(); }
  const g = folder();
  try { g.end(); assert.ok((await g.run('2027-01-11T00:42:00')).digest); assert.equal((await g.run('2027-01-11T06:42:00', async () => { throw new Error('must not send'); })).digest, null); assert.equal(readdirSync(g.dataDir).filter((x) => x.startsWith('readings-')).length, 1); } finally { g.rm(); }
});

test('replay: the same rules on past dates, blind to what comes after', () => {
  let c = 100, a = 7; const rnd = () => (a = (a * 48271) % 2147483647) / 2147483647, days = Array.from({ length: 900 }, (_, i) => { const day = new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10), o = c; c *= Math.exp((rnd() - 0.5) * 0.08); return { day, c, h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99 }; });
  const eight = Object.fromEntries(['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HBAR', 'ARB', 'NEAR'].map((x, i) => [x, days.map((b) => ({ ...b, c: b.c * (1 + i), h: b.h * (1 + i), l: b.l * (1 + i) }))]));
  const ws = replay(eight, { from: '2025-01-01' }); assert.ok(ws.length > 20 && ws.every((w) => w.ended && w.coins === 8)); ws.forEach((w) => near(w.average, w.btc, 1e-4));
  const z = replayZones({ BTC: days }, { from: '2025-01-01' }); assert.ok(z.length > 10 && z.some((x) => x.hit) && z.some((x) => !x.hit)); assert.ok(z.filter((x) => !x.hit).every((x) => x.zone === 0));
  assert.ok(replayZones({ BTC: days }, { from: '2025-01-01', openAfter: 2 }).filter((x) => x.hit).length <= z.filter((x) => x.hit).length);
});

test('recording on, phone muted, and reading only', () => {
  assert.equal(phoneOn('pick-board'), false); assert.ok(MUTED['pick-board']);
  assert.match(read('../trading-bot/deploy/fcs-sim-watch.service'), /^Environment=PICK_BOARD=on$/m); assert.match(read('../trading-bot/deploy/update.sh'), /test-pick-board\.mjs/);
  const src = read('./scripts/sim-watch.mjs'); assert.match(src, /process\.env\.PICK_BOARD === 'on'/); assert.match(src, /phone\('pick-board'/);
  assert.deepEqual([...read('./scripts/pick-board.mjs').matchAll(/^import .* from '(.+)';$/gm)].map((x) => x[1]), ['node:fs', 'node:path', 'node:url', './levels-watch.mjs', './seasonal-watch.mjs', './sim-watch.mjs'], 'no database, bot or weight code');
});

test('the calls on file: Codex, 27 December 2026', () => {
  const { rows, bad } = readCalls(CALLS_FILE), jan = rows.filter((r) => r.lane === 'P-56' && r.cond === '2026-12-26'); assert.equal(bad, 0);
  assert.deepEqual(jan.map((r) => [r.asset, r.side, inTime(r)]), [['XLM', 'up', true], ['HBAR', 'up', true], ['NEAR', 'up', true]]);
  assert.ok(rows.filter((r) => r.lane === 'P-55').every((r) => r.side === 'down' && !inTime(r)), 'found after the window began, so shown and not counted');
  assert.equal(PICKS.since, '2027-01-01'); assert.ok(rows.every((r) => r.source && r.made_at.startsWith('2026-12-27')));
});
