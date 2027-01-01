// Levels watch: level rules (checked against lab E059 separately, 247 of 247 levels identical), the ladder, and the job's
// card / settle / touch cycle against a simulated Binance market.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { COINS, CFG, ewmaSigma, localExtrema, volumeNodes, nearest, inWindow, namedLevels, reachProb, ladderFor, coinCard,
  formatCard, formatMap, chanceFrom, fmtP, formatTouches, settleLadder, splitMessage, runLevels, shadowLadder, ladderLoss } from './scripts/levels-watch.mjs';
import { evidence } from './scripts/expected-move.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const EV = JSON.parse(readFileSync(join(here, 'scripts', 'levels-evidence.json'), 'utf8'));
const DAY = 86_400_000, HOUR = 3_600_000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function normal(r) { const u = Math.max(r(), 1e-12), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

test('evidence file carries the E059 v2 ladder and 99-point excursion CDFs', () => {
  assert.equal(EV.experiment, 'E059');
  for (const h of ['24h', '7d']) {
    const q = EV.ladder.quantiles[h];
    assert.equal(q.low_cdf.length, 99); assert.equal(q.high_cdf.length, 99);
    for (let i = 1; i < 99; i++) { assert.ok(q.low_cdf[i] >= q.low_cdf[i - 1]); assert.ok(q.high_cdf[i] >= q.high_cdf[i - 1]); }
    assert.equal(q.low['0.5'], q.low_cdf[49]); assert.equal(q.high['0.5'], q.high_cdf[49]);
    assert.ok(q.low['0.2'] < q.low['0.5'] && q.low['0.5'] < 0 && q.high['0.8'] > q.high['0.5'] && q.high['0.5'] > 0);
  }
  assert.ok(Math.abs(EV.ladder.quantiles['24h'].low['0.5'] + 0.6065) < 1e-4);
});

test('ewmaSigma: seeded by the ddof-1 variance of the first 30 returns, then lambda 0.94; skips a missing day', () => {
  const r = rng(2), closes = [100]; for (let i = 0; i < 80; i++) closes.push(closes[i] * Math.exp(0.03 * normal(r)));
  const s = ewmaSigma(closes);
  assert.ok(Number.isNaN(s[29])); assert.ok(s[30] > 0);      // 30 returns exist from day 30
  const ret = closes.map((c, i) => (i ? Math.log(c / closes[i - 1]) : NaN));
  const f = ret.slice(1, 31), m = f.reduce((a, b) => a + b) / 30;
  let v = f.reduce((a, b) => a + (b - m) ** 2, 0) / 29; assert.ok(Math.abs(s[30] - Math.sqrt(v)) < 1e-15);
  for (let i = 31; i <= 80; i++) v = 0.94 * v + 0.06 * ret[i] ** 2;
  assert.ok(Math.abs(s[80] - Math.sqrt(v)) < 1e-15);
  const gap = closes.slice(); gap[50] = NaN; const sg = ewmaSigma(gap);
  assert.equal(sg[50], sg[49]); assert.equal(sg[51], sg[50]);         // both returns touching the gap are skipped
});

test('localExtrema marks 11-day centred lows/highs and nothing near the ends', () => {
  const lows = Array.from({ length: 30 }, (_, i) => 10 + Math.abs(i - 12)), highs = lows.map((x) => x + 1);
  highs[20] = 50;
  const { mins, maxs } = localExtrema(lows, highs);
  assert.deepEqual(mins.map((x, i) => (x ? i : -1)).filter((i) => i >= 0), [12]);
  assert.equal(maxs[20], true); assert.equal(maxs[2], false); assert.equal(mins[27], false);
});

test('volumeNodes finds the heavy price and needs 100 hours', () => {
  assert.deepEqual(volumeNodes([1, 2], [1, 1]), []);
  const tp = [], qv = [];
  for (let i = 0; i < 400; i++) { tp.push(100 * Math.exp(0.1 * Math.sin(i / 7))); qv.push(i % 5 === 0 ? 1 : 1); }
  for (let i = 0; i < 200; i++) { tp.push(103.1); qv.push(5); }
  const nodes = volumeNodes(tp, qv);
  assert.ok(nodes.some((x) => Math.abs(Math.log(x / 103.1)) < Math.log(1.005)), nodes.join(','));
});

test('nearest and inWindow keep levels 0.25 to 3 daily moves away', () => {
  const s = 0.04, ref = 100;
  assert.ok(Number.isNaN(inWindow(99.5, ref, s, 'down')));            // 0.125 moves: too close
  assert.equal(inWindow(95, ref, s, 'down'), 95);
  assert.ok(Number.isNaN(inWindow(80, ref, s, 'down')));              // 5.6 moves: too far
  assert.equal(nearest([90, 95, 97, 99.8, 105], ref, s, 'down'), 97);
  assert.equal(nearest([90, 95, 97, 101, 105, 108], ref, s, 'up'), 105);
});

test('reachProb follows the excursion CDF, 0/1 outside it, 50% at the median', () => {
  const q = EV.ladder.quantiles['24h'];
  assert.ok(Math.abs(reachProb(-q.low['0.5'], 'down', q.low_cdf) - 0.5) < 1e-12);
  assert.ok(Math.abs(reachProb(-q.low['0.2'], 'down', q.low_cdf) - 0.2) < 1e-12);
  assert.ok(Math.abs(reachProb(q.high['0.8'], 'up', q.high_cdf) - 0.2) < 1e-12);
  assert.equal(reachProb(50, 'down', q.low_cdf), 0); assert.equal(reachProb(50, 'up', q.high_cdf), 0);
  assert.equal(reachProb(0.0001, 'down', q.low_cdf), 1);
  assert.ok(reachProb(1, 'down', q.low_cdf) > reachProb(2, 'down', q.low_cdf));
});

test('ladder levels sit at ref x exp(z x sigma) and settle on the day high/low', () => {
  const lad = ladderFor(100, 0.04, EV.ladder.quantiles);
  assert.ok(Math.abs(lad['24h'].buy50 - 100 * Math.exp(EV.ladder.quantiles['24h'].low['0.5'] * 0.04)) < 1e-12);
  assert.ok(lad['24h'].buy20 < lad['24h'].buy50 && lad['24h'].buy50 < 100 && lad['24h'].sell80 > lad['24h'].sell50);
  assert.ok(lad['7d'].buy20 < lad['24h'].buy20);
  assert.ok(Math.abs(lad['24h'].buy05 - 100 * Math.exp(EV.ladder.quantiles['24h'].low_cdf[4] * 0.04)) < 1e-12);       // 1 day in 20
  assert.ok(lad['24h'].buy05 < lad['24h'].buy20 && lad['24h'].sell95 > lad['24h'].sell80);
  assert.deepEqual(settleLadder(lad['24h'], lad['24h'].buy50, 100.1), { b50: true, b20: false, s50: false, s80: false });
});

test('a price named twice is shown once with both names', async () => {
  const { cardLines } = await import('./scripts/levels-watch.mjs');
  const lad = ladderFor(5, 0.04, EV.ladder.quantiles);
  const lines = cardLines({ coin: 'XRP', ref: 5, s: 0.04, ladder: lad, watched: [
    { key: 'WEEK-up', level: 5.2, dist: 0.98, p24: 0.14, p7: 0.53 }, { key: 'SWING-up', level: 5.2, dist: 0.98, p24: 0.14, p7: 0.53 },
    { key: 'DAY-down', level: 4.9, dist: 0.5, p24: 0.52, p7: 0.8 }] });
  assert.ok(lines.includes(' resistance watch: last-wk high = swing high 5.200 (14%/53%)'), lines.join('|'));
  assert.ok(lines.includes(' support watch: yday low 4.900 (52%)'), lines.join('|'));
});

test('splitMessage keeps every line, stays under the limit, numbers the parts', () => {
  const msg = { title: 'T', message: Array.from({ length: 120 }, (_, i) => `line ${i} ` + 'x'.repeat(60)).join('\n') };
  const parts = splitMessage(msg);
  assert.ok(parts.length >= 2);
  for (const p of parts) assert.ok(Buffer.byteLength(p.message) <= 3900);
  assert.equal(parts.map((p) => p.message).join('\n'), msg.message);
  assert.equal(parts[0].title, `T (1/${parts.length})`);
  assert.deepEqual(splitMessage({ title: 'S', message: 'short' }), [{ title: 'S', message: 'short' }]);
});

test('wording never calls a floor, ceiling, bottom or top, or says buy now', () => {
  const t = formatTouches([{ coin: 'BTC', side: 'buy', level: 90, extreme: 89, price: 91, move: -0.03, next: 85 }, { coin: 'XLM', side: 'sell', level: 0.3, extreme: 0.31, price: 0.305, move: 0.05, next: 0.308 }]);
  assert.match(t.message, /^BTC hit 90\.00, its 1-in-5 low for today\. Now 91\.00, day low 89\.00\. Next 85\.00: about 1 in 5 of these days get there\.$/m);
  assert.match(t.message, /^XLM hit 0\.3000, its 1-in-5 high for today\. Now 0\.3050, day high 0\.3100\. That is past 0\.3080, reached 1 day in 20\.$/m);
  assert.match(t.message, /A touch does not mean price turns here/); assert.ok(Buffer.byteLength(t.message) < 320);
  assert.doesNotMatch(t.message, /23\.4 bp|18\.5 bp/);
  assert.equal(t.title, 'Unusual moves: BTC, XLM');
  const c = formatCard([], { since: '2026-12-17', n24: 9, b50: 5, b20: 2, s50: 4, s80: 1, n7: 0, w: {} }, EV, '2026-12-18');
  for (const m of [t.message, c.message]) assert.doesNotMatch(m, /buy now|sell now|bottom is in|top is in|support holds|resistance holds/i);
  assert.match(c.message, /Live record since 2026-12-17: 24h levels reached 5\/9/);
});

// ---- the job against a simulated market -------------------------------------------------------------
const T0 = Date.parse('2025-03-01T00:00:00Z'), T1 = Date.parse('2027-01-15T00:00:00Z');
function market() {
  const lp = {};
  COINS.forEach((c, k) => {
    const r = rng(100 + k), n = (T1 - T0) / HOUR, a = new Float64Array(n + 1); a[0] = Math.log([90000, 3000, 150, 2, 0.3, 30, 0.2, 0.3, 2][k]);
    for (let i = 1; i <= n; i++) a[i] = a[i - 1] + 0.008 * normal(r);
    lp[c] = a;
  });
  const P = (c, t) => Math.exp(lp[c][Math.round((t - T0) / HOUR)]);
  const override = {};                        // coin -> fn(bar) for 5-minute bars
  const hourBar = (c, t) => { const o = P(c, t), cl = P(c, t + HOUR); return [t, o, Math.max(o, cl) * 1.002, Math.min(o, cl) * 0.998, cl, 1, t + HOUR - 1, 1e6 * (1 + ((t / HOUR) % 7))]; };
  const dayBar = (c, t) => { const hs = Array.from({ length: 24 }, (_, i) => hourBar(c, t + i * HOUR)); return [t, hs[0][1], Math.max(...hs.map((x) => x[2])), Math.min(...hs.map((x) => x[3])), hs[23][4], 1, t + DAY - 1, hs.reduce((a, x) => a + x[7], 0)]; };
  const fiveBar = (c, t) => { const h = Math.floor(t / HOUR) * HOUR, f = (t - h) / HOUR, o = P(c, h), cl = P(c, h + HOUR), a = o * (cl / o) ** f, b = o * (cl / o) ** (f + 1 / 12); const bar = [t, a, Math.max(a, b) * 1.0005, Math.min(a, b) * 0.9995, b, 1, t + 300_000 - 1, 1e5]; return override[c] ? override[c](bar) : bar; };
  let now = 0; const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    const u = new URL(url), sym = u.searchParams.get('symbol').replace('USDT', ''), iv = u.searchParams.get('interval'), lim = +u.searchParams.get('limit');
    if (!COINS.includes(sym)) throw new Error('unknown symbol');
    if (iv === '1d') { const last = Math.floor(now / DAY) * DAY; return Array.from({ length: lim }, (_, i) => dayBar(sym, last - (lim - 1 - i) * DAY)); }
    if (iv === '1h') { const end = +u.searchParams.get('endTime'), last = Math.floor(end / HOUR) * HOUR; return Array.from({ length: lim }, (_, i) => hourBar(sym, last - (lim - 1 - i) * HOUR)); }
    if (iv === '5m') { const out = []; for (let t = +u.searchParams.get('startTime'); t <= now && out.length < lim; t += 300_000) out.push(fiveBar(sym, t)); return out; }
    throw new Error('unexpected ' + url);
  };
  return { fetchJson, override, setNow: (t) => { now = t; }, P, dayBar, calls };
}
function poster() {
  const sent = []; let failAt = new Set(), n = 0;
  const post = async (m) => { n++; if (failAt.has(n)) throw new Error('ntfy down'); sent.push(m); };
  return { post, sent, failOn: (...k) => { failAt = new Set(k.map((x) => n + x)); } };
}
const at = (day, hm = '00:08') => Date.parse(`${day}T${hm}:00Z`);

