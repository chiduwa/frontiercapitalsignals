// Event watch: announcement parsing (real titles), Upbit tables, push selection, wording, and the read-to-ledger-to-push
// path with seeding, staleness, retries and health notes, without network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyBinance, classifyUpbitNotice, parseUpbitTable, upbitStartMs, selectPushes, formatEvent, runWatch, HISTORY, TRACKED } from './scripts/event-watch.mjs';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.parse('2026-12-05T07:00:20Z');

test('Binance titles: perps, listings, tags, delistings (real titles)', () => {
  assert.deepEqual(classifyBinance('Binance Futures Will Launch USDⓈ-Margined CTUSDT Perpetual Contract (2026-10-01)', 48), { kind: 'binance_perp', coins: ['CT'], preMarket: false });
  assert.deepEqual(classifyBinance('Binance Futures Will Launch USDⓈ-Margined PREDICTUSDT Perpetual Contract Pre-Market Trading (2026-10-25)', 48), { kind: 'binance_perp', coins: ['PREDICT'], preMarket: true });
  assert.equal(classifyBinance('Binance Futures Will Launch Multiple TradFi USDⓈ-Margined Perpetual Contracts (2026-12-03)', 48), null);
  assert.equal(classifyBinance('Binance Futures Will Launch OURAUSDT USDⓈ-Margined Perpetual Contract Pre-IPO Trading (2026-09-23)', 48), null);
  assert.equal(classifyBinance('Binance Futures Will Launch USDⓈ-Margined HYPEUSDC and TRXUSDC Perpetual Contracts (2026-11-16)', 48), null);   // USDC pairs of existing perps
  assert.deepEqual(classifyBinance('Binance Futures Will Launch USDⓈ-Margined AAAUSDT and BBBUSDT Perpetual Contracts (2026-12-06)', 48).coins, ['AAA', 'BBB']);
  assert.deepEqual(classifyBinance('Binance Will List Monad (MON) with Seed Tag Applied', 48), { kind: 'binance_listing', coins: ['MON'] });
  assert.equal(classifyBinance('Binance Will Add Monad (MON) on Earn, Buy Crypto, Convert, VIP Loan & Margin', 48), null);
  assert.equal(classifyBinance('Binance Exchange Adds New bStocks Trading Pair on Binance Spot/Convert and Extends Zero Maker Fee Promotion - 2026-11-30', 48), null);
  assert.deepEqual(classifyBinance('Binance Will Extend the Monitoring Tag to Include BANK, INIT, MITO, ONE, THE & ZIL, Remove the Seed Tag for MORPHO & HYPE on 2026-11-20', 49),
    { kind: 'binance_tag', coins: ['BANK', 'INIT', 'MITO', 'ONE', 'THE', 'ZIL'] });
  assert.deepEqual(classifyBinance('Binance Will Extend the Monitoring Tag to Include ACT, BLUR, PIVX & QKC on 2026-06-18', 161).coins, ['ACT', 'BLUR', 'PIVX', 'QKC']);
  assert.equal(classifyBinance('Binance Will Remove the Monitoring Tag for XYZ on 2026-12-01', 49), null);
  assert.deepEqual(classifyBinance('Binance Will Delist EPIC, QUICK on 2026-10-28', 161), { kind: 'binance_delist', coins: ['EPIC', 'QUICK'] });
  assert.deepEqual(classifyBinance('Binance Will Delist USDP on 2026-09-24', 161).coins, []);   // stablecoin: no coin to report
  assert.equal(classifyBinance('Notice of Removal of Spot Trading Pairs - 2026-11-20', 161), null);
  assert.equal(classifyBinance('Binance Will Delist EPIC on 2026-10-28', 49), null);   // delistings only from their catalog
});

