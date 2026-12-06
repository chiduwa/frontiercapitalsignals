// Event watch: exchange announcements that have moved prices, pushed within about a minute, with the tested history.
// Owner decision L29 (fcs-forecasting-lab; Kwame "go ahead", 2026-12-05). Evidence: lab E029 (Binance events against BTC)
// and signals-worker/docs/LOWCAP_SPIKES.md section 7 (Upbit KRW listings). What the history says, and so what the messages
// may say: Upbit KRW listings rose on the day and gave it back within a month; a new Binance perpetual comes AFTER a run-up
// that then fades; new Binance listings trail BTC; Monitoring Tags usually end in delisting. Facts and base rates only:
// no "will rise", "will fall" or "buy" wording, because none of these was tested as a forecast from the moment of the push.
//
// Sources (EVENT_SOURCES, comma list):
//   binance        Binance CMS announcement lists: new listings and perps (catalog 48, every run), news and delistings
//                  (49 and 161, every 5 minutes). Runs on the Oracle host.
//   upbit-markets  Upbit's public market list (api.upbit.com): a new KRW market, a new warning flag, a removed market.
//                  Runs on the Oracle host. A KRW market appears when trading opens, which is often an hour or more after
//                  Upbit's notice, so this is the late Upbit signal.
//   upbit-notices  Upbit's notice board (api-manager.upbit.com), the early Upbit signal. Upbit refuses the Oracle host's
//                  address (403), so this source runs on the owner's Mac (launchd, scripts/mac/).
// Pushes: Upbit KRW listings, Binance perpetuals and Binance spot listings for every coin; Monitoring Tags, delistings and
// Upbit warnings only for the tracked coins plus EVENT_EXTRA_COINS (every event is logged either way).
// The first read of each source only records what is already there (no pushes). An announcement first seen more than
// 24 hours after it was posted is logged as stale and not pushed. No D1, no orders, no keys. Self-contained (node built-ins
// only) so the Mac copy is one file.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export const TRACKED = Object.freeze(['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB']);
export const PROTOCOL = Object.freeze({
  id: 'event-watch-v1',
  source: 'fcs-forecasting-lab E029 + LOWCAP_SPIKES.md, decision L29',
  binance_catalogs: { 48: 0, 49: 5 * MIN, 161: 5 * MIN },   // minimum gap between reads; 0 = every run
  stale_ms: DAY, pending_ms: 6 * HOUR, pending_max: 5, health_after_ms: 3 * HOUR, health_repeat_ms: DAY,
  seen_keep_ms: 120 * DAY
});
const CMS = (cat) => `https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=${cat}&pageNo=1&pageSize=20`;
const SPOT = 'https://api.binance.com', FAPI = 'https://fapi.binance.com';
const UPBIT_MARKETS = 'https://api.upbit.com/v1/market/all?isDetails=true';
const UPBIT_NOTICES = 'https://api-manager.upbit.com/api/v1/announcements?os=web&page=1&per_page=20&category=trade';
const UPBIT_NOTICE = (id) => `https://api-manager.upbit.com/api/v1/announcements/${id}`;

// ---------- history lines (each number traceable to its source) ----------
export const HISTORY = Object.freeze({
  perp: 'History (lab E029, perps on coins already on Binance spot): they had risen about 32% against BTC in the week before the notice, then fell about 26% against BTC over the next 30 days (86% of cases). The run-up usually comes before the notice.',
  perp_new: 'Not on Binance spot: E029 measured perps on coins already trading spot, so this case has no tested history.',
  listing: 'History (lab E029, 188 Binance listings 2018-26): counted from the day after the first trading hour, new coins were about 10%, 23% and 40% behind BTC after 7, 30 and 90 days, every year. The listing-day spike is not in those numbers.',
  tag: 'History (lab E029): of coins tagged at least a year ago, 72% were delisted within a year and 41% within 90 days (median 75 days).',
  delist: 'History (lab E029): delisted coins had already fallen about 18% against BTC in the 30 days before the notice, and 7% more in the next 24 hours (descriptive).',
  upbit_krw: 'History (FCS low-cap study, 74 Upbit KRW listings 2022-26): a median +16% on the listing day against the market (2026: +14%; low caps +52%, 12 cases), best close within 7 days +21%, then -10% over the next 30 days (low caps -30%).',
  upbit_late: 'This push comes when the KRW market opens, often an hour or more after Upbit\'s notice, so part of the day\'s move may be done.',
  upbit_warning: 'Upbit\'s warning flag (유의 종목). FCS\'s low-cap avoid list leaves out coins under it.',
  footer: 'Facts and history, not a forecast.'
});

