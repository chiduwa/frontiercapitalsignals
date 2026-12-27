// The checker. The rest of the bot proposes trades; this only says no.
//
// It is plain rules over facts the proposer never looked at, not a second
// opinion from another model. It cannot open, enlarge or turn a trade around.
// A blocked trade is kept as a shadow proposal with the name of the check
// that failed, so blocked and allowed trades can be compared later.
// Owner decision 2026-12-27: live, not log-only. CHECKER_MODE=off disables it.
//
//   one-direction  too much of the pot already leans the same way
//   delisting      Binance announced a delisting or Monitoring Tag
//   bad-data       the data watch has a confirmed fault on these prices
//   (stale resting orders are the fourth check: staleEntry, below)
//
// If the news log or the data watch cannot be read or has stopped, nothing new
// opens: a check that could not be made is not a pass.
//
// Pure except readEventFacts, which reads event-watch's local files.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { isActivePolicyCandidate } from './active-limit.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export const CHECKER = Object.freeze({
  noticeDays: 90,            // how long a delisting or tag notice counts
  eventHeartbeatHours: 3,    // event-watch stamps state.json hourly
  healthMinutes: 45,         // data-watch reports every ten minutes
  feedWideCoins: 5,          // a fault on this many coins is the feed, not a coin
  signalLostHours: 2         // signals rebuild hourly; one missed hour is not a withdrawal
});

const month = (ms) => new Date(ms).toISOString().slice(0, 7);

// { ok, coins: { COIN: { kind, at } } }. `read` is injected by the tests.
export function readEventFacts(dir, nowMs, read = (path) => readFileSync(path, 'utf8')) {
  let state;
  try { state = JSON.parse(read(join(dir, 'state.json'))); } catch {
    return { ok: false, reason: 'the exchange-news log cannot be read', coins: {} };
  }
  const beat = nowMs - Number(state?.lastHeartbeat);
  if (!(beat < CHECKER.eventHeartbeatHours * HOUR)) return { ok: false, reason: 'the exchange-news watch has stopped', coins: {} };
  const failing = state.health?.binance?.failingSince;
  if (!state.health?.binance || (failing != null && nowMs - failing > CHECKER.eventHeartbeatHours * HOUR)) {
    return { ok: false, reason: 'the exchange-news watch cannot reach Binance', coins: {} };
  }
  const from = nowMs - CHECKER.noticeDays * DAY;
  const months = new Set();
  for (let t = from; t < nowMs; t += 20 * DAY) months.add(month(t));
  months.add(month(nowMs));
  const coins = {};
  for (const m of months) {
    let text;
    try { text = read(join(dir, `events-${m}.ndjson`)); } catch (error) {
      if (error?.code === 'ENOENT') continue; // a month without an event has no file
      return { ok: false, reason: 'the exchange-news log cannot be read', coins: {} };
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; } // a half-written last line
      if (e.kind !== 'binance_delist' && e.kind !== 'binance_tag') continue;
      const at = Number.isFinite(e.release_ms) ? e.release_ms : Date.parse(e.run_at);
      if (!(at >= from)) continue;
      for (const coin of e.coins || []) {
        // A delisting is never downgraded to the tag that came before it.
        if (coins[coin]?.kind === 'binance_delist') continue;
        coins[coin] = { kind: e.kind, at: new Date(at).toISOString() };
      }
    }
  }
  return { ok: true, coins };
}

// row: the 'host' row of data_health, or null.
export function readHealthFacts(row, nowMs) {
  const age = nowMs - Date.parse(row?.checked_at);
  if (!(age < CHECKER.healthMinutes * MIN)) return { ok: false, reason: 'the data watch has not reported', problems: [] };
  let detail;
  try { detail = JSON.parse(row.detail_json); } catch { detail = null; }
  if (!Array.isArray(detail?.problems)) return { ok: false, reason: 'the data watch report cannot be read', problems: [] };
  return { ok: true, problems: detail.problems };
}

// Only faults in what a trade is decided on: the site's scores and prices, and
// Binance's own prices. A late phone alert is not a reason not to trade.
const TRADE_DATA = /^(site:(down|build|prices-old|wrong|zero|copied)|exchanges:(perp-(down|off)|clock)|candles:bad|history:(wrong|missing))$/;

export function dataFault(problems, coin) {
  for (const p of problems) {
    if (!TRADE_DATA.test(p.key)) continue;
    const coins = new Set((p.coins || []).map((c) => String(c).split(' ')[0]));
    if (!coins.size || coins.size >= CHECKER.feedWideCoins || coins.has(coin)) return p;
  }
  return null;
}

// null = pass. Otherwise { check, reason }.
export function checkCandidate(candidate, { facts, openPositions, balance, positionPct }) {
  const no = (check, reason) => ({ check, reason: `checker (${check}): ${reason}` });
  const { side, signalSymbol: coin } = candidate;

  if (!facts?.events?.ok) return no('delisting', facts?.events?.reason || 'the exchange-news log was not read');
  const notice = facts.events.coins[coin];
  if (candidate.assetClass === 'crypto' && notice) {
    if (notice.kind === 'binance_delist') return no('delisting', `Binance announced it will delist ${coin} (${notice.at.slice(0, 10)})`);
    if (side === 'BUY') return no('delisting', `Binance put a Monitoring Tag on ${coin} (${notice.at.slice(0, 10)})`);
  }

  if (!facts.health?.ok) return no('bad-data', facts.health?.reason || 'the data watch was not read');
  const fault = dataFault(facts.health.problems, coin);
  if (fault) return no('bad-data', fault.text || fault.key);

  const same = openPositions.filter((p) => p.side === side)
    .reduce((sum, p) => sum + Math.abs(p.notional) / p.leverage, 0);
  if (!(balance > 0) || !(same / balance + positionPct <= config.maxSideExposurePct + 1e-9)) {
    return no('one-direction', `bot ${side === 'BUY' ? 'longs' : 'shorts'} would exceed ${Math.round(config.maxSideExposurePct * 100)}% of its money`);
  }
  return null;
}

// Fourth check: a resting limit can wait up to a day. Cancel it when its
// signal has turned round, or has been gone for two hours.
// Returns { cancel: reason } | { lostSince: iso } | { lostSince: null }.
export function staleEntry(record, candidate, nowMs) {
  const qualifies = candidate && (candidate.authorized || isActivePolicyCandidate(candidate));
  if (candidate?.source === 'conflict') return { cancel: 'signals now disagree about this coin' };
  if (qualifies && candidate.side === record.side) return { lostSince: null };
  if (qualifies && ['BUY', 'SELL'].includes(candidate.side)) return { cancel: 'signal turned the other way' };
  const lostSince = record.signalLostSince || new Date(nowMs).toISOString();
  return nowMs - Date.parse(lostSince) >= CHECKER.signalLostHours * HOUR
    ? { cancel: `signal has been gone for ${CHECKER.signalLostHours} hours` } : { lostSince };
}

// Whether this payload may be used to judge a signal as gone. An empty or old
// payload is a feed fault, and says nothing about any one coin.
export const signalsUsable = (signals, candidates, nowMs) => candidates.length > 0
  && nowMs - Date.parse(signals?.generated_at) < 2 * HOUR;
