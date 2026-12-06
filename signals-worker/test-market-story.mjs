// Bitcoin's short story (lab E051, L40): close-only headline states, stale inputs dropped, wording, push rules, restart safety.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { weekState, latestDvol, composeStory, storyStep, plainDate, STORY } from './scripts/market-story.mjs';
import { runWatch } from './scripts/positioning-watch.mjs';

const DAY = 86_400_000, HOUR = 3_600_000;
const NOW = Date.parse('2026-12-08T00:14:00Z');            // a Tuesday, 14 minutes after the daily close
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
// Daily series ending with yesterday's close.
function series(closes, now = NOW) {
  const end = Date.parse(`${iso(now)}T00:00:00Z`) - DAY;
  const dates = closes.map((_, i) => iso(end - (closes.length - 1 - i) * DAY));
  return { key: 'BTCUSDT', dates, closes: closes.slice(), lows: closes.map((c) => c * 0.98) };
}
// 240 calm closes with a floor of 90 set at index 150, then a crash through it.
const calm = () => Array.from({ length: 240 }, (_, i) => (i === 150 ? 90 : 100 + 8 * Math.sin(i / 7)));
const crashed = () => [...calm(), 95, 94, 93, 74, 70];

test('weekState: a floor held 20+ closes, broken in a crash, then falling, rebounding (with hysteresis) and reclaimed', () => {
  const f = weekState(series(crashed()));
  assert.equal(f.state, 'falling');
  assert.equal(f.brk.support, 90);
  assert.equal(f.brk.date, series(crashed()).dates[243]);
  assert.equal(f.brk.supportDate, series(crashed()).dates[150]);
  assert.ok(f.crash && Math.abs(f.crash.fall - (1 - 70 / 94)) < 1e-12, 'largest 3-day fall in the last 7 closes');
  assert.equal(f.crashRecent, true);

  const up = weekState(series([...crashed(), 74]));               // +5.7% over the 70 low close
  assert.equal(up.state, 'rebounding');
  // under 5% above the low: no flip either way, the previous state for the same break is kept
  const s72 = series([...crashed(), 72]);
  assert.equal(weekState(s72, { ...f, state: 'falling' }).state, 'falling');
  assert.equal(weekState(s72, { ...up, state: 'rebounding' }).state, 'rebounding');
  assert.equal(weekState(s72, { state: 'rebounding', brk: { date: '1999-01-01' } }).state, 'falling', 'another break: no carry-over');

  const back = weekState(series([...crashed(), 80, 91]));
  assert.equal(back.state, 'reclaimed');
  assert.equal(back.reclaimDate, series([...crashed(), 80, 91]).dates.at(-1));
});

test('weekState: a low set only days before is a slide, not a floor; calm is quiet; short series refused', () => {
  const slide = Array.from({ length: 240 }, (_, i) => 200 - i * 0.5);   // new lows every close: no floor held 20 closes
  const w = weekState(series(slide));
  assert.equal(w.brk, undefined);
  assert.equal(w.state, 'newLows');
  assert.equal(weekState(series(calm())).state, 'quiet');
  assert.equal(weekState(series(calm().slice(0, 150))), null);
});