test('job: card once a day, ladders match an independent calculation, touches once per side, record counted once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl-'));
  try {
    const mk = market(), p = poster(), log = () => {};
    const run = (t, extra = {}) => { mk.setNow(t); return runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: t, log, ...extra }); };

    // day 1: the card
    let r = await run(at('2026-12-17'));
    assert.deepEqual(r.errors, []);
    const parts = p.sent.slice(); assert.ok(parts.length >= 1);
    for (const m of parts) assert.ok(Buffer.byteLength(m.message) <= 3900);
    const text = parts.map((m) => m.message).join('\n');
    for (const c of COINS) assert.match(text, new RegExp(`^${c} `, 'm'));
    assert.equal(r.state.cardDay, '2026-12-17'); assert.equal(r.state.history.length, COINS.length);
    // independent check of BTC's 24h ladder: Binance-style 1d bars, sigma from 500 closes
    const days = Array.from({ length: 499 }, (_, i) => mk.dayBar('BTC', Date.parse('2026-12-16T00:00:00Z') - (498 - i) * DAY));   // the 500 fetched include today's open bar
    const sig = ewmaSigma(days.map((x) => x[4])).at(-1), ref = days.at(-1)[4];
    const btc = r.state.cards.BTC;
    assert.equal(btc.ref, ref);
    assert.ok(Math.abs(btc.ladder.buy20 / (ref * Math.exp(EV.ladder.quantiles['24h'].low['0.2'] * sig)) - 1) < 1e-12);
    assert.ok(Math.abs(btc.ladder.sell80 / (ref * Math.exp(EV.ladder.quantiles['24h'].high['0.8'] * sig)) - 1) < 1e-12);
    const cardFile = readdirSync(dir).filter((f) => f.startsWith('cards-')); assert.equal(cardFile.length, 1);

    // same day, later: no second card; no touch while the price is calm
    const before = p.sent.length;
    r = await run(at('2026-12-17', '00:18')); assert.equal(p.sent.length, before);

    // BTC falls through its 1-in-5 level: one push; again later: nothing new
    mk.override.BTC = (b) => (b[0] === at('2026-12-17', '00:15') ? [b[0], b[1], b[2], btc.ladder.buy20 * 0.99, b[4], b[5], b[6], b[7]] : b);
    r = await run(at('2026-12-17', '00:28'));
    assert.equal(p.sent.length, before + 1);
    assert.match(p.sent.at(-1).title, /^BTC back above 1-in-5 low /);
    assert.match(p.sent.at(-1).message, /^BTC hit .*, its 1-in-5 low for today\. Now .* Next .*: about 1 in 5 of these days get there\.$/m);
    r = await run(at('2026-12-17', '00:38')); assert.equal(p.sent.length, before + 1);

    // XLM rises through its level while ntfy is down: not marked, pushed on the next run
    const xlm = r.state.cards.XLM;
    mk.override.XLM = (b) => (b[0] === at('2026-12-17', '00:40') ? [b[0], b[1], xlm.ladder.sell80 * 1.01, b[3], b[4], b[5], b[6], b[7]] : b);
    p.failOn(1);
    r = await run(at('2026-12-17', '00:48')); assert.equal(p.sent.length, before + 1); assert.ok(!r.state.touched.XLM);
    r = await run(at('2026-12-17', '00:58')); assert.equal(p.sent.length, before + 2); assert.match(p.sent.at(-1).title, /^XLM back below 1-in-5 high /);
    const touchLog = readFileSync(join(dir, 'touches-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(touchLog.map((x) => x.pushed), [true, false, true]);
    delete mk.override.BTC; delete mk.override.XLM;

    // day 2: the card push fails, then the retry; the record counts each 24h ladder once
    p.failOn(1);
    r = await run(at('2026-12-18'));
    assert.equal(r.state.record.n24, COINS.length); assert.notEqual(r.state.cardDay, '2026-12-18');
    assert.deepEqual(r.state.touched, {});                                   // yesterday's touches cleared
    const n0 = p.sent.length;
    r = await run(at('2026-12-18', '00:18'));
    assert.ok(p.sent.length > n0); assert.equal(r.state.cardDay, '2026-12-18'); assert.equal(r.state.record.n24, COINS.length);
    // expected counts, from day-1 bars
    const exp = { b50: 0, b20: 0, s50: 0, s80: 0 };
    const day1 = JSON.parse(readFileSync(join(dir, 'cards-2026-12.ndjson'), 'utf8').split('\n')[0]);
    for (const c of day1.cards) {
      const b = mk.dayBar(c.coin, Date.parse('2026-12-17T00:00:00Z')), s = settleLadder(c.ladder['24h'], b[3], b[2]);
      for (const k of Object.keys(exp)) exp[k] += s[k] ? 1 : 0;
    }
    for (const k of Object.keys(exp)) assert.equal(r.state.record[k], exp[k], k);
    assert.match(p.sent.slice(n0).map((m) => m.message).join('\n'), new RegExp(`So far: lows reached ${exp.b20} of ${COINS.length} times, highs ${exp.s80}\\. Expected about 2 each\\.`));

    // days 3..8: the day-1 7-day ladders settle on day 8, once
    for (const d of ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23']) { r = await run(at(d)); assert.equal(r.state.record.n7, 0, d); }
    r = await run(at('2026-12-24')); assert.equal(r.state.record.n7, COINS.length);
    r = await run(at('2026-12-24', '00:18')); assert.equal(r.state.record.n7, COINS.length);
    assert.equal(r.state.record.n24, COINS.length * 7);
    assert.ok(!r.state.history.some((h) => h.issueDay === '2026-12-17'));
    const settled = readFileSync(join(dir, 'settled-2026-12.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(settled.filter((x) => x.horizon === '24h').length, COINS.length * 7);
    assert.equal(new Set(settled.map((x) => `${x.coin}|${x.issueDay}|${x.horizon}`)).size, settled.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the expected move is scored silently beside the live levels, which do not change, and each row is written once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl-sh-'));
  try {
    const mk = market(), p = poster(), run = (t) => { mk.setNow(t); return runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: t, log: () => {} }); };
    let r = await run(at('2026-12-17'));
    const t0 = Date.parse('2026-12-17T00:00:00Z'), r2 = Array.from({ length: 720 }, (_, k) => Math.log(mk.P('BTC', t0 - k * HOUR) / mk.P('BTC', t0 - (k + 1) * HOUR)) ** 2);
    const mean = (n) => r2.slice(0, n).reduce((a, b) => a + b) / n, move = Math.sqrt(8 * (mean(24) + mean(168) + mean(720))), H = evidence().horizons['24'], ref = mk.P('BTC', t0);
    const h = r.state.history.find((x) => x.coin === 'BTC');
    assert.equal(h.ref, ref);
    assert.ok(Math.abs(h.shadow.buy20 / (ref * Math.exp(-H.low_cdf[79] * move)) - 1) < 1e-12); assert.ok(Math.abs(h.shadow.sell50 / (ref * Math.exp(H.high_cdf[49] * move)) - 1) < 1e-12);
    assert.deepEqual(r.state.cards.BTC.ladder, h.ladder['24h']);                                // touches use the live levels
    const text = p.sent.map((m) => m.message).join('\n');
    assert.match(text, /^BTC [\d,]+: [\d,]+ to [\d,]+$/m); assert.doesNotMatch(text, /shadow|expected move|E064/i);
    assert.ok(JSON.parse(readFileSync(join(dir, 'cards-2026-12.ndjson'), 'utf8').split('\n')[0]).cards.every((c) => c.shadow.buy50 < c.ref));   // on file before the day is known

    // the run on the 18th stops after writing its rows, before saving: the state is rolled back and a half line is left behind
    const before = readFileSync(join(dir, 'state.json'), 'utf8'); await run(at('2026-12-18'));
    writeFileSync(join(dir, 'state.json'), before); appendFileSync(join(dir, 'shadow24-2026-12.ndjson'), '{"coin":"BT');
    r = await run(at('2026-12-18', '00:18'));
    const rows = (f) => readFileSync(join(dir, f), 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
    assert.equal(rows('settled-2026-12.ndjson').length, COINS.length); assert.equal(r.state.record.n24, COINS.length);
    const sh = rows('shadow24-2026-12.ndjson'); assert.equal(sh.length, COINS.length);
    const b = mk.dayBar('BTC', t0), x = sh.find((y) => y.coin === 'BTC');
    assert.deepEqual([x.low, x.high], [b[3], b[2]]); assert.deepEqual(x.hits.shadow, settleLadder(x.shadow, b[3], b[2]));
    assert.ok(Math.abs(x.loss.live - ladderLoss(x.live, x.ref, b[3], b[2])) < 1e-15 && x.loss.shadow > 0);
    r = await run(at('2026-12-19')); assert.equal(rows('shadow24-2026-12.ndjson').length, 2 * COINS.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ladderLoss is the pinball loss of the four levels; no shadow when the history is short or broken', () => {
  const l = { buy50: 98, buy20: 95, sell50: 102, sell80: 106 }, ln = Math.log, pin = (y, f, q) => Math.max(q * (y - f), (q - 1) * (y - f));
  const want = (pin(ln(100 / 97), ln(100 / 98), 0.5) + pin(ln(100 / 97), ln(100 / 95), 0.8) + pin(0, ln(1.02), 0.5) + pin(0, ln(1.06), 0.8)) / 4;
  assert.ok(Math.abs(ladderLoss(l, 100, 97, 99.5) - want) < 1e-15);
  assert.equal(shadowLadder(100, Array.from({ length: 300 }, () => ({ c: 100 }))), null); assert.equal(shadowLadder(100, null), null);
});

test('job: a card split in parts resends only the part that failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl2-'));
  try {
    const mk = market(), p = poster();
    mk.setNow(at('2026-12-17'));
    p.failOn(2);
    // the long card is ~3 KB (one message); a 1,200-byte limit forces 3+ parts so the resend path is exercised
    let r = await runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: at('2026-12-17'), log: () => {}, cardLimit: 1200, style: 'full' });
    const total = Number(p.sent[0].title.match(/\/(\d+)\)$/)[1]);
    assert.ok(total >= 3, `parts ${total}`);
    const frozen = r.state.pending.parts;
    const callsBeforeRetry = mk.calls.length;
    assert.equal(p.sent.length, 1); assert.notEqual(r.state.cardDay, '2026-12-17');
    mk.setNow(at('2026-12-17', '00:18'));
    r = await runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: at('2026-12-17', '00:18'), log: () => {}, cardLimit: 1200, style: 'full' });
    assert.deepEqual(p.sent, frozen);
    assert.ok(mk.calls.slice(callsBeforeRetry).every((u) => u.includes('interval=5m')));
    assert.equal(p.sent.length, total); assert.deepEqual(p.sent.map((m) => m.title), Array.from({ length: total }, (_, i) => `Price levels 2026-12-17 (${i + 1}/${total})`));
    assert.equal(r.state.cardDay, '2026-12-17');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('job: one short daily message with the setups in it; a setups problem never holds it back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl-set-'));
  try {
    const mk = market(), p = poster(); let asked = 0, chance;
    const rows = [{ coin: 'DOGE', stage: 'complete', isNew: true }, { coin: 'BTC', stage: 'early', isNew: false }];
    const setups = async ({ chanceFrom: f }) => { asked++; chance = f(Array.from({ length: 200 }, (_, i) => 100 * Math.exp(0.02 * Math.sin(i * 1.7)))); return { lines: ['BTC early. Low confirmed at 111 (5%).'], rows, reads: [{ coin: 'BTC' }], missing: ['ZEC'], record: {} }; };
    const run = (t, extra = {}) => { mk.setNow(t); return runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: t, log: () => {}, setups, ...extra }); };
    await run(at('2026-12-17'), { post: null });
    assert.deepEqual(readdirSync(dir), []);                                             // a dry run writes nothing
    asked = 0; p.failOn(1);
    let r = await run(at('2026-12-17')); assert.equal(p.sent.length, 0); assert.notEqual(r.state.cardDay, '2026-12-17');
    r = await run(at('2026-12-17', '00:18')); assert.equal(p.sent.length, 1); assert.equal(asked, 1);      // the same message again, not a new read
    const m = p.sent[0];
    assert.equal(m.title, "Today's map Dec 17: DOGE complete");
    const btc = r.state.cards.BTC;
    assert.ok(m.message.includes(`BTC ${fmtP(btc.ref)}: ${fmtP(btc.ladder.buy20)} to ${fmtP(btc.ladder.sell80)}`));                 // the card's own levels, unchanged
    assert.deepEqual(m.message.split('\n').slice(2, 4).map((x) => x.split(' ')[0]), ['XLM', 'NEAR']);
    assert.match(m.message, /SETUPS\n% = chance price trades there today, not that it closes there\.\nBTC early\. Low confirmed at 111 \(5%\)\.\nNo reading for ZEC\./);
    assert.match(m.message, /STAGES\nShape: .*\nEarly: .*\nLow confirmed: .*\nComplete: .*\nTight base: .*\nEnds: .*\nOnly the 00:00 UTC close counts\. A setup is a map, not a forecast\.$/);
    assert.ok(Buffer.byteLength(m.message) < 1500, String(Buffer.byteLength(m.message)));
    assert.ok(chance(100.5) > chance(103) && chance(103) > chance(106) && chance(97) > 0 && chance(97) < 1);                       // the card's own method, both sides
    assert.equal(readFileSync(join(dir, 'setups-2026-12.ndjson'), 'utf8').trim().split('\n').length, 1);
    const rec = JSON.parse(readFileSync(join(dir, 'cards-2026-12.ndjson'), 'utf8').trim()); assert.ok(rec.cards[0].ladder['7d'].buy50 > 0 && Array.isArray(rec.cards[0].watched));   // still recorded in full
    // day 2: the setups step throws, the message goes out without it and carries the record
    r = await run(at('2026-12-18'), { setups: async () => { throw new Error('boom'); } });
    assert.equal(r.state.cardDay, '2026-12-18'); assert.deepEqual(r.errors, []); assert.equal(p.sent.at(-1).title, "Today's map Dec 18");
    assert.match(p.sent.at(-1).message, /So far: lows reached \d of 9 times, highs \d\. Expected about 2 each\./); assert.doesNotMatch(p.sent.at(-1).message, /SETUPS|STAGES/);
    // a record that cannot be written costs neither the message nor its setups; the read starts beside the cards, not after them
    const { mkdirSync } = await import('node:fs'), dir2 = mkdtempSync(join(tmpdir(), 'lvl-set2-')); mkdirSync(join(dir2, 'setups-2026-12.ndjson'));
    let callsBefore = null; const calls0 = mk.calls.length; mk.setNow(at('2026-12-18'));
    await runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir2, evidence: EV, now: at('2026-12-18'), log: () => {}, setups: async (o) => { callsBefore = mk.calls.length - calls0; return setups(o); } });
    assert.match(p.sent.at(-1).message, /SETUPS\n.*\nBTC early/); assert.ok(callsBefore <= 1, String(callsBefore)); rmSync(dir2, { recursive: true, force: true });
    // damaged setups are left out; prices and touches still run
    const dir3 = mkdtempSync(join(tmpdir(), 'lvl-set3-'));
    for (const bad of [{}, { lines: ['x'], rows: [null], reads: [1] }]) {
      mk.setNow(at('2026-12-18')); const q = await runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: mkdtempSync(join(dir3, 'x')), evidence: EV, now: at('2026-12-18'), log: () => {}, setups: async () => bad });
      assert.equal(q.state.cardDay, '2026-12-18'); assert.deepEqual(q.errors, []); assert.match(p.sent.at(-1).message, /^XLM /m); assert.doesNotMatch(p.sent.at(-1).message, /SETUPS/);
    }
    rmSync(dir3, { recursive: true, force: true });
    // the long version is one switch away
    const n = p.sent.length; await run(at('2026-12-19'), { style: 'full' });
    assert.equal(p.sent[n].title, 'Price levels 2026-12-19'); assert.match(p.sent.at(-1).title, /^Setups Dec 19/); assert.equal(p.sent.at(-1).priority, 'low'); assert.doesNotMatch(p.sent.at(-1).message, /LOW AND HIGH/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('map: names at most three stage changes in the title and says when nothing is building', () => {
  const rows = ['A', 'B', 'C', 'D', 'E'].map((coin) => ({ coin, stage: 'early', isNew: true }));
  assert.equal(formatMap([], { day: '2026-01-05', setups: { rows, lines: ['x'], reads: [1], missing: [] } }).title, "Today's map Jan 5: A early, B early, C early +2");
  assert.match(formatMap([], { day: '2026-01-05', setups: { rows: [], lines: [], reads: [1], missing: [] } }).message, /None building\./);
  assert.match(formatMap([], { day: '2026-01-05', setups: { rows: [], lines: [], reads: [], missing: ['BTC'] } }).message, /No reading today\./);
  assert.ok(Number.isNaN(chanceFrom([1, 2, 3], EV)(2)));
});

test('job: a coin whose bars stop before the close is left out, not carded on stale data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl3-'));
  try {
    const mk = market(), p = poster();
    const fetchJson = async (url) => { const k = await mk.fetchJson(url); return url.includes('symbol=HBAR') && url.includes('interval=1d') ? k.slice(0, -2) : k; };
    mk.setNow(at('2026-12-17'));
    const r = await runLevels({ fetchJson, post: p.post, dataDir: dir, evidence: EV, now: at('2026-12-17'), log: () => {} });
    assert.equal(r.errors.length, 1); assert.match(r.errors[0], /HBAR: daily bars not up to the close/);
    assert.match(p.sent.map((m) => m.message).join(' '), /Waiting for data on HBAR/);
    const retryTime = at('2026-12-17', '00:18');
    mk.setNow(retryTime);
    const retry = await runLevels({ fetchJson: mk.fetchJson, post: p.post, dataDir: dir, evidence: EV, now: retryTime });
    assert.ok(retry.state.cards.HBAR);
    assert.equal(retry.state.history.length, COINS.length);
    assert.match(p.sent.at(-1).title, /update/);
    assert.match(p.sent.at(-1).message, /^HBAR /m);
    assert.doesNotMatch(p.sent.at(-1).message, /^BTC /m);
    assert.ok(!('HBAR' in r.state.cards)); assert.equal(Object.keys(r.state.cards).length, COINS.length - 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('coinCard gives every watched level a 24h and 7d chance, and only levels inside 0.25-3 daily moves', () => {
  const mk = market(); const t = Date.parse('2026-12-16T00:00:00Z');
  const daily = Array.from({ length: 500 }, (_, i) => mk.dayBar('SOL', t - (499 - i) * DAY)).map((x) => ({ t: x[0], h: x[2], l: x[3], c: x[4] }));
  const hourly = []; for (let h = t + DAY - CFG.volumeHours * HOUR; h < t + DAY; h += HOUR) { const o = mk.P('SOL', h), c = mk.P('SOL', h + HOUR); hourly.push({ t: h, h: Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, qv: 1e6 }); }
  const card = coinCard('SOL', daily, hourly, EV);
  assert.equal(card.issueDay, '2026-12-17');
  assert.ok(card.watched.length > 0);
  for (const w of card.watched) {
    assert.ok(w.dist >= 0.25 - 1e-12 && w.dist <= 3 + 1e-12, `${w.key} ${w.dist}`);
    assert.ok(w.p24 >= 0 && w.p24 <= 1 && w.p7 >= w.p24 - 1e-12, `${w.key} ${w.p24} ${w.p7}`);
  }
  assert.equal(namedLevels(daily, hourly).levels['DAY-down'], inWindow(daily.at(-1).l, card.ref, card.s, 'down'));
});

test('stale and future bars cannot trigger, active bar can, dry runs do not consume alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lvl-time-'));
  try {
    const mk = market(), p = poster(), now = at('2026-12-17', '00:18');
    mk.setNow(now);
    const opts = { dataDir: dir, now, evidence: EV, fetchJson: mk.fetchJson, post: p.post };
    const dry = await runLevels({ ...opts, post: null });
    assert.deepEqual(readdirSync(dir), []);
    const { ladder, watched } = dry.state.cards.BTC;
    assert.ok(watched.length);
    mk.override.BTC = (b) => { b[3] = ladder.buy20 * 0.99; return b; };
    const stale = await runLevels({ ...opts, fetchJson: async (url) => {
      const bars = await mk.fetchJson(url);
      return url.includes('BTCUSDT&interval=5m') ? bars.slice(0, -1) : bars;
    } });
    assert.match(stale.errors.join(), /BTC 5m: stale/);
    assert.equal(stale.state.touched.BTC, undefined);
    mk.override.BTC = (b) => {
      if (b[0] === at('2026-12-17', '00:15')) b[3] = ladder.buy20;
      return b;
    };
    const current = await runLevels({ ...opts, fetchJson: async (url) => {
      const bars = await mk.fetchJson(url);
      if (url.includes('BTCUSDT&interval=5m')) bars.push([at('2026-12-17','00:20'),1,ladder.sell80 * 2,1,1]);
      return bars;
    } });
    assert.deepEqual(current.errors, []);
    assert.ok(current.state.touched.BTC.buy);
    assert.equal(current.state.touched.BTC.sell, undefined);
    assert.match(p.sent.at(-1).message, /^BTC hit .*, its 1-in-5 low for today\. Now .* Next .*: about 1 in 5 of these days get there\.$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('single-touch titles distinguish trades beyond the level from returns inside it', () => {
  const title = (side, price) => formatTouches([{ coin: 'SOL', side, price, level: 100, extreme: price }]).title;
  assert.equal(title('buy', 99), 'SOL below 1-in-5 low 100.0');
  assert.equal(title('buy', 101), 'SOL back above 1-in-5 low 100.0');
  assert.equal(title('sell', 101), 'SOL above 1-in-5 high 100.0');
  assert.equal(title('sell', 99), 'SOL back below 1-in-5 high 100.0');
  assert.equal(title('sell', 100), 'SOL at 1-in-5 high 100.0');
});

// Include the optional monitor in the existing host release gate.
import './test-alert-peers.mjs';
import './test-reversal-watch.mjs';