test('Upbit notices: titles, table, start time', () => {
  assert.deepEqual(classifyUpbitNotice('밈코인(MEME2) 신규 거래지원 안내 (KRW, USDT 마켓)'), { kind: 'upbit_notice_listing', coins: ['MEME2'], krwInTitle: true });
  assert.deepEqual(classifyUpbitNotice('로켓풀(RPL), 아큐라스트(ACU), 디브릿지(DBR), 오로치네트워크(ON) 신규 거래지원 안내').coins, ['ACU', 'DBR', 'ON', 'RPL']);
  assert.equal(classifyUpbitNotice('해달프로토콜(HAEDAL) KRW 마켓 디지털 자산 추가').kind, 'upbit_notice_listing');
  assert.deepEqual(classifyUpbitNotice('에이프코인(APE) 거래 유의 종목 지정 안내'), { kind: 'upbit_notice_warning', coins: ['APE'] });
  assert.equal(classifyUpbitNotice('이니시아(INIT) 거래 유의 종목 지정 기간 연장 안내'), null);
  assert.equal(classifyUpbitNotice('에이프코인(APE) 유의 촉구 안내'), null);
  assert.equal(classifyUpbitNotice('만트라(MANTRA) 거래지원 종료 안내 (12/14 15:00)').kind, 'upbit_notice_delist');
  const body = '<table>\r\n<tbody>\r\n  <tr>\r\n    <td>리추얼(RITUAL)</td>\r\n    <td>KRW, BTC, USDT</td>\r\n    <td>Ritual Chain</td>\r\n    <td>공지 게시 시점으로부터 2시간 이내</td>\r\n    <td>12월 2일 16시 예정</td>\r\n  </tr>\r\n</tbody>\r\n<tbody>\r\n  <tr>\r\n    <td>스페이스앤드타임(SXT)</td>\r\n    <td>BTC, USDT</td>\r\n    <td>Ethereum</td>\r\n    <td>공지 게시 시점으로부터 2시간 이내</td>\r\n    <td>12월 2일 15시 30분 예정</td>\r\n  </tr>\r\n</tbody></table>';
  const rows = parseUpbitTable(body);
  assert.deepEqual(rows.map((r) => [r.coin, r.markets.join('/')]), [['RITUAL', 'KRW/BTC/USDT'], ['SXT', 'BTC/USDT']]);
  const ref = Date.parse('2026-12-02T04:33:43Z');
  assert.equal(new Date(upbitStartMs(rows[0].start, ref)).toISOString(), '2026-12-02T07:00:00.000Z');   // 16:00 KST
  assert.equal(new Date(upbitStartMs(rows[1].start, ref)).toISOString(), '2026-12-02T06:30:00.000Z');
  assert.equal(new Date(upbitStartMs('1월 3일 9시 예정', Date.parse('2026-12-30T00:00:00Z'))).toISOString(), '2027-01-03T00:00:00.000Z');
  assert.equal(upbitStartMs('', ref), null);
});

test('push selection: every coin for listings and perps, watched coins for warnings', () => {
  const watched = new Set([...TRACKED, 'MITO']);
  const ev = [
    { kind: 'binance_perp', coins: ['CT'] },
    { kind: 'binance_tag', coins: ['BANK', 'MITO'] },
    { kind: 'binance_tag', coins: ['BANK'] },
    { kind: 'binance_delist', coins: ['XLM', 'FOO'] },
    { kind: 'upbit_krw', coins: ['RITUAL'] },
    { kind: 'upbit_other', coins: ['SXT'] },
    { kind: 'binance_listing', coins: ['MON'], stale: true }
  ];
  const p = selectPushes(ev, watched);
  assert.deepEqual(p.map((e) => e.kind), ['binance_perp', 'binance_tag', 'binance_delist', 'upbit_krw']);
  assert.deepEqual(p[1].push_coins, ['MITO']);
  assert.deepEqual(p[2].push_coins, ['XLM']);
});