// ---------- parsing (Binance rules ported from lab E029 code/parse_events.py, intended parse) ----------
export const STABLES = new Set(['USDT', 'USDC', 'BUSD', 'TUSD', 'FDUSD', 'DAI', 'USDP', 'PAX', 'UST', 'USTC', 'EUR', 'EURI', 'AEUR', 'GBP', 'TRY', 'BRL', 'RUB', 'UAH', 'NGN', 'BIDR', 'IDRT', 'ZAR', 'AUD', 'BVND', 'VAI', 'USDS', 'USDSB', 'XUSD', 'USD1', 'BFUSD', 'RLUSD', 'PYUSD', 'USDE', 'USDD', 'OUSD', 'KRW']);
// E029's list minus ON and THE: titles are in title case, so all-caps ON (Orochi Network) and THE (Thena) are tickers.
const NOISE = new Set(['AND', 'BINANCE', 'WILL', 'DELIST', 'TAG', 'TAGS', 'SEED', 'MONITORING', 'UTC', 'SPOT', 'USD', 'M', 'COIN', 'FOR', 'TO', 'INCLUDE', 'ADD', 'EXTEND', 'NFT', 'API', 'AI', 'ETF', 'II', 'III', 'IV', 'V2', 'V3']);
const TOK = /\b[A-Z][A-Z0-9]{1,11}\b/g;
export function clean(tokens) {
  const out = new Set();
  for (let t of tokens) {
    t = String(t).trim();
    if (!t || NOISE.has(t) || STABLES.has(t)) continue;
    if (/(UP|DOWN|BULL|BEAR)$/.test(t) && t.length > 4) continue;
    if (t.startsWith('1000') || t.startsWith('1M') || /^\d+$/.test(t) || /^20\d\d$/.test(t)) continue;
    out.add(t);
  }
  return [...out].sort();
}
const paren = (s) => [...String(s).matchAll(/\(([A-Z0-9]{2,12})\)/g)].map((m) => m[1]);
const toks = (s) => String(s).match(TOK) || [];

// Returns { kind, coins, preMarket? } or null. Thematic ordering matters: tags are checked before listings and delistings.
export function classifyBinance(title, catalog) {
  const t = String(title || '');
  if (/monitoring tag/i.test(t) && /Add|Extend|Include|Will Be Added/i.test(t)) {
    let seg = t;
    if (/Remove|Removal|Removed/i.test(t)) {
      seg = t.split(/Remov/i)[0];
      if (!/Include|Add/i.test(seg)) return null;   // a pure removal
    }
    const parts = seg.split(/Include|Add(?:s|ed)?\b|\son\s/i);
    seg = parts.length > 1 ? parts.slice(1).join(' ') : seg;
    seg = seg.split(/\son\s20\d\d/)[0];
    return { kind: 'binance_tag', coins: clean([...toks(seg), ...paren(seg)]) };
  }
  if (Number(catalog) === 161 && /Binance Will Delist/i.test(t) && !/Futures|Margin|Perpetual|Trading Pairs|Isolated/i.test(t)) {
    let seg = t.split(/Delist/i)[1] || '';
    seg = seg.split(/\son\s/)[0];
    return { kind: 'binance_delist', coins: clean([...toks(seg), ...paren(t)]) };
  }
  if (Number(catalog) === 48 && /Binance Futures Will Launch/i.test(t) && /USDⓈ-M|USDT-M/.test(t) && /Perpetual/i.test(t) && !/TradFi|Pre-IPO|Stock/i.test(t)) {
    const coins = clean([...t.matchAll(/\b([A-Z0-9]{2,16})USDT\b/g)].map((m) => m[1]));
    return coins.length ? { kind: 'binance_perp', coins, preMarket: /Pre-Market/i.test(t) } : null;
  }
  if (Number(catalog) === 48 && /Binance Will List/i.test(t) && !/Futures|Margin|Pre-Market|Alpha|Launchpool|HODLer|Megadrop/i.test(t)) {
    const coins = clean(paren(t));
    return coins.length ? { kind: 'binance_listing', coins } : null;
  }
  return null;
}

