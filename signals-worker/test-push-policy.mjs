// The phone switchboard (push-policy.js): what is muted stays recorded, what is on still sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as policy from './push-policy.js';
import * as mirror from './src/push-policy.js';
import { loadPushedBars, markQuiet, surgeBarKey } from './scripts/live-scan-delivery.mjs';
import { formatDaily } from './scripts/range-watch.mjs';
import * as xlm from './scripts/xlm-watch.mjs';

const { MUTED, ON, FOLLOWED, phone, phoneOn, warningToPhone } = policy;
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('every muted alert has a reason and a real gate in the code, and nothing is both on and off', () => {
  const code = [...readdirSync(new URL('./scripts/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => read(`./scripts/${f}`)), read('./worker.js')].join('\n');
  for (const [kind, why] of Object.entries(MUTED)) {
    assert.ok(why.length > 15, kind);
    assert.match(code, new RegExp(`phone(On)?\\('${kind}'`), `${kind} is listed but nothing reads it`);
    assert.ok(!(kind in ON), kind);
    assert.equal(phoneOn(kind), false);
    assert.equal(phone(kind, () => 1), null);
  }
  const post = () => 1;
  assert.equal(phone('level-touch', post), post);
  assert.equal(phoneOn('something new'), true, 'an alert nobody listed is heard, not lost');
  assert.deepEqual(Object.keys(mirror).sort(), Object.keys(policy).sort());
});

test('volume warnings: held and followed coins always, others only in the strongest class with futures', () => {
  const s = (score, futuresGap) => ({ score, futuresGap });
  assert.ok(warningToPhone({ symbol: 'NEAR', strength: null }));
  assert.ok(warningToPhone({ symbol: 'EDEN', strength: null, held: true }), 'a sell warning on a coin he holds always rings');
  assert.ok(warningToPhone({ symbol: 'EDEN', strength: s(4, -0.01) }));
  assert.ok(warningToPhone({ symbol: 'EDEN', strength: s(5, 0) }));
  for (const strength of [s(3, -0.01), s(4, null), s(4, undefined), s(4, NaN), s(Infinity, 1), s(5, Infinity), null, undefined]) assert.equal(warningToPhone({ symbol: 'EDEN', strength }), false);
});

test('a quiet warning is marked 2: not offered again, never downgrades a sent one, no follow-up', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE surge_signal_log (config_id TEXT, symbol TEXT, cast_at TEXT, dir INTEGER, notified INTEGER NOT NULL DEFAULT 0)');
  const at = '2026-12-21T17:00:00.000Z', item = (symbol) => ({ cfg: { id: 'exhaustion20' }, h: { symbol, features: { at } } });
  for (const [s, n] of [['EDEN', 0], ['NEAR', 1]]) db.prepare('INSERT INTO surge_signal_log VALUES (?,?,?,-1,?)').run('exhaustion20', s, at, n);
  const query = async (_e, sql, p) => (/^\s*SELECT/.test(sql) ? db.prepare(sql).all(...p) : (db.prepare(sql).run(...p), []));
  await markQuiet([item('EDEN'), item('NEAR')], { env: {}, query });
  assert.deepEqual(db.prepare('SELECT symbol, notified FROM surge_signal_log ORDER BY symbol').all().map((r) => [r.symbol, r.notified]), [['EDEN', 2], ['NEAR', 1]]);
  const seen = await loadPushedBars([{ symbol: 'EDEN', features: { at } }], { env: {}, query });
  assert.ok(seen.has(surgeBarKey('EDEN', at)) && seen.has(surgeBarKey('NEAR', at)));
  assert.match(read('./scripts/exhaustion-followup.mjs'), /notified = 1/);
  assert.match(read('./scripts/fuel-shadow.mjs'), /notified IN \(1, 2\)/, 'the squeeze log keeps its whole cohort');
});

test('the five-minute watch still saves its reading when its phone alerts are off', async () => {
  const H = 3600000, S = 300000, t = Date.parse('2026-12-21T00:00Z');
  const load = async (step, end, n) => Array.from({ length: n }, (_, i) => ({ t: end - (n - i) * step, o: .1, c: step === H && (n - i) % 2 === 0 ? .099 : .1, h: .102, l: .098, volume: 200 }));
  for (const loud of [true, false]) {
    let writes; const out = await xlm.run({ clock: () => t + 21000, read: async () => null, write: async (w) => { writes = w; }, load, loud });
    assert.ok(out.push, 'the note is still composed');
    assert.equal(writes.length, loud ? 2 : 1);
    assert.match(writes[0].sql, /INSERT INTO live_quotes/);
  }
});

test('sudden moves: only followed coins ring, every coin keeps its log row, a rerun stays silent', async (t) => {
  const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  const db = new DatabaseSync(':memory:'); db.exec(read('./scripts/schema.sql')); const pushes = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://ntfy.sh/')) { pushes.push({ title: init.headers.Title, body: init.body }); return { ok: true, status: 200 }; }
    const { sql, params } = JSON.parse(init.body), st = db.prepare(sql);
    const rows = /^\s*(SELECT|WITH)/i.test(sql) ? st.all(...(params || [])) : (st.run(...(params || [])), []);
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: rows }] }) };
  };
  const { checkAndNotifySuddenMoves } = await import('./scripts/notify.mjs');
  const env = { NTFY_TOPIC: 't', CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'a', FCS_D1_DATABASE_ID: 'd' }, iso = '2026-12-21T08:15:00.000Z';
  const ins = db.prepare('INSERT INTO asset_price_log (run_at, asset_class, symbol, price) VALUES (?, ?, ?, ?)');
  for (const [s, pct] of Object.entries({ XLM: -12, EDEN: 19, FF: -14 })) for (let h = 7; h >= 0; h--) ins.run(new Date(Date.parse(iso) - h * 3600e3).toISOString(), 'crypto', s, 100 * (1 + (pct / 100) * (7 - h) / 7));
  const go = () => checkAndNotifySuddenMoves(env, iso, undefined, undefined, undefined, undefined, { phoneFor: (s) => FOLLOWED.has(s) });
  assert.equal(await go(), 1);
  assert.equal(pushes.length, 1); assert.match(pushes[0].title, /^XLM: /); assert.doesNotMatch(pushes[0].body, /EDEN|FF /);
  assert.deepEqual(db.prepare("SELECT symbol FROM notification_log WHERE kind = 'suddenmove' ORDER BY symbol").all().map((r) => r.symbol), ['EDEN', 'FF', 'XLM']);
  assert.equal(await go(), 0); assert.equal(pushes.length, 1);
});

test('the daily range note: 24 hours only, short, says what is left out and gives no direction', () => {
  const h = (reliable, lo, hi) => ({ 1: { reliable: true, lo: 1, hi: 2 }, 24: { reliable, lo, hi } });
  const n = formatDaily([{ asset: 'BTC', price: 45162, horizons: h(true, 43472, 46918) }, { asset: 'XLM', price: 0.1112, horizons: h(false, .1, .2) }, { asset: 'SOL', error: 'x' }],
    { 24: { held: 519, total: 616 } }, Date.parse('2026-12-22T12:00:00Z'));
  assert.equal(n.title, 'Ranges to 12:00 UTC tomorrow');
  assert.match(n.message, /BTC 45,162: 43,472 to 46,918\nLeft out, their ranges missed too often lately: XLM\.\nNo range, the price data was not there: SOL\.\nRecord: 519 of 616 held\.\nThis does not say up or down\.$/);
  assert.doesNotMatch(n.message, /1h|4h|undefined|NaN|—/);
  assert.match(formatDaily([{ asset: 'SOL', error: 'x' }], {}, 0).message, /^No coin has a range/);
});