test('wording: history attached, no direction words', () => {
  const ctx = { CT: { spot: true, perp: false, price: 0.5, ch1h: 0.01, ch24h: 0.12, ch7d: 0.4 }, BTC: { spot: true, perp: true, price: 45000, ch7d: -0.1 } };
  const perp = formatEvent({ kind: 'binance_perp', coins: ['CT'], title: 'Binance Futures Will Launch USDⓈ-Margined CTUSDT Perpetual Contract (2026-10-01)', release_ms: T0 - 2 * MIN, url: 'https://x' }, ctx, T0);
  assert.equal(perp.title, 'Binance perp: CT');
  assert.equal(perp.priority, 4);
  assert.match(perp.message, /CT: Binance spot 0.5 \(1h \+1.0%, 24h \+12.0%, 7d \+40.0%\); Binance perp no\./);
  assert.match(perp.message, /BTC 7d -10.0%/);
  assert.ok(perp.message.includes(HISTORY.perp) && perp.message.includes(HISTORY.footer));
  assert.match(perp.message, /Posted 12-05 06:58 UTC \(2 min ago\)/);
  const pre = formatEvent({ kind: 'binance_perp', coins: ['NEW'], title: 't', preMarket: true }, { NEW: { spot: false, perp: false } }, T0);
  assert.ok(pre.message.includes(HISTORY.perp_new) && !pre.message.includes(HISTORY.perp));
  const up = formatEvent({ kind: 'upbit_notice_listing', coins: ['RITUAL', 'SXT'], release_ms: T0 - MIN,
    rows: [{ coin: 'RITUAL', markets: ['KRW', 'BTC', 'USDT'], start_ms: T0 + HOUR }, { coin: 'SXT', markets: ['BTC', 'USDT'], start_ms: T0 }] }, { RITUAL: { spot: false, perp: true } }, T0);
  assert.equal(up.title, 'Upbit KRW listing notice: RITUAL');
  assert.equal(up.priority, 5);
  assert.match(up.message, /RITUAL: Upbit KRW\/BTC\/USDT markets, trading opens 12-05 08:00 UTC\./);
  assert.match(up.message, /RITUAL: not on Binance spot; Binance perp yes\./);
  assert.ok(!/SXT/.test(up.message));
  const open = formatEvent({ kind: 'upbit_krw', coins: ['HAEDAL'], prior: { HAEDAL: ['BTC', 'USDT'] } }, {}, T0);
  assert.match(open.message, /KRW-HAEDAL is now listed on Upbit \(already traded there in BTC\/USDT\)/);
  assert.ok(open.message.includes(HISTORY.upbit_late));
  for (const n of [perp, pre, up, open]) assert.ok(!/\b(will rise|will fall|buy now|sell now|moon|pump coming)\b/i.test(n.message), n.message);
});

// ---------- end-to-end with a fake network ----------
const art = (code, title, release) => ({ code, title, releaseDate: release, type: 1 });
function fakeNet(state) {
  return async (url) => {
    state.calls.push(url);
    if (state.down?.some((d) => url.includes(d))) throw new Error('HTTP 503');
    let m = url.match(/catalogId=(\d+)/);
    if (m) return { data: { catalogs: [{ catalogId: +m[1], articles: state.cms[m[1]] || [] }] } };
    if (url.includes('api.upbit.com/v1/market/all')) return state.markets;
    if (url.includes('api-manager.upbit.com/api/v1/announcements?')) return { data: { notices: state.notices } };
    m = url.match(/announcements\/(\d+)$/);
    if (m) return { data: { body: state.bodies[m[1]] } };
    m = url.match(/ticker\?symbol=([A-Z0-9]+)USDT&windowSize=(\w+)/);
    if (m) return state.spot.includes(m[1]) ? { symbol: `${m[1]}USDT`, lastPrice: '1.5', priceChangePercent: m[2] === '1h' ? '2.5' : '10' } : null;
    m = url.match(/premiumIndex\?symbol=([A-Z0-9]+)/);
    if (m) return state.perps.includes(m[1].replace(/USDT$/, '')) ? { symbol: m[1] } : null;
    throw new Error(`unexpected ${url}`);
  };
}
const mkt = (market, warning = false) => ({ market, market_event: { warning, caution: {} } });
const baseMarkets = () => [mkt('KRW-BTC'), mkt('KRW-XLM'), mkt('BTC-HAEDAL'), mkt('USDT-HAEDAL'), ...Array.from({ length: 40 }, (_, i) => mkt(`KRW-C${i}`))];