// Upbit notice table rows: <td>name(TICKER)</td><td>KRW, BTC, USDT</td><td>network</td><td>deposits</td><td>trading start</td>
export function parseUpbitTable(body) {
  const rows = [];
  for (const tr of String(body || '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const td = [...tr[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    if (td.length < 2) continue;
    const coin = (td[0].match(/\(([A-Z0-9]{1,15})\)\s*$/) || [])[1];
    const markets = td[1].split(/[,\s]+/).filter((x) => /^(KRW|BTC|USDT)$/.test(x));
    if (coin && markets.length) rows.push({ coin, name: td[0], markets, start: td[4] || null });
  }
  return rows;
}
// "12월 2일 16시 30분 예정" -> UTC ms (KST = UTC+9), year from the notice time
export function upbitStartMs(text, refMs) {
  const m = String(text || '').match(/(\d{1,2})월\s*(\d{1,2})일\s*(\d{1,2})시(?:\s*(\d{1,2})분)?/);
  if (!m) return null;
  const y = new Date(refMs + 9 * HOUR).getUTCFullYear();
  let ms = Date.UTC(y, +m[1] - 1, +m[2], +m[3], +(m[4] || 0)) - 9 * HOUR;
  if (ms < refMs - 180 * DAY) ms = Date.UTC(y + 1, +m[1] - 1, +m[2], +m[3], +(m[4] || 0)) - 9 * HOUR;   // December notice, January start
  return ms;
}
export function classifyUpbitNotice(title) {
  const t = String(title || '');
  const coins = clean(paren(t));
  if (/신규 거래지원|KRW 마켓 디지털 자산 추가/.test(t)) return { kind: 'upbit_notice_listing', coins, krwInTitle: /KRW/.test(t) };
  if (/거래 유의 종목 지정 안내/.test(t) && !/연장|해제/.test(t)) return { kind: 'upbit_notice_warning', coins };
  if (/거래지원 종료/.test(t)) return { kind: 'upbit_notice_delist', coins };
  return null;
}

// ---------- formatting ----------
const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%` : 'n/a');
const iso = (ms) => new Date(ms).toISOString();
const hm = (ms) => `${iso(ms).slice(5, 10)} ${iso(ms).slice(11, 16)} UTC`;
const ago = (now, ms) => { const m = Math.max(0, Math.round((now - ms) / MIN)); return m < 90 ? `${m} min ago` : `${(m / 60).toFixed(1)} h ago`; };
export function marketLine(c, x) {
  if (!x) return `${c}: Binance prices unavailable.`;
  const spot = x.spot ? `${c}: Binance spot ${x.price} (1h ${pct(x.ch1h)}, 24h ${pct(x.ch24h)}, 7d ${pct(x.ch7d)})` : `${c}: not on Binance spot`;
  return `${spot}; Binance perp ${x.perp ? 'yes' : 'no'}.`;
}
// Forget keys first seen over 120 days ago that have also left the source's current list (a key still listed stays,
// or the next read would take an old post for a new one).
function prune(seen, prefix, current, now) {
  for (const [k, t] of Object.entries(seen)) if (k.startsWith(prefix) && !current.has(k) && now - t > PROTOCOL.seen_keep_ms) delete seen[k];
}

export function formatEvent(e, ctx, now) {
  const mk = (c) => marketLine(c, ctx?.[c]);
  const posted = Number.isFinite(e.release_ms) ? `Posted ${hm(e.release_ms)} (${ago(now, e.release_ms)}).` : null;
  const L = [];
  let title, priority = 3;
  switch (e.kind) {
    case 'binance_perp': {
      title = `Binance perp: ${e.coins.join(', ')}`; priority = 4;
      L.push(e.title, posted, ...e.coins.map(mk));
      const btc = ctx?.BTC?.ch7d;
      if (Number.isFinite(btc)) L.push(`BTC 7d ${pct(btc)}.`);
      const anySpot = e.coins.some((c) => ctx?.[c]?.spot);
      L.push(anySpot ? HISTORY.perp : HISTORY.perp_new);
      if (anySpot && e.coins.some((c) => !ctx?.[c]?.spot)) L.push(HISTORY.perp_new);
      break;
    }
    case 'binance_listing':
      title = `Binance spot listing: ${e.coins.join(', ')}`; priority = 4;
      L.push(e.title, posted, ...e.coins.map(mk), HISTORY.listing); break;
    case 'binance_tag':
      title = `Binance Monitoring Tag: ${e.push_coins.join(', ')}`;
      L.push(e.title, posted, `All coins in this notice: ${e.coins.join(', ')}.`, HISTORY.tag); break;
    case 'binance_delist':
      title = `Binance delisting: ${e.push_coins.join(', ')}`;
      L.push(e.title, posted, HISTORY.delist); break;
    case 'upbit_notice_listing': {
      const krw = e.rows.filter((r) => r.markets.includes('KRW'));
      title = `Upbit KRW listing notice: ${krw.map((r) => r.coin).join(', ')}`; priority = 5;
      L.push(posted);
      for (const r of krw) L.push(`${r.coin}: Upbit ${r.markets.join('/')} markets${Number.isFinite(r.start_ms) ? `, trading opens ${hm(r.start_ms)}` : r.start ? `, trading opens ${r.start} KST` : ''}.`, mk(r.coin));
      L.push(HISTORY.upbit_krw); break;
    }
    case 'upbit_krw':
      title = `Upbit KRW market open: ${e.coins.join(', ')}`; priority = 4;
      for (const c of e.coins) L.push(`${c}: KRW-${c} is now listed on Upbit${e.prior?.[c]?.length ? ` (already traded there in ${e.prior[c].join('/')})` : ' (new to Upbit)'}.`, mk(c));
      L.push(HISTORY.upbit_krw, HISTORY.upbit_late); break;
    case 'upbit_warning':
    case 'upbit_notice_warning':
      title = `Upbit warning: ${e.push_coins.join(', ')}`;
      L.push(e.title || `Upbit flagged ${e.push_coins.join(', ')} as a warning item.`, posted, HISTORY.upbit_warning); break;
    case 'upbit_removed':
    case 'upbit_notice_delist':
      title = `Upbit delisting: ${e.push_coins.join(', ')}`;
      L.push(e.title || `${e.push_coins.join(', ')} no longer has an Upbit KRW market.`, posted); break;
    default:
      return null;
  }
  L.push(HISTORY.footer);
  return { title, message: L.filter(Boolean).join('\n'), priority, click: e.url || null };
}

// ---------- state ----------
function monthFile(dir, kind, ms) { return join(dir, `${kind}-${iso(ms).slice(0, 7)}.ndjson`); }
function loadMem(dir) {
  const p = join(dir, 'state.json');
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; }
}
function saveMem(dir, mem) {
  const p = join(dir, 'state.json'), tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(mem)); renameSync(tmp, p);
}

// ---------- market context for a push ----------
async function coinContext(fetchJson, coins) {
  const out = {};
  for (const c of [...new Set(coins)]) {
    const sym = `${c}USDT`;
    const x = { spot: false, perp: false };
    try {
      const w = await Promise.all(['1h', '1d', '7d'].map((ws) => fetchJson(`${SPOT}/api/v3/ticker?symbol=${sym}&windowSize=${ws}`).catch(() => null)));
      if (w[1] && w[1].lastPrice) {
        x.spot = true; x.price = Number(w[1].lastPrice);
        [x.ch1h, x.ch24h, x.ch7d] = w.map((r) => (r && Number.isFinite(Number(r.priceChangePercent)) ? Number(r.priceChangePercent) / 100 : null));
      }
      const p = await fetchJson(`${FAPI}/fapi/v1/premiumIndex?symbol=${sym}`).catch(() => null);
      x.perp = !!(p && p.symbol === sym);
    } catch { /* leave as unknown */ }
    out[c] = x;
  }
  return out;
}

// ---------- sources ----------
async function readBinance({ fetchJson, mem, now, log }) {
  const st = mem.binance || { seen: {}, last: {}, seeded: {} };
  const events = [];
  let ok = false;
  st.catalogHealth ||= {};
  for (const [cat, gap] of Object.entries(PROTOCOL.binance_catalogs)) {
    if (gap && st.last[cat] && now - st.last[cat] < gap - 10_000) continue;
    let arts;
    try {
      const r = await fetchJson(CMS(cat));
      arts = r?.data?.catalogs?.[0]?.articles;
      if (!Array.isArray(arts)) throw new Error('no article list');
    } catch (e) {
      const health = st.catalogHealth[cat] ||= {};
      health.failingSince ??= now;
      log(`event-watch binance ${cat}: ${e?.message || e}`);
      continue;
    }
    st.catalogHealth[cat] = { lastOk: now };
    ok = true; st.last[cat] = now;
    const seeding = !st.seeded[cat];
    for (const a of arts) {
      const key = `${cat}:${a.code}`;
      if (st.seen[key]) continue;
      st.seen[key] = now;
      if (seeding) continue;
      const c = classifyBinance(a.title, cat);
      if (!c || !c.coins.length) continue;
      const release = Number(a.releaseDate);
      events.push({ source: 'binance', ...c, title: a.title, code: a.code, catalog: Number(cat), release_ms: release,
        url: `https://www.binance.com/en/support/announcement/detail/${a.code}`, stale: Number.isFinite(release) && now - release > PROTOCOL.stale_ms });
    }
    st.seeded[cat] = st.seeded[cat] || now;
    prune(st.seen, `${cat}:`, new Set(arts.map((a) => `${cat}:${a.code}`)), now);
  }
  mem.binance = st;
  return { ok, events };
}

