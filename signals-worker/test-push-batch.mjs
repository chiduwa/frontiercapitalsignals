// One push per run (scripts/push-batch.mjs), and the post-move notifier that
// uses it (scripts/notify.mjs checkAndNotifySuddenMoves), run for real against
// SQLite built from the schema: D1's REST calls are served locally and ntfy is
// intercepted. A single alert must go out exactly as before; several must go
// out as one push; every coin must still get its own dedup state and log row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { combinePushes, NTFY_BODY_LIMIT } from './scripts/push-batch.mjs';

const push = (title, priority = 'high', tags = ['rocket']) => ({ title, message: `${title} full detail`, priority, tags, click: 'https://x/' });

test('one alert goes out exactly as it was written', () => {
  const p = push('AI: post-move spike detected');
  assert.equal(combinePushes([{ symbol: 'AI', line: 'AI +19%', push: p }], { noun: 'Post-move' }), p);
  assert.equal(combinePushes([], { noun: 'x' }), null);
});

test('several alerts become one push: every coin named, the highest priority kept, the footer once', () => {
  const items = ['AI', 'DEXE', 'SAND', 'MANA', 'GALA', 'ZK'].map((s, i) => ({ symbol: s, line: `${s} +1${i}% over 6h`, push: push(`${s} spike`, i === 3 ? 'urgent' : 'high', i === 3 ? ['warning'] : ['rocket']) }));
  const out = combinePushes(items, { noun: 'Post-move', footer: 'Observed after the moves.' });
  assert.equal(out.title, 'Post-move: AI, DEXE, SAND, MANA +2');
  assert.equal(out.priority, 'urgent');
  assert.deepEqual(out.tags, ['rocket', 'warning']);
  for (const it of items) assert.ok(out.message.includes(it.line), it.symbol);
  assert.equal(out.message.split('Observed after the moves.').length, 2);
});

test('a burst too long for one ntfy message keeps every line it can and says how many more', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ symbol: `C${i}`, line: `C${i} ${'x'.repeat(120)}`, push: push(`C${i}`) }));
  const out = combinePushes(items, { noun: 'Post-move', footer: 'f' });
  assert.ok(new TextEncoder().encode(out.message).length < NTFY_BODY_LIMIT);
  assert.match(out.message, /\+\d+ more on the signals page\./);
});

// ---- the notifier itself, end to end ----
function harness() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./scripts/schema.sql', import.meta.url), 'utf8'));
  const pushes = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://ntfy.sh/')) { pushes.push({ title: init.headers.Title, priority: init.headers.Priority, body: init.body }); return { ok: true, status: 200 }; }
    const { sql, params } = JSON.parse(init.body);
    const st = db.prepare(sql);
    const rows = /^\s*(SELECT|WITH)/i.test(sql) ? st.all(...(params || [])) : (st.run(...(params || [])), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  return { db, pushes };
}
const env = { NTFY_TOPIC: 't', CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd' };
function prices(db, nowIso, moves) {
  const ins = db.prepare('INSERT INTO asset_price_log (run_at, asset_class, symbol, price) VALUES (?, ?, ?, ?)');
  const now = Date.parse(nowIso);
  for (const [symbol, pct] of Object.entries(moves)) {
    for (let h = 7; h >= 0; h--) ins.run(new Date(now - h * 3600e3).toISOString(), 'crypto', symbol, 100 * (1 + (pct / 100) * (6 - Math.min(h, 6)) / 6));   // the whole move inside the six hours the alert names
  }
}

test('a build with several movers sends one push and records each coin as before; a rerun sends nothing', async () => {
  const { db, pushes } = harness();
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const nowIso = '2026-10-02T08:15:00.000Z';
  prices(db, nowIso, { AI: 19, DEXE: 11, SAND: -12, QUIET: 1 });
  const sent = await checkAndNotifySuddenMoves(env, nowIso);
  assert.equal(sent, 3);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].title, /^Post-move: /);
  for (const s of ['AI', 'DEXE', 'SAND']) assert.match(pushes[0].body, new RegExp(`^${s} [+-]\\d`, 'm'));
  assert.equal(pushes[0].priority, 'urgent', 'a drop among them keeps its urgent priority');
  const log = db.prepare("SELECT symbol, title, message FROM notification_log WHERE kind = 'suddenmove' ORDER BY symbol").all();
  assert.deepEqual(log.map(r => r.symbol), ['AI', 'DEXE', 'SAND']);
  assert.ok(log.every(r => /Observed after the move: /.test(r.message)), 'each coin keeps its own full message in the log');
  assert.equal(await checkAndNotifySuddenMoves(env, nowIso), 0);
  assert.equal(pushes.length, 1, 'dedup per coin is unchanged');
});

test('a build with one mover sends the same push it always did', async () => {
  const { db, pushes } = harness();
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const nowIso = '2026-10-02T09:15:00.000Z';
  prices(db, nowIso, { ULTIMA: 11, QUIET: 1 });
  assert.equal(await checkAndNotifySuddenMoves(env, nowIso), 1);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].title, /^ULTIMA: /);
  assert.match(pushes[0].body, /^Observed after the move: ULTIMA \(crypto\) changed \+11\.0%/);
});