test('end to end: seed silently, push new events once, skip stale, log everything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-watch-'));
  try {
    const st = { calls: [], cms: { 48: [art('a1', 'Binance Will List Monad (MON) with Seed Tag Applied', T0 - DAY)], 49: [], 161: [] }, markets: baseMarkets(), notices: [], bodies: {}, spot: ['BTC', 'CT', 'XLM'], perps: ['BTC', 'XLM'] };
    const sent = [];
    const post = async (n) => { sent.push(n); };
    const logs = [];
    const run = (now, extra = {}) => runWatch({ fetchJson: fakeNet(st), post, dataDir: dir, now, log: (s) => logs.push(s), ...extra });

    let r = await run(T0);
    assert.equal(r.events.length, 0); assert.equal(sent.length, 0);   // seeding

    // a minute later: a new perp, a new KRW market, a warning on XLM (tracked) and one on an untracked coin
    st.cms[48] = [art('p1', 'Binance Futures Will Launch USDⓈ-Margined CTUSDT Perpetual Contract (2026-12-06)', T0 + 30_000), ...st.cms[48]];
    st.markets = [...baseMarkets(), mkt('KRW-HAEDAL'), mkt('KRW-RITUAL'), mkt('KRW-FDUSD')].map((m) => (m.market === 'KRW-XLM' || m.market === 'KRW-C1' ? mkt(m.market, true) : m));
    r = await run(T0 + MIN);
    assert.deepEqual(r.events.map((e) => e.kind).sort(), ['binance_perp', 'upbit_krw', 'upbit_warning', 'upbit_warning']);
    assert.deepEqual(r.events.find((e) => e.kind === 'upbit_krw').coins, ['HAEDAL', 'RITUAL']);   // FDUSD is a stablecoin
    assert.deepEqual(sent.map((n) => n.title).sort(), ['Binance perp: CT', 'Upbit KRW market open: HAEDAL, RITUAL', 'Upbit warning: XLM']);
    assert.match(sent.find((n) => n.title.startsWith('Binance perp')).message, /CT: Binance spot 1.5 \(1h \+2.5%, 24h \+10.0%, 7d \+10.0%\); Binance perp no\./);

    // the same lists again: nothing new
    sent.length = 0;
    r = await run(T0 + 2 * MIN);
    assert.equal(r.events.length, 0); assert.equal(sent.length, 0);

    // catalogs 49/161 are read every 5 minutes, 48 every run
    const reads = (cat, from) => st.calls.slice(from).filter((u) => u.includes(`catalogId=${cat}&`)).length;
    const before = st.calls.length;
    await run(T0 + 3 * MIN);
    assert.equal(reads(48, before), 1); assert.equal(reads(49, before), 0);
    const b2 = st.calls.length;
    await run(T0 + 5 * MIN + 20_000);
    assert.equal(reads(49, b2), 1); assert.equal(reads(161, b2), 1);

    // an old post first seen now is logged as stale and not pushed
    st.cms[48] = [art('old', 'Binance Will List Oldcoin (OLD) with Seed Tag Applied', T0 - 3 * DAY), ...st.cms[48]];
    sent.length = 0;
    r = await run(T0 + 6 * MIN);
    assert.equal(r.events.length, 1); assert.equal(r.events[0].stale, true); assert.equal(sent.length, 0);

    const ledger = readFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith('events-'))), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(ledger.length, 5);   // perp, KRW markets, two warnings, the stale listing
    assert.equal(ledger.filter((x) => x.pushed).length, 3);
    assert.ok(ledger.find((x) => x.kind === 'binance_perp').ctx.CT.spot);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Upbit notices: KRW rows pushed at notice time, BTC/USDT-only rows logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-watch-'));
  try {
    const st = { calls: [], cms: {}, markets: [], notices: [{ id: 1, title: '에이프코인(APE) 거래 유의 종목 지정 안내', first_listed_at: '2026-12-03T16:00:00+09:00' }], bodies: {}, spot: [], perps: ['RITUAL'] };
    const sent = [];
    const run = (now) => runWatch({ fetchJson: fakeNet(st), post: async (n) => { sent.push(n); }, dataDir: dir, now, sources: ['upbit-notices'], log: () => {} });
    await run(T0);
    st.notices = [
      { id: 3, title: '리추얼(RITUAL), 스페이스앤드타임(SXT) 신규 거래지원 안내', first_listed_at: '2026-12-05T15:59:00+09:00' },
      { id: 2, title: '케이젠(KGEN) 신규 거래지원 안내 (BTC, USDT 마켓)', first_listed_at: '2026-12-05T15:58:00+09:00' },
      ...st.notices
    ];
    st.bodies = {
      3: '<tr><td>리추얼(RITUAL)</td><td>KRW, BTC, USDT</td><td>x</td><td>y</td><td>12월 5일 18시 예정</td></tr><tr><td>스페이스앤드타임(SXT)</td><td>BTC, USDT</td><td>x</td><td>y</td><td>12월 5일 18시 예정</td></tr>',
      2: '<tr><td>케이젠(KGEN)</td><td>BTC, USDT</td><td>x</td><td>y</td><td>12월 5일 18시 예정</td></tr>'
    };
    const r = await run(T0 + MIN);
    assert.deepEqual(r.events.map((e) => e.kind).sort(), ['upbit_notice_listing', 'upbit_notice_other']);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, 'Upbit KRW listing notice: RITUAL');
    assert.match(sent[0].message, /trading opens 12-05 09:00 UTC/);
    assert.equal(sent[0].click, 'https://upbit.com/service_center/notice?id=3');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed pushes retry; a source down for 3 hours sends one health note; a short market list is ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-watch-'));
  try {
    const st = { calls: [], cms: { 48: [], 49: [], 161: [] }, markets: baseMarkets(), notices: [], bodies: {}, spot: [], perps: [] };
    const sent = []; let fail = false;
    const post = async (n) => { if (fail) throw new Error('ntfy HTTP 502'); sent.push(n); };
    const run = (now) => runWatch({ fetchJson: fakeNet(st), post, dataDir: dir, now, log: () => {} });
    await run(T0);
    st.cms[48] = [art('l1', 'Binance Will List Foo (FOO) with Seed Tag Applied', T0)];
    fail = true;
    await run(T0 + MIN);
    assert.equal(sent.length, 0);
    fail = false;
    await run(T0 + 2 * MIN);
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /Delayed: first attempt/);

    // half the Upbit list vanishes: ignored, no removal events
    st.markets = baseMarkets().slice(0, 10);
    let r = await run(T0 + 3 * MIN);
    assert.equal(r.events.length, 0);

    // Binance down from T0+4m: one note after 3 hours, not before, not twice
    st.markets = baseMarkets();
    st.down = ['catalogId='];
    sent.length = 0;
    await run(T0 + 4 * MIN);
    await run(T0 + 2 * HOUR);
    assert.equal(sent.length, 0);
    await run(T0 + 3 * HOUR + 5 * MIN);
    await run(T0 + 3 * HOUR + 6 * MIN);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, 'Event watch: binance unreadable');
    st.down = [];
    r = await run(T0 + 4 * HOUR);
    const mem = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(mem.health.binance.failingSince, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('partial Binance outage survives restarts, then rearms after catalog recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-watch-catalog-'));
  try {
    const st = { calls: [], cms: { 48: [], 49: [], 161: [] }, down: [] };
    const sent = [];
    const run = (now) => runWatch({ fetchJson: fakeNet(st), post: async n => sent.push(n),
      sources: ['binance'], dataDir: dir, now, log: () => {} });
    await run(T0);
    st.down = ['catalogId=48'];
    const start = T0 + MIN;
    await run(start);
    await run(start + 3 * HOUR - MIN);
    assert.equal(sent.length, 0);
    await run(start + 3 * HOUR);
    await run(start + 3 * HOUR + MIN);
    assert.deepEqual(sent.map(n => n.title), ['Event watch: Binance catalog 48 unreadable']);
    st.down = [];
    await run(start + 3 * HOUR + 2 * MIN);
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(state.binance.catalogHealth['48'].lastOk, start + 3 * HOUR + 2 * MIN);
    st.down = ['catalogId=48'];
    const next = start + 4 * HOUR;
    await run(next);
    await run(next + 3 * HOUR);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].title, sent[0].title);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