function coinMarkets(list) {
  const by = new Map();
  for (const m of list) {
    const [q, c] = String(m.market || '').split('-');
    if (!c) continue;
    if (!by.has(c)) by.set(c, { markets: [], warning: false });
    const x = by.get(c);
    x.markets.push(q);
    if (m.market_event?.warning) x.warning = true;
  }
  return by;
}
async function readUpbitMarkets({ fetchJson, mem, now, log }) {
  const st = mem.upbitMarkets || null;
  let list;
  try {
    list = await fetchJson(UPBIT_MARKETS);
    if (!Array.isArray(list) || !list.length) throw new Error('empty market list');
  } catch (e) { log(`event-watch upbit markets: ${e?.message || e}`); return { ok: false, events: [] }; }
  const cur = coinMarkets(list);
  const snapshot = Object.fromEntries([...cur.entries()].map(([c, x]) => [c, { m: x.markets.sort(), w: x.warning }]));
  if (!st) { mem.upbitMarkets = { coins: snapshot, n: list.length, seeded: now }; return { ok: true, events: [] }; }
  if (list.length < 0.5 * (st.n || 0)) { log(`event-watch upbit markets: ${list.length} markets against ${st.n} last time; ignored`); return { ok: false, events: [] }; }
  const prev = st.coins || {};
  const events = [], krw = [], prior = {};
  for (const [c, x] of Object.entries(snapshot)) {
    const p = prev[c];
    if (x.m.includes('KRW') && !(p && p.m.includes('KRW')) && !STABLES.has(c)) { krw.push(c); prior[c] = p ? p.m : []; }
    if (!p && !x.m.includes('KRW')) events.push({ source: 'upbit-markets', kind: 'upbit_other', coins: [c], markets: x.m });
    if (x.w && !(p && p.w)) events.push({ source: 'upbit-markets', kind: 'upbit_warning', coins: [c], url: 'https://upbit.com/service_center/notice' });
  }
  for (const [c, p] of Object.entries(prev)) {
    if (p.m.includes('KRW') && !(snapshot[c] && snapshot[c].m.includes('KRW'))) events.push({ source: 'upbit-markets', kind: 'upbit_removed', coins: [c] });
  }
  if (krw.length) events.unshift({ source: 'upbit-markets', kind: 'upbit_krw', coins: krw.sort(), prior, url: 'https://upbit.com/exchange' });
  mem.upbitMarkets = { coins: snapshot, n: list.length, seeded: st.seeded };
  return { ok: true, events };
}