test('batchPushes partitions UTF-8 lines without losing items or overflowing on singletons', async () => {
  const { batchPushes } = await import('./scripts/push-batch.mjs');
  const items = Array.from({ length: 7 }, (_, i) => ({
    symbol: 'S' + i, line: 'S' + i + '🚀'.repeat(10), push: { ...push('S' + i), message: 'x'.repeat(150) }
  }));
  const opts = { noun: 'Watch', footer: 'é', limit: 89 };
  assert.deepEqual(batchPushes([], opts), []);
  const batches = batchPushes(items, opts);
  assert.deepEqual(batches.flatMap(b => b.items), items);
  assert.deepEqual(batches.map(b => b.items.length), [2, 2, 2, 1]);
  for (const { push, items } of batches) {
    assert.ok(Buffer.byteLength(push.message) <= opts.limit);
    for (const item of items) assert.ok(push.message.includes(item.line));
    assert.doesNotMatch(push.message, /more on/);
  }
  assert.throws(() => batchPushes(items, { limit: 4 }), RangeError);
});

test('the nearest six-hour reading determines detection, headline and ladder, even on a late build', async () => {
  const { db, pushes } = harness();
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const now = Date.parse('2026-10-02T09:00:00Z');
  const ins = db.prepare("INSERT INTO asset_price_log VALUES (?,?,?,?)");
  for (const [sym, points] of Object.entries({
    REAL: [[420, 100], [360, 85], [100, 80], [40, 85]],
    FALSE: [[420, 100], [360, 85], [60, 85], [0, 85]]
  })) for (const [min, price] of points) ins.run(new Date(now - min * 60000).toISOString(), 'crypto', sym, price);
  assert.equal(await checkAndNotifySuddenMoves(env, new Date(now).toISOString()), 1);
  assert.match(pushes[0].title, /^REAL: -15\.0%/);
  assert.match(pushes[0].body, /vs 6h ago: -15\.0%/);
});

test('feed survives a rejected batch, only rejected coins retry, and only while their move holds', async () => {
  const { db, pushes } = harness();
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const now = '2026-10-02T09:00:00.000Z';
  const names = Array.from({ length: 82 }, (_, i) => 'SYM' + String(i).padStart(2, '0'));
  prices(db, now, Object.fromEntries(names.map(s => [s, 18])));
  const serve = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await serve(url, init);
    return String(url).startsWith('https://ntfy.sh/') && pushes.length === 2 ? { ok: false, status: 503 } : res;
  };
  const run = iso => checkAndNotifySuddenMoves(env, iso, 6, 10, 6, 100, { phoneFor: s => s !== names[0] });
  const sent = await run(now);
  assert.ok(pushes.length >= 2);
  assert.ok(pushes.every(p => Buffer.byteLength(p.body) <= NTFY_BODY_LIMIT && !p.body.includes('more on')));
  const retry = names.filter(s => pushes[1].body.includes(s));
  assert.equal(sent, names.length - 1 - retry.length);
  const logs = () => db.prepare("SELECT symbol, sent_at FROM notification_log WHERE kind='suddenmove' ORDER BY symbol").all();
  assert.deepEqual(logs().map(r => r.symbol), names);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_state WHERE kind='suddenmove-phone'").get().n, sent);
  pushes.length = 0;
  const gone = retry.pop();                                  // back where it started an hour later: the old alert would now be untrue
  const later = '2026-10-02T10:00:00.000Z';
  const ins = db.prepare("INSERT INTO asset_price_log VALUES (?, 'crypto', ?, ?)");
  for (const s of names) ins.run(later, s, s === gone ? 100 : 125);
  assert.equal(await run(later), retry.length);
  assert.deepEqual(names.filter(s => pushes.some(p => p.body.includes(s))), retry);
  assert.equal(await run('2026-10-02T10:15:00.000Z'), 0);
  assert.equal(logs().length, names.length);
  assert.ok(logs().every(r => r.sent_at === now));
});

test('market push failure cannot prevent recording coins, including muted ones', async () => {
  const { db } = harness();
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const now = '2026-10-02T09:00:00.000Z';
  prices(db, now, { A: 20, B: 20, C: 20, D: 20, E: 20 });
  const serve = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://ntfy.sh/')) throw Error('offline');
    return serve(url, init);
  };
  const go = () => checkAndNotifySuddenMoves(env, now, 6, 10, 6, 5, { phoneFor: s => s === 'A' });
  assert.equal(await go(), 0);
  const count = () => db.prepare("SELECT COUNT(*) n FROM notification_log WHERE kind='suddenmove'").get().n;
  assert.equal(count(), 5);
  globalThis.fetch = serve;
  assert.equal(await go(), 2);
  assert.equal(count(), 5);
});