test('latestDvol: reads only the tail of the month file, skips a cut line, and drops a stale reading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'story-mlog-'));
  try {
    const pad = 'x'.repeat(1000);
    const row = (at, dvol) => JSON.stringify({ run_at: new Date(at).toISOString(), pad, deribit: { BTC: { dvol } } });
    const lines = Array.from({ length: 100 }, (_, i) => row(NOW - (200 - i) * HOUR, 50));
    writeFileSync(join(dir, 'summary-2026-12.ndjson'), [...lines, row(NOW - HOUR, 90.12)].join('\n') + '\n');
    assert.deepEqual(latestDvol(dir, NOW), { dvol: 90.12, at: NOW - HOUR });
    assert.equal(latestDvol(dir, NOW + 3 * HOUR), null, 'over 3 hours old: no options line');
    assert.equal(latestDvol(join(dir, 'missing'), NOW), null);
    // early in a month the newest reading is still in last month's file
    const jan = Date.parse('2027-01-01T01:00:00Z');
    writeFileSync(join(dir, 'summary-2026-12.ndjson'), row(jan - 2 * HOUR, 77) + '\n');
    assert.equal(latestDvol(dir, jan).dvol, 77);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const SNAP = { fall: 0.654, top: 124628.5, topDate: '2025-10-06', days: 425, third: { level: 41542.83, approach: '2026-12-05', touch: '2026-12-05' } };
const SWING = { state: 0, since: '2026-11-12', pivotDate: '2026-09-21', pivot: 86578.7 };

test('composeStory: plain words, one short fact a line, no trading terms, no direction words; missing inputs drop out', () => {
  const daily = series(crashed());
  const H = Date.parse('2026-12-08T00:00:00Z');   // Binance hours close on the hour
  const hourly = [[H - 2 * HOUR, '71', '72', '69.5', '71.5', '0', H - HOUR - 1], [H - HOUR, '71.5', '73', '71', '72.5', '0', H - 1]];
  const c = composeStory({ daily, snap: SNAP, swing: SWING, hourly, dvol: { dvol: 90.12, at: NOW - HOUR }, now: NOW });
  const lines = c.message.split('\n');
  assert.deepEqual(lines, [
    '65% below its record close ($124,629, Oct 6, 2025). Dipped to a third of it ($41,543) on Dec 5 but closed above.',
    'Down 100% from its Sep 21 peak ($86,579), with no 15% bounce since.',   // synthetic closes against a BTC peak: wording only
    'Closed below $90.00 (its lowest close of the previous 6 months) on Dec 6, then fell 26% in 3 days. The Dec 7 close, $70.00, is the lowest since.',
    'Now $72.50 (00:00 UTC), 4% above the Dec 7 low.',
    'After 8 similar crashes in past bear markets: 4 were at or within 1% of the bottom, 4 fell another 14-60%.',
    'Typical daily move now: about 4.7%, up or down.',
    'History, not a forecast.'
  ]);
  assert.equal(c.title, 'Bitcoin: lowest close since falling below $90.00');
  assert.equal(c.key, `bear|0|falling|${daily.dates[243]}|touched`, 'same headline key as before the rewording: no extra push on deploy');
  assert.deepEqual(c.seen, { cycle: undefined, close: '2026-12-07', latest: '2026-12-08T00:00:00.000Z', dvol: new Date(NOW - HOUR).toISOString() });
  for (const txt of [c.title, c.message]) {
    assert.ok(/^[\x20-\x7e\n]*$/.test(txt), 'ASCII only, no em dash');
    assert.doesNotMatch(txt, /\b(will|should|buy|sell|bullish|bearish|expect)\b/i);
    assert.doesNotMatch(txt, /floor|swing|phase|rebound|DVOL|support|capitulat|intraday/i, 'no trading terms');
  }
  assert.ok(Buffer.byteLength(c.title + c.message) < 800);

  // no cycle snapshot, no swing, no hourly, stale options: those lines go, and size falls back to recent closes
  const bare = composeStory({ daily, snap: null, swing: null, hourly: [], dvol: null, now: NOW });
  assert.doesNotMatch(bare.message, /record close|peak|Now \$|bear markets|move now/);
  assert.match(bare.message, /Typical daily move lately: about \d+\.\d%, up or down\./);
  // a closing break vs a dip are distinct in the key and the text
  const below = composeStory({ daily, snap: { ...SNAP, third: { ...SNAP.third, closeBelow: '2026-12-07' } }, swing: SWING, hourly: [], dvol: null, now: NOW });
  assert.match(below.message, /Closed below a third of it \(\$41,543\) on Dec 7\./);
  assert.ok(below.key.endsWith('|closedBelow'));
  const up = composeStory({ daily: series([...crashed(), 74]), snap: SNAP, swing: SWING, now: NOW });
  assert.equal(up.title, 'Bitcoin: up from its low, still under $90.00');
  assert.match(up.message, /Closed below \$90\.00 \(its lowest close of the previous 6 months\) on Dec 5\. Now 6% above the lowest close since \(\$70\.00, Dec 6\), still under \$90\.00\./);
  assert.equal(composeStory({ daily: series([...crashed(), 80, 91]), snap: SNAP, swing: SWING, now: NOW }).title, 'Bitcoin: back above $90.00');
  assert.equal(plainDate('2025-10-06', NOW), 'Oct 6, 2025');
  assert.equal(plainDate('2026-12-05', NOW), 'Dec 5');
});

test('storyStep: first run pushes; the same close is never re-read; a new headline pushes; Monday weekly; at most 2 a day', () => {
  const args = { snap: SNAP, swing: SWING, hourly: [], dvol: null };
  const s1 = storyStep({ ...args, daily: series(crashed()), now: NOW });
  assert.equal(s1.push, 'first');
  // a restart on the same close: nothing composed, nothing pushed, state unchanged
  const again = storyStep({ ...args, prev: s1.story, daily: series(crashed()), now: NOW + HOUR });
  assert.equal(again.push, null); assert.equal(again.card, null); assert.equal(again.story, s1.story);
  // next close, same headline (a Wednesday): composed, not pushed
  const wed = NOW + DAY;
  const same = storyStep({ ...args, prev: s1.story, daily: series([...crashed(), 69], wed), now: wed });
  assert.equal(same.push, null); assert.ok(same.card);
  // next close, rebounding: pushed as a change
  const thu = wed + DAY;
  const changed = storyStep({ ...args, prev: same.story, daily: series([...crashed(), 69, 74], thu), now: thu });
  assert.equal(changed.push, 'changed');
  // Monday with no change: one weekly push
  const mon = Date.parse('2026-12-14T00:14:00Z');
  const weekly = storyStep({ ...args, prev: { ...changed.story, weekly: '2026-12-07' }, daily: series([...crashed(), 69, 74, 75, 75.5, 76, 76], mon), now: mon });
  assert.equal(weekly.push, 'weekly'); assert.equal(weekly.story.weekly, '2026-12-14');
  // the daily cap holds even when the headline changes
  const capped = storyStep({ ...args, prev: { ...same.story, pushDay: iso(thu), pushes: STORY.maxPushesPerDay }, daily: series([...crashed(), 69, 74], thu), now: thu });
  assert.equal(capped.push, null); assert.equal(capped.story.key, changed.story.key, 'the new headline is recorded, so it is not pushed later either');
});

// runWatch with no positioning coins: only the daily checks run, from a fake Binance daily feed.
function fakeFetch(closes, now, calls = []) {
  return async (url) => {
    calls.push(url);
    if (url.includes('interval=1d')) {
      const end = Date.parse(`${iso(now)}T00:00:00Z`) - DAY;
      return closes.map((c, i) => { const t = end - (closes.length - 1 - i) * DAY; return [t, String(c), String(c), String(c * 0.98), String(c), '0', t + DAY - 1, '0']; });
    }
    if (url.includes('premiumIndex') || url.includes('fundingInfo')) return [];
    throw new Error(`unexpected ${url}`);
  };
}

test('runWatch: the story is pushed once per close, recorded, and a failed send is retried from pending, not re-composed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'story-run-')), mlog = mkdtempSync(join(tmpdir(), 'story-mlog-'));
  try {
    const sent = [], calls = [];
    const post = async (n) => { sent.push(n); };
    const base = { dataDir: dir, marketLogDir: mlog, cfg: { coins: {} }, log: () => {}, maCross: false, swing: false, cycle: false, story: true };
    const r1 = await runWatch({ ...base, fetchJson: fakeFetch(crashed(), NOW, calls), post, now: NOW });
    assert.equal(r1.story.push, 'first');
    assert.equal(sent.filter((n) => n.title.startsWith('Bitcoin')).length, 1);
    const ledger = readFileSync(join(dir, 'story-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(ledger.length, 1); assert.equal(ledger[0].sent, true);
    // next hour: no daily fetch for the story, no second push
    const n1 = calls.length;
    const r2 = await runWatch({ ...base, fetchJson: fakeFetch(crashed(), NOW + HOUR, calls), post, now: NOW + HOUR });
    assert.equal(r2.story, null);
    assert.equal(calls.slice(n1).filter((u) => u.includes('interval=1d')).length, 0);
    assert.equal(sent.filter((n) => n.title.startsWith('Bitcoin')).length, 1);

    // a failed send: state saved, the message waits in pending and goes out next hour exactly once
    const dir2 = mkdtempSync(join(tmpdir(), 'story-fail-'));
    let fail = true; const sent2 = [];
    const flaky = async (n) => { if (fail) throw new Error('ntfy down'); sent2.push(n); };
    await runWatch({ ...base, dataDir: dir2, fetchJson: fakeFetch(crashed(), NOW), post: flaky, now: NOW });
    const mem = JSON.parse(readFileSync(join(dir2, 'state.json'), 'utf8'));
    assert.equal(mem.story.pushes, 1);
    assert.equal(mem.pending.filter((p) => p.title.startsWith('Bitcoin')).length, 1);
    fail = false;
    await runWatch({ ...base, dataDir: dir2, fetchJson: fakeFetch(crashed(), NOW + HOUR), post: flaky, now: NOW + HOUR });
    assert.equal(sent2.filter((n) => n.title.startsWith('Bitcoin')).length, 1);
    assert.match(sent2[0].message, /Delayed: first attempt 00:14 UTC failed/);
    rmSync(dir2, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(mlog, { recursive: true, force: true }); }
});