async function readUpbitNotices({ fetchJson, mem, now, log }) {
  const st = mem.upbitNotices || { seen: {}, seeded: null };
  let notices;
  try {
    const r = await fetchJson(UPBIT_NOTICES);
    notices = r?.data?.notices;
    if (!Array.isArray(notices)) throw new Error('no notice list');
  } catch (e) { log(`event-watch upbit notices: ${e?.message || e}`); return { ok: false, events: [] }; }
  const seeding = !st.seeded, events = [];
  for (const n of notices) {
    const key = String(n.id);
    if (st.seen[key]) continue;
    st.seen[key] = now;
    if (seeding) continue;
    const c = classifyUpbitNotice(n.title);
    if (!c) continue;
    const release = Date.parse(n.first_listed_at || n.listed_at);
    const ev = { source: 'upbit-notices', ...c, title: n.title, id: n.id, release_ms: release, url: `https://upbit.com/service_center/notice?id=${n.id}`,
      stale: Number.isFinite(release) && now - release > PROTOCOL.stale_ms };
    if (c.kind === 'upbit_notice_listing') {
      let rows = [];
      try { rows = parseUpbitTable((await fetchJson(UPBIT_NOTICE(n.id)))?.data?.body); } catch (e) { log(`event-watch upbit notice ${n.id}: ${e?.message || e}`); }
      if (!rows.length) rows = c.coins.map((coin) => ({ coin, markets: c.krwInTitle ? ['KRW'] : [], start: null }));
      ev.rows = rows.filter((r) => !STABLES.has(r.coin)).map((r) => ({ ...r, start_ms: upbitStartMs(r.start, Number.isFinite(release) ? release : now) }));
      ev.coins = ev.rows.map((r) => r.coin);
      if (!ev.rows.some((r) => r.markets.includes('KRW'))) ev.kind = 'upbit_notice_other';
    }
    events.push(ev);
  }
  st.seeded = st.seeded || now;
  prune(st.seen, '', new Set(notices.map((n) => String(n.id))), now);
  mem.upbitNotices = st;
  return { ok: true, events };
}

const READERS = { binance: readBinance, 'upbit-markets': readUpbitMarkets, 'upbit-notices': readUpbitNotices };
const ALL_COIN_KINDS = new Set(['binance_perp', 'binance_listing', 'upbit_krw', 'upbit_notice_listing']);
const WATCHED_KINDS = new Set(['binance_tag', 'binance_delist', 'upbit_warning', 'upbit_removed', 'upbit_notice_warning', 'upbit_notice_delist']);

// Which events push: every coin for listings and perps; the watched coins for warnings and delistings.
export function selectPushes(events, watched) {
  const out = [];
  for (const e of events) {
    if (e.stale) continue;
    if (ALL_COIN_KINDS.has(e.kind)) { if (e.coins?.length) out.push(e); continue; }
    if (WATCHED_KINDS.has(e.kind)) {
      const hit = (e.coins || []).filter((c) => watched.has(c));
      if (hit.length) { e.push_coins = hit; out.push(e); }
    }
  }
  return out;
}

export async function runWatch({ fetchJson, post, dataDir, now = Date.now(), sources = ['binance', 'upbit-markets'], extraCoins = [], pushOn = true, log = console.log }) {
  mkdirSync(dataDir, { recursive: true });
  const mem = loadMem(dataDir);
  mem.health = mem.health || {};
  const events = [];
  for (const s of sources) {
    const read = READERS[s];
    if (!read) { log(`event-watch: unknown source ${s}`); continue; }
    const r = await read({ fetchJson, mem, now, log });
    const h = mem.health[s] || {};
    if (r.ok) { h.lastOk = now; h.failingSince = null; } else { h.failingSince = h.failingSince || now; }
    mem.health[s] = h;
    events.push(...r.events);
  }
  const watched = new Set([...TRACKED, ...extraCoins.map((c) => c.toUpperCase())]);
  const pushes = selectPushes(events, watched);
  const needCtx = pushes.filter((e) => ['binance_perp', 'binance_listing', 'upbit_krw', 'upbit_notice_listing'].includes(e.kind));
  const ctx = needCtx.length ? await coinContext(fetchJson, [...needCtx.flatMap((e) => (e.kind === 'upbit_notice_listing' ? e.rows.filter((r) => r.markets.includes('KRW')).map((r) => r.coin) : e.coins)), ...(needCtx.some((e) => e.kind === 'binance_perp') ? ['BTC'] : [])]) : {};
  const notes = pushes.map((e) => ({ e, n: formatEvent(e, ctx, now) })).filter((x) => x.n);

  // health: a source unreadable for 3 hours gets one note, repeated daily while it lasts
  for (const s of sources) {
    const h = mem.health[s];
    if (h?.failingSince && now - h.failingSince >= PROTOCOL.health_after_ms && (!h.notified || now - h.notified >= PROTOCOL.health_repeat_ms)) {
      notes.push({ e: null, n: { title: `Event watch: ${s} unreadable`, message: `The ${s} source has failed every read since ${hm(h.failingSince)}. Event alerts from it are paused until it answers.`, priority: 3 } });
      h.notified = now;
    }
  }

  if (sources.includes('binance')) {
    const catalogs = mem.binance?.catalogHealth || {};
    const configured = Object.keys(PROTOCOL.binance_catalogs);
    const failed = configured.filter((cat) => catalogs[cat]?.failingSince != null);
    // Keep the existing single Binance notice for a complete outage.
    if (failed.length < configured.length) {
      for (const cat of failed) {
        const h = catalogs[cat];
        if (now - h.failingSince < PROTOCOL.health_after_ms ||
            (h.notified != null && now - h.notified < PROTOCOL.health_repeat_ms)) continue;
        notes.push({ e: null, n: { title: `Event watch: Binance catalog ${cat} unreadable`,
          message: `Catalog ${cat} has failed every read since ${hm(h.failingSince)}. Its event alerts are delayed.`, priority: 3 } });
        h.notified = now;
      }
    }
  }

  const pending = (mem.pending || []).filter((p) => now - p.created < PROTOCOL.pending_ms);
  const failed = [];
  const send = async (n) => { try { await post(n); return true; } catch (e) { log(`event-watch push failed: ${e?.message || e}`); return false; } };
  const pushed = new Set();
  if (post && pushOn) {
    for (const p of pending) if (!(await send(p))) failed.push(p);
    for (const { e, n } of notes) {
      if (await send(n)) { if (e) pushed.add(e); }
      else failed.push({ ...n, message: `${n.message}\n(Delayed: first attempt ${hm(now)} failed.)`, created: now });
    }
  } else failed.push(...pending);
  mem.pending = failed.slice(-PROTOCOL.pending_max);

  for (const e of events) {
    appendFileSync(monthFile(dataDir, 'events', now), JSON.stringify({ run_at: iso(now), protocol: PROTOCOL.id, ...e, release_iso: Number.isFinite(e.release_ms) ? iso(e.release_ms) : null, pushed: pushed.has(e), ctx: pushed.has(e) ? Object.fromEntries((e.coins || []).map((c) => [c, ctx[c] || null])) : undefined }) + '\n');
  }
  const hourly = !mem.lastHeartbeat || now - mem.lastHeartbeat >= HOUR;
  if (events.length || hourly || notes.length) {
    log(`event-watch ${iso(now)}: sources ${sources.map((s) => `${s} ${mem.health[s]?.failingSince ? 'FAILING' : 'ok'}`).join(', ')}; events ${events.length} (${events.map((e) => `${e.kind} ${(e.coins || []).join('/')}${e.stale ? ' stale' : ''}`).join('; ') || 'none'}); pushed ${pushed.size}${mem.pending.length ? `, pending ${mem.pending.length}` : ''}`);
    if (hourly) mem.lastHeartbeat = now;
  }
  saveMem(dataDir, mem);
  return { events, pushes, notes, pushed };
}

// ---------- live I/O ----------
export async function fetchJsonLive(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'fcs-event-watch/1', Accept: 'application/json' } });
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        if (/api\.binance\.com|fapi\.binance\.com/.test(url)) return null;   // unknown symbol: not listed
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  return null;
}

function ntfyPoster(topic) {
  return async ({ title, message, priority, click }) => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const headers = { 'Content-Type': 'text/plain; charset=utf-8', Title: title.replace(/[^\x20-\x7E]/g, ''), Tags: 'loudspeaker', Priority: String(priority || 3) };
      if (click) headers.Click = click;
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: 'POST', body: message, signal: ctrl.signal, headers });
      if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    } finally { clearTimeout(t); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dataDir = process.env.EVENT_DATA_DIR || '/var/lib/fcs-events';
  const sources = (process.env.EVENT_SOURCES || 'binance,upbit-markets').split(',').map((s) => s.trim()).filter(Boolean);
  const extraCoins = (process.env.EVENT_EXTRA_COINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const pushOn = process.env.EVENT_PUSH !== 'off';
  const topic = process.env.NTFY_TOPIC;
  runWatch({ fetchJson: fetchJsonLive, post: pushOn && topic ? ntfyPoster(topic) : null, dataDir, sources, extraCoins, pushOn })
    .then(() => process.exit(0))
    .catch((e) => { console.error(`event-watch failed: ${e?.stack || e}`); process.exit(1); });
}
