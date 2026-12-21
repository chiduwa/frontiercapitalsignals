// Live open-interest sampler and flush classifier. Runs ONLY on the Oracle
// host — fapi.binance.com is HTTP 451 everywhere else in this system.
//
// It exists because the finding in docs/FLUSH_EVIDENCE.md is time-critical.
// OI direction during a violent move separates a dip that fully retraces
// (OI rising, ~106% median recovery) from one that does not (OI falling,
// ~50.3%), Spearman +0.505 over 189 events. But the portal publishes OI in
// 5-minute buckets after the day closes, and the live 5m aggregates lag 6-16
// minutes — useless for classifying a move that is over in five.
//
// /fapi/v1/openInterest is stamped ~8 seconds old and returns in ~0.6s
// (measured on this host 2026-09-12). It is a SNAPSHOT with no delta, so the
// history has to be sampled and kept locally. That is this loop's whole job.
//
// It observes and records. It does NOT place orders and does not talk to the
// trading bot's state. Separating detection from action means the classifier
// accrues its own track record before anything is allowed to trade on it.
//
// Required env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID
// Optional env: OI_SAMPLE_SYMBOLS, OI_SAMPLE_INTERVAL_SEC (default 20),
//   OI_SAMPLE_DURATION_MIN (default 5), OI_TICK_RETENTION_DAYS (default 7)
import { d1, d1Batch, chunk } from './d1-client.mjs';
import { planEntry } from './flush-entry.mjs';
import { summarise, formatSummary, formatPct } from './price-change.mjs';
import { FOLLOWED } from '../push-policy.js';
import { venueSymbol } from './derivatives-archive.mjs';

// Credentials are resolved when the loop actually runs, NOT at import. The
// classifier below is the load-bearing logic and it is pure — a test suite
// must be able to import and exercise it without holding production secrets.
// Checking env at module scope made that impossible.
const env = {};
function requireEnv() {
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID } = process.env;
  for (const [name, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID })) {
    if (!v) { console.error(`Missing required env var: ${name}`); process.exit(1); }
  }
  Object.assign(env, { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, FCS_D1_DATABASE_ID });
}

const FAPI = (process.env.BINANCE_FAPI_BASE || 'https://fapi.binance.com').replace(/\/$/, '');
const INTERVAL_SEC = Number(process.env.OI_SAMPLE_INTERVAL_SEC || 20);
// One systemd firing samples for this long, then exits. A long-lived daemon
// would be the obvious design, but a bounded one-shot matches every other unit
// on this host and cannot leak a wedged connection across days.
const DURATION_MIN = Number(process.env.OI_SAMPLE_DURATION_MIN || 5);
const RETENTION_DAYS = Number(process.env.OI_TICK_RETENTION_DAYS || 7);
// How many symbols to watch. Each costs one cheap request per interval, and
// the weight budget is shared with a live trading bot.
const MAX_SYMBOLS = Number(process.env.OI_SAMPLE_MAX_SYMBOLS || 40);

// Event geometry, matching the study these thresholds came from.
export const MOVE_PCT_TRIGGER = 4;      // %, over the lookback, either direction
export const MOVE_LOOKBACK_MIN = 5;

// The classifying cut, on OPEN INTEREST IN CONTRACTS.
//
// CORRECTED 2026-09-14, and this is the important number in this file.
//
// Everything here used to classify on oi_usd, which is contracts x mark price.
// A price move therefore shows up in it whether or not a single contract
// changed hands, and over 804k 5-minute bars across 38 symbols (2026-07-01 to
// 09-12) the USD change correlates r = 0.910 with the price move over the same
// bar. On bars that moved at least 2% in five minutes it read "new-position"
// 98.6% of the time price rose and "liquidation" 99.3% of the time price fell.
// It was sign(price) wearing an open-interest costume, and it is what sent
// "BTW keeps rising, open interest +4.0%" on 2026-09-14 while contracts were
// FALLING and the asset was 7% below its price an hour earlier.
//
// Contracts correlate r = 0.192 with the same price move: related, as real
// positioning should be, but not a restatement.
//
// The old cut of 1% cannot be carried across. On the bars this detector
// actually fires on (>= 4% in five minutes) the median |change| is 5.47% in
// USD but 0.247% in contracts, a 22x difference, so a 1% contracts cut would
// abstain on 94% of events and the classifier would be mute. 0.25% is the
// median of that same population: it speaks on the more active half of real
// events and abstains on the rest.
export const OI_DECISIVE_CONTRACTS_PCT = 0.25;
// Kept exported under the old name so nothing importing it breaks, but it is
// the notional-era value and must not be used to classify.
export const OI_DECISIVE_PCT = OI_DECISIVE_CONTRACTS_PCT;

// Measured medians from docs/FLUSH_EVIDENCE.md.
//
// SUPERSEDED, see docs/OI_MEASUREMENT_EVIDENCE.md. Those medians were measured
// on the notional column, so they describe episodes sorted partly by whether
// the move had already begun reversing inside the measurement window, not by
// what open interest did. Replicated on contracts over an independent 74-day
// window the separation collapses from 35.8 points of retrace (t = 8.02) to
// 6.1 points (t = 1.37) on dips, and from -38.6 (t = -7.75) to -4.9 (t = -1.22)
// on spikes. They are still written onto each event so old and new rows stay
// comparable, and nothing is allowed to act on them.
export const EXPECTED_RECOVERY = { liquidation: 0.503, 'new-position': 1.062, ambiguous: 0.622 };
export const EXPECTED_RECOVERY_IS_PROVEN = false;

// Flood control. One BTW move on 2026-09-13/14 produced 262 flush_event rows
// and an alert on almost every one, because the event id was keyed to the
// FIRST tick of a sliding five-minute window: that timestamp advances every
// sample, so each 20-second tick minted a brand new "event" for the same move
// and INSERT OR IGNORE never collided. Identity now comes from the move's own
// reference extreme, and a cooldown covers the case where even that scrolls.
export const ALERT_COOLDOWN_MIN = 30;
// Inside the cooldown, only a move that has extended this much further than the
// one already alerted is worth interrupting someone for again.
export const ALERT_EXTENSION_PCT = 4;

// Second flood, 2026-11-29 to 12-06: 374 pushes in seven days, 192 of them for
// EVAA, a coin whose hourly standard deviation was 7-8% (BTC's was 0.5-0.7%).
// A fixed 4% five-minute trigger is a rare event for BTC and an every-few-
// minutes event for a coin like that, and the 30-minute cooldown let it through
// about 48 times a day.
//
// Two limits, on ALERTS only (detection and recording above are unchanged, so
// flush_event keeps every 4% move for research):
//  1. Per-coin trigger: the larger of 4% and ALERT_VOL_MULT x the coin's recent
//     hourly swing size, so the bar rises when a coin (or the whole market) has
//     been swinging harder and settles back to 4% when it calms. Unreadable
//     volatility falls back to 4%.
//  2. At most ALERT_CAP alerts per coin in any ALERT_CAP_WINDOW_MIN.
//
// "Recent swing size" is an exponentially weighted hourly standard deviation
// with lambda 0.985 (half-life about 46 hours: the last couple of days carry
// most of the weight), Kwame's choice on 2026-12-06 over the first version's
// flat 7-day window. Replayed on the 14 days to 12-06, at 4x: BTC's trigger
// went 4.0% until 12-03, 4.5% on 12-04, 5.1% 12-05, 5.6% 12-06 (the flat window
// still read 4.0% on 12-05 and would only fall a full week after the crash);
// XLM 4.0 -> 5.5%, NEAR 4.0 -> 8.4%, EVAA about 23-60%. Alerts per week about
// the same as the flat window (34 and 40 against 34 and 44). A one-day
// half-life (lambda 0.97) was jumpier and rose fast enough to hold back the
// first moves of a sudden selloff. Same recursion as the lab's E046 hourly band.
export const ALERT_VOL_MULT = 4;
export const ALERT_VOL_LAMBDA = 0.985;
// Hours of history fetched per firing: 400 (one klines call, weight 2) leaves
// the starting value under 0.5% of the weight.
export const ALERT_VOL_HOURS = 400;
export const ALERT_CAP = 3;
export const ALERT_CAP_WINDOW_MIN = 360;

// Recent hourly swing size, in percent: var = lambda var + (1 - lambda) r^2 over
// the log returns of the given closes (oldest first), started from the mean
// squared return of the first 24.
export function recentSdPct(closes, lambda = ALERT_VOL_LAMBDA) {
  const c = (closes || []).map(Number).filter((v) => v > 0);
  if (c.length < 25) return null;
  const r = [];
  for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
  let v = r.slice(0, 24).reduce((a, b) => a + b * b, 0) / 24;
  for (const x of r.slice(24)) v = lambda * v + (1 - lambda) * x * x;
  return v > 0 ? Math.sqrt(v) * 100 : null;
}

export function alertTriggerPct(sdPct, { floor = MOVE_PCT_TRIGGER, mult = ALERT_VOL_MULT } = {}) {
  return Number.isFinite(sdPct) && sdPct > 0 ? Math.max(floor, mult * sdPct) : floor;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Push via ntfy.sh, the same free topic-based transport scripts/notify.mjs
// already uses. Silently inert when NTFY_TOPIC is unset, so an unconfigured
// host samples and records normally instead of failing.
// The alert body.
//
// It used to be one number against an invisible anchor, which is how a reader
// got "BTW keeps rising, +4.1%" for an asset down 7% on the hour. Now the same
// notification carries the whole ladder, says which horizon the direction came
// from, and says out loud when the horizons disagree. See price-change.mjs.
export function buildAlert(symbol, move, ticks, nowMs) {
  const summary = summarise(ticks, { nowTs: nowMs, horizonsMin: [5, 15, 60], rangeWindowMin: 60 });

  const title = alertTitle(symbol, move, summary);
  const lines = [];
  if (summary) lines.push(formatSummary(summary, { symbol }));
  lines.push('');
  lines.push(`Detected: a ${formatPct(move.movePct)} ${move.direction === 'up' ? 'spike' : 'drop'} `
    + `off the ${move.direction === 'up' ? 'low' : 'high'} of the last ${MOVE_LOOKBACK_MIN} minutes. `
    + 'That is an excursion from an extreme, not a change since a fixed time, so it will not match the ladder above.');
  lines.push(formatOiVsPrice(move));
  lines.push('');
  lines.push('This is an observation, not a recommendation. No continuation claim is made from '
    + 'the open-interest reading either way: measured properly it did not predict what came '
    + 'next in testing, and measured in dollars it was mostly the price move again.');
  return { title, body: lines.join('\n') };
}

// The headline is the move that was detected, the excursion off the 5-minute
// extreme. Until 2026-12-06 it was the fastest rung of the ladder (the change
// since the tick nearest 5 minutes ago), which often read +1% on a push sent
// for a 4%+ move. The longest rung follows for context, and when the horizons
// disagree the title says so, as before.
export function alertTitle(symbol, move, summary) {
  const noun = move.direction === 'up' ? 'spike' : 'drop';
  const head = `${symbol}: ${formatPct(move.movePct)} ${noun} in ${MOVE_LOOKBACK_MIN} min`;
  if (!summary || !summary.rungs?.length) return head;
  const slow = summary.rungs[summary.rungs.length - 1];
  const context = summary.rungs.length > 1 ? ` (${slow.label} ${formatPct(slow.pct)})` : '';
  return summary.agreement === 'mixed' ? `${head}, reversing${context}` : `${head}${context}`;
}

export async function pushAlert({ title, body, up }, { topic = process.env.NTFY_TOPIC, fetchImpl = fetch } = {}) {
  if (!topic) return false;
  try {
    const res = await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: {
        Title: title,
        Priority: 'default',
        Tags: up ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'
      },
      body,
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    return true;
  } catch (e) {
    console.log(`    (alert delivery failed: ${String(e && e.message).slice(0, 60)})`);
    return false;
  }
}

// Alert state survives a restart, which the old in-memory Set did not: this
// script is a bounded one-shot that systemd fires repeatedly, so every firing
// used to start with no memory of what it had already said.
const ALERT_STATE_KIND = 'flush-alert';

async function loadAlertState(symbols) {
  const out = new Map();
  const rows = await d1(env, `SELECT symbol, last_value FROM notification_state WHERE kind = ?`, [ALERT_STATE_KIND]);
  for (const r of rows) {
    if (!symbols.includes(r.symbol)) continue;
    try { out.set(r.symbol, JSON.parse(r.last_value)); } catch { /* unreadable state is no state */ }
  }
  return out;
}

async function saveAlertState(symbol, record, nowIso) {
  await d1(env, `
    INSERT INTO notification_state (kind, symbol, last_value, last_sent_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (kind, symbol) DO UPDATE SET last_value = excluded.last_value, last_sent_at = excluded.last_sent_at
  `, [ALERT_STATE_KIND, symbol, JSON.stringify(record), nowIso]);
}

async function fapi(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${FAPI}${path}${qs ? `?${qs}` : ''}`, { signal: AbortSignal.timeout(10000) });
  if (res.status === 451 || res.status === 403) {
    throw new Error(`GEOBLOCKED: HTTP ${res.status} — oi-sampler only runs on the un-geo-blocked host`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  return res.json();
}

// Classifies a move from its OI change. Takes a change measured in CONTRACTS.
// Passing it a notional change produces a confident reading of the price move
// it already knows about; see OI_DECISIVE_CONTRACTS_PCT for the measurement.
export function classifyMove(oiChangePct, { decisive = OI_DECISIVE_CONTRACTS_PCT } = {}) {
  if (oiChangePct == null || !Number.isFinite(oiChangePct)) return 'ambiguous';
  if (oiChangePct <= -decisive) return 'liquidation';
  if (oiChangePct >= decisive) return 'new-position';
  return 'ambiguous';
}

// Open interest in dollars is contracts multiplied by mark price, exactly, so
// over any window
//
//     1 + notional = (1 + contracts) x (1 + price)
//
// and a dollar-denominated "open interest rose 4.4%" splits cleanly into the
// part that is real positioning and the part that is the price move restated.
// Keeping both and showing them side by side is the point: the dollar figure
// is still what most venues quote, and it is only misleading when it arrives
// without the price move next to it.
export function decomposeOi({ contractsPct, pricePct }) {
  if (!Number.isFinite(contractsPct) || !Number.isFinite(pricePct)) return null;
  const c = contractsPct / 100, p = pricePct / 100;
  const notionalPct = ((1 + c) * (1 + p) - 1) * 100;
  const magnitude = Math.abs(pricePct) + Math.abs(contractsPct);
  return {
    notionalPct,
    fromPrice: pricePct,
    fromContracts: contractsPct,
    // (1+c)(1+p) is not c+p; the remainder is small but it is not zero and
    // pretending otherwise is how the two stop reconciling on big moves.
    cross: notionalPct - pricePct - contractsPct,
    priceShare: magnitude > 0 ? Math.abs(pricePct) / magnitude : null
  };
}

// The comparison, in words, for anything a person reads.
export function formatOiVsPrice(move, { decisive = OI_DECISIVE_CONTRACTS_PCT } = {}) {
  const d = decomposeOi({ contractsPct: move.oiChangePct, pricePct: move.priceChangePct });
  if (!d) {
    return move.oiChangePct == null
      ? 'Open interest over the same span: not measurable.'
      : `Open interest over the same span: ${formatPct(move.oiChangePct, 2)} in contracts. `
        + 'Price over that same span was not measurable, so the two cannot be compared here.';
  }
  const lines = [
    `Open interest over the same span: ${formatPct(d.fromContracts, 2)} in contracts (positions), `
      + `against a price move of ${formatPct(d.fromPrice, 2)} over that same span.`,
    // Phrased as a contribution rather than "X of that is price", which goes
    // wrong whenever contracts move against price: the price part can then
    // exceed the dollar total, and "but +4.23% of +4.07%" reads as nonsense.
    `In dollars open interest reads ${formatPct(d.notionalPct, 2)}. Dollar open interest is `
      + 'contracts times price, so that figure is the two of them combined: price contributed '
      + `${formatPct(d.fromPrice, 2)} and positions contributed ${formatPct(d.fromContracts, 2)}. `
      + 'It moves when price moves even if nobody opens or closes anything.'
  ];
  if (Math.abs(d.fromContracts) < decisive) {
    lines.push(`Position count barely changed (${formatPct(d.fromContracts, 2)}, under the `
      + `${decisive}% the classifier needs), so this move is price, not positioning.`);
  } else {
    lines.push(`Position count moved ${formatPct(d.fromContracts, 2)} on its own, which is a real `
      + `change in how much is open, not a restatement of the price.`);
  }
  return lines.join('\n');
}

// Given a symbol's recent ticks, is a move in progress, and what is its shape?
export function detectMove(ticks, { triggerPct = MOVE_PCT_TRIGGER, lookbackMin = MOVE_LOOKBACK_MIN } = {}) {
  if (!ticks || ticks.length < 3) return null;
  const now = ticks[ticks.length - 1];
  const cutoff = now.ts - lookbackMin * 60000;
  const window = ticks.filter((t) => t.ts >= cutoff && t.mark_price > 0);
  if (window.length < 3) return null;

  const first = window[0];
  // Direction comes from TIME ORDER, not from comparing magnitudes.
  //
  // The obvious-looking version — compute (low/high - 1) and (high/low - 1)
  // and take whichever is bigger — is broken, and a unit test caught it
  // classifying a 100 -> 94 collapse as an UP move. Both quantities are
  // derived from the same pair, and (high/low - 1) always exceeds
  // |low/high - 1| for any high > low, so the down branch was effectively
  // unreachable. What actually distinguishes the two cases is whether the low
  // came after the high (a drop) or the high came after the low (a spike).
  let hiIdx = 0, loIdx = 0;
  for (let k = 1; k < window.length; k++) {
    if (window[k].mark_price > window[hiIdx].mark_price) hiIdx = k;
    if (window[k].mark_price < window[loIdx].mark_price) loIdx = k;
  }
  const high = window[hiIdx].mark_price, low = window[loIdx].mark_price;

  let direction = null, refPrice = null, extremePrice = null, movePct = null, refIdx = null;
  if (loIdx > hiIdx) {
    const pct = ((low / high) - 1) * 100;
    if (pct > -triggerPct) return null;
    direction = 'down'; refPrice = high; extremePrice = low; movePct = pct; refIdx = hiIdx;
  } else if (hiIdx > loIdx) {
    const pct = ((high / low) - 1) * 100;
    if (pct < triggerPct) return null;
    direction = 'up'; refPrice = low; extremePrice = high; movePct = pct; refIdx = loIdx;
  } else return null;   // single flat point: no excursion to speak of

  // Anchor the open-interest change to the MOVE's own window, not the sliding
  // sample window's first tick. The two are different spans, and the old code
  // used the second while reporting it as the first: "open interest rose 4.0%
  // through a 4.1% spike" was comparing an OI reading from before the move
  // began against one from after it, on a window whose start crept forward
  // every 20 seconds.
  const refTick = window[refIdx];
  const oiChangePct = (refTick.oi_contracts > 0 && now.oi_contracts > 0)
    ? ((now.oi_contracts / refTick.oi_contracts) - 1) * 100 : null;
  // Kept so the two can be compared wherever open interest is reported, and
  // never to classify on.
  const oiNotionalChangePct = (refTick.oi_usd > 0 && now.oi_usd > 0)
    ? ((now.oi_usd / refTick.oi_usd) - 1) * 100 : null;
  // Price over the SAME span the open interest was measured across. This is
  // deliberately not movePct: that is the excursion from the reference extreme
  // to the furthest point reached, which is a different quantity over a
  // different window and will not reconcile against the OI figures.
  const priceChangePct = (refTick.mark_price > 0 && now.mark_price > 0)
    ? ((now.mark_price / refTick.mark_price) - 1) * 100 : null;

  return {
    direction, refPrice, extremePrice, movePct,
    oiChangePct, oiNotionalChangePct, priceChangePct,
    refTs: refTick.ts, firstTs: first.ts, lastTs: now.ts,
    // Identity of the MOVE, stable while the same reference extreme stands,
    // rather than of the sample window that happened to observe it.
    episodeId: `${direction}|${refTick.ts}`,
    classification: classifyMove(oiChangePct)
  };
}

// Should this detection interrupt someone? Pure, so the flood that prompted it
// is a test case rather than something only production can reveal.
// `last` is the previously alerted move for this symbol, or null.
//
// triggerPct is this coin's alert trigger (alertTriggerPct); a re-alert on the
// same move needs it to have gone a further trigger's worth (never less than
// extensionPct). Whatever the reason, no coin gets more than `cap` alerts in
// `capWindowMin`; `last.recent` carries the times of the alerts in that window.
export function shouldAlert(last, move, nowMs, {
  cooldownMin = ALERT_COOLDOWN_MIN, extensionPct = ALERT_EXTENSION_PCT, triggerPct = MOVE_PCT_TRIGGER,
  cap = ALERT_CAP, capWindowMin = ALERT_CAP_WINDOW_MIN
} = {}) {
  if (!move) return { alert: false, reason: 'no move' };
  if (Math.abs(move.movePct) < triggerPct) {
    return { alert: false, reason: `under this coin's ${triggerPct.toFixed(1)}% alert trigger` };
  }
  const verdict = shouldAlertUncapped(last, move, nowMs, { cooldownMin, extensionPct: Math.max(extensionPct, triggerPct) });
  if (!verdict.alert) return verdict;
  const recent = recentAlerts(last, nowMs, capWindowMin);
  if (recent.length >= cap) {
    return { alert: false, reason: `cap: ${recent.length} alerts for this coin in the last ${capWindowMin / 60}h` };
  }
  return verdict;
}

export function recentAlerts(last, nowMs, capWindowMin = ALERT_CAP_WINDOW_MIN) {
  const times = Array.isArray(last?.recent) ? last.recent
    : (Number.isFinite(last?.alertedAtMs) ? [last.alertedAtMs] : []);
  return times.filter((t) => Number.isFinite(t) && nowMs - t < capWindowMin * 60000);
}

function shouldAlertUncapped(last, move, nowMs, { cooldownMin, extensionPct }) {
  if (!last) return { alert: true, reason: 'first alert for this symbol' };
  if (last.episodeId === move.episodeId) {
    // Same move, still running. The only thing worth saying again is that it
    // has gone materially further than when we last spoke.
    const extended = Math.abs(move.movePct) - Math.abs(last.movePct);
    if (extended >= extensionPct) return { alert: true, reason: `same move, extended ${extended.toFixed(1)} points further` };
    return { alert: false, reason: 'same move, no material extension' };
  }
  const ageMin = (nowMs - last.alertedAtMs) / 60000;
  if (ageMin >= cooldownMin) return { alert: true, reason: `new move, ${ageMin.toFixed(0)}min since last alert` };
  const extended = Math.abs(move.movePct) - Math.abs(last.movePct);
  if (extended >= extensionPct) return { alert: true, reason: `new move inside cooldown but ${extended.toFixed(1)} points larger` };
  return { alert: false, reason: `within ${cooldownMin}min cooldown` };
}

// Every coin the phone follows keeps continuous coverage even when it leaves
// the highest-OI ranking. One list (push-policy.js), so the two cannot drift:
// NEAR was followed here without being guaranteed. Same request budget.
export const ALWAYS_TRACKED_OI = Object.freeze([...FOLLOWED]);

// Binance quotes some perpetuals per 1,000 or 1,000,000 coins. PEPE held a slot
// for months while every request for "PEPEUSDT" failed. Ticks are stored per
// coin (price divided, contracts multiplied); the dollar figure is the same.
export function contractFor(symbol) {
  const venue = venueSymbol(symbol), scaled = venue !== `${symbol}USDT`;
  return { venue, scaled, mult: !scaled ? 1 : venue.startsWith('1000000') || venue.startsWith('1M') ? 1e6 : 1e3 };
}
export function selectOiWatchlist(rankedSymbols, limit = 40) {
  const cap = Math.max(ALWAYS_TRACKED_OI.length, Number.isFinite(limit) ? Math.floor(limit) : 40);
  return [...new Set([...ALWAYS_TRACKED_OI, ...rankedSymbols])].slice(0, cap);
}

async function watchlist() {
  if (process.env.OI_SAMPLE_SYMBOLS) {
    return process.env.OI_SAMPLE_SYMBOLS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  // The liquid head by recent open interest — where a flush is both most
  // likely to be tradeable and most likely to matter.
  // Same planner trap as the oi_tick seed below: D1 walked the (symbol, date)
  // primary key to avoid sorting for GROUP BY and read the whole table on every
  // firing. Production comparison 2026-09-30: the identical 40 symbols in the
  // identical order, 223,468 -> 6,935 rows read, 63 -> 5 ms.
  const rows = await d1(env,
    `SELECT symbol FROM derivatives_daily INDEXED BY idx_derivatives_daily_date
     WHERE date >= date('now','-14 day')
     GROUP BY symbol ORDER BY AVG(oi_usd_close) DESC LIMIT ?`, [MAX_SYMBOLS]);
  return selectOiWatchlist(rows.map((r) => r.symbol), MAX_SYMBOLS);
}

// Scores events whose recovery window has closed, against the outcome the
// classification PREDICTED. This is what turns the classifier from an in-sample
// study into something with a live track record — and it is the precondition
// for ever letting it size a real order. Without it the system would keep
// generating confident plans and never learn whether any of them were right.
//
// Resolution is by price only. It does not know or care whether a trade was
// taken; it measures what the setup did.
export const RESOLVE_AFTER_MIN = 30;

// What reaches D1. Measured 2026-10-04: this table was the largest writer in
// the account, ~570k billed row writes a day (insert + ts index + the retention
// delete), about 30% of the total and the reason the month ran past the 50M
// included writes. The classifier never needed it at 20 seconds: detection runs
// on the in-memory history. The stored copy serves the next firing's seed, the
// 30-minute scoring of an event, the market-explanation panel and the audits.
//
// So: one tick per symbol per minute, and every tick for a symbol that has made
// a half-trigger excursion, held for as long as an event from it can still be
// scored. A real flush keeps its full-resolution path; a quiet tape costs a third.
export const TICK_PERSIST_EVERY_SEC = 60;
export const HOT_EXCURSION_PCT = MOVE_PCT_TRIGGER / 2;
export const HOT_HOLD_MIN = MOVE_LOOKBACK_MIN + RESOLVE_AFTER_MIN;

export function shouldPersistTick(row, { lastPersistedTs = null, hotUntilTs = null } = {},
  everySec = TICK_PERSIST_EVERY_SEC) {
  if (hotUntilTs != null && row.ts <= hotUntilTs) return true;
  return lastPersistedTs == null || row.ts - lastPersistedTs >= everySec * 1000;
}

// Called after the tick has joined the symbol's history. Returns the new hold.
export function updateHotUntil(history, hotUntilTs = null) {
  const now = history && history.length ? history[history.length - 1].ts : null;
  if (now == null) return hotUntilTs;
  return detectMove(history, { triggerPct: HOT_EXCURSION_PCT })
    ? Math.max(hotUntilTs ?? 0, now + HOT_HOLD_MIN * 60000)
    : hotUntilTs;
}

async function resolveMaturedEvents() {
  const cutoffTs = Date.now() - RESOLVE_AFTER_MIN * 60000;
  const pending = await d1(env,
    `SELECT id, symbol, direction, first_ts, ref_price, extreme_price, classification, expected_recovery
     FROM flush_event WHERE resolved_at IS NULL AND first_ts <= ? LIMIT 50`, [cutoffTs]);
  if (!pending.length) return 0;

  let n = 0;
  for (const e of pending) {
    // The best price reached in the window after the move, from our own ticks.
    const after = await d1(env,
      'SELECT mark_price FROM oi_tick WHERE symbol = ? AND ts > ? AND ts <= ? ORDER BY ts',
      [e.symbol, e.first_ts, e.first_ts + RESOLVE_AFTER_MIN * 60000]);
    if (after.length < 3) {
      // Not enough of our own samples to judge — mark it resolved with a note
      // rather than leaving it pending forever and silently inflating the
      // "awaiting outcome" count.
      await d1(env, 'UPDATE flush_event SET resolved_at = ?, notes = ? WHERE id = ?',
        [new Date().toISOString(), 'insufficient tick coverage to score', e.id]);
      n++;
      continue;
    }
    const prices = after.map((r) => r.mark_price).filter((p) => p > 0);
    const isDip = e.direction === 'down';
    const best = isDip ? Math.max(...prices) : Math.min(...prices);
    const span = e.ref_price - e.extreme_price;
    const actual = span !== 0 ? (best - e.extreme_price) / span : null;
    const last = prices[prices.length - 1];
    const fwd1h = e.ref_price > 0 ? ((last / e.ref_price) - 1) * 100 : null;
    await d1(env,
      'UPDATE flush_event SET resolved_at = ?, actual_recovery = ?, fwd_1h_pct = ? WHERE id = ?',
      [new Date().toISOString(), actual, fwd1h, e.id]);
    n++;
    const err = (actual != null && e.expected_recovery != null)
      ? ` (expected ${(e.expected_recovery * 100).toFixed(0)}%, got ${(actual * 100).toFixed(0)}%)` : '';
    console.log(`  RESOLVED ${e.symbol} ${e.classification}${err}`);
  }
  return n;
}

async function main() {
  requireEnv();
  try { await fapi('/fapi/v1/time'); }
  catch (e) { console.error(String(e && e.message)); process.exit(2); }

  const symbols = await watchlist();
  console.log(`oi-sampler: ${symbols.length} symbols, every ${INTERVAL_SEC}s for ${DURATION_MIN}min`);

  // Seed from what is already stored so a move that began during the previous
  // firing is still visible in this one — otherwise every restart is blind for
  // the first lookback window.
  const seedFrom = Date.now() - (MOVE_LOOKBACK_MIN + 2) * 60000;
  // Use the existing timestamp index before sorting the small recent window.
  // D1 otherwise chose the (symbol, ts) primary-key index to satisfy ORDER BY
  // and scanned the full retained history. The 2026-09-29 production read-only
  // comparison returned identical 1,325 rows: 1,165,225 -> 2,650 rows read and
  // 892 -> 8 ms. Sampling, retention and the seed's contents are unchanged.
  const seed = await d1(env,
    'SELECT symbol, ts, oi_usd, mark_price FROM oi_tick INDEXED BY idx_oi_tick_ts WHERE ts >= ? ORDER BY symbol, ts', [seedFrom]);
  const history = new Map(symbols.map((s) => [s, []]));
  for (const r of seed) if (history.has(r.symbol)) history.get(r.symbol).push(r);
  const persistState = new Map(symbols.map((s) => {
    const h = history.get(s);
    return [s, { lastPersistedTs: h.length ? h[h.length - 1].ts : null, hotUntilTs: updateHotUntil(h) }];
  }));
  // An event from the previous firing is still being scored for HOT_HOLD_MIN.
  const recentEvents = await d1(env, 'SELECT symbol, MAX(first_ts) AS first_ts FROM flush_event WHERE first_ts >= ? GROUP BY symbol',
    [Date.now() - HOT_HOLD_MIN * 60000]);
  for (const e of recentEvents) {
    const s = persistState.get(e.symbol);
    if (s) s.hotUntilTs = Math.max(s.hotUntilTs ?? 0, Number(e.first_ts) + HOT_HOLD_MIN * 60000);
  }

  // Each coin's alert trigger for this firing, from its recent hourly swings.
  // One klines request per symbol per firing (weight 2); a failure leaves that
  // coin on the 4% floor.
  const triggers = new Map();
  await Promise.all(symbols.map(async (symbol) => {
    try {
      const k = await fapi('/fapi/v1/klines', { symbol: contractFor(symbol).venue, interval: '1h', limit: ALERT_VOL_HOURS + 2 });
      const nowTs = Date.now();
      const closes = (Array.isArray(k) ? k : []).filter((x) => Number(x[6]) < nowTs).slice(-(ALERT_VOL_HOURS + 1)).map((x) => Number(x[4]));
      triggers.set(symbol, alertTriggerPct(recentSdPct(closes)));
    } catch { triggers.set(symbol, MOVE_PCT_TRIGGER); }
  }));
  const raised = [...triggers].filter(([, t]) => t > MOVE_PCT_TRIGGER).sort((a, b) => b[1] - a[1]);
  if (raised.length) console.log(`alert triggers above ${MOVE_PCT_TRIGGER}%: ${raised.map(([s, t]) => `${s} ${t.toFixed(1)}%`).join(', ')}`);

  const deadline = Date.now() + DURATION_MIN * 60000;
  const announced = new Set();
  const alertState = await loadAlertState(symbols);
  let samples = 0, persisted = 0, detections = 0;

  while (Date.now() < deadline) {
    const started = Date.now();
    const batch = [];
    await Promise.all(symbols.map(async (symbol) => {
      const { venue, mult } = contractFor(symbol);
      try {
        const [oi, mark] = await Promise.all([
          fapi('/fapi/v1/openInterest', { symbol: venue }),
          fapi('/fapi/v1/premiumIndex', { symbol: venue })
        ]);
        const contracts = Number(oi.openInterest) * mult;
        const price = Number(mark.markPrice) / mult;
        const ts = Number(oi.time);
        if (!(contracts > 0) || !(price > 0) || !Number.isFinite(ts)) return;
        samples++;
        const row = { symbol, ts, oi_contracts: contracts, oi_usd: contracts * price, mark_price: price };
        const h = history.get(symbol);
        h.push(row);
        while (h.length && h[0].ts < ts - (MOVE_LOOKBACK_MIN + 5) * 60000) h.shift();
        const ps = persistState.get(symbol);
        ps.hotUntilTs = updateHotUntil(h, ps.hotUntilTs);
        if (shouldPersistTick(row, ps)) { batch.push(row); ps.lastPersistedTs = ts; }
      } catch { /* one symbol failing must not stop the sweep */ }
    }));
    persisted += batch.length;

    if (batch.length) {
      const statements = chunk(batch, 20).map((g) => ({
        sql: 'INSERT OR REPLACE INTO oi_tick (symbol, ts, oi_contracts, oi_usd, mark_price) VALUES '
          + g.map(() => '(?, ?, ?, ?, ?)').join(', '),
        params: g.flatMap((r) => [r.symbol, r.ts, r.oi_contracts, r.oi_usd, r.mark_price])
      }));
      for (const grp of chunk(statements, 40)) await d1Batch(env, grp);
    }

    for (const symbol of symbols) {
      // Scaled contracts are sampled, not classified: flush_event feeds the flush
      // trader, whose input does not change before the owner's decision (L18).
      if (contractFor(symbol).scaled) continue;
      const move = detectMove(history.get(symbol));
      if (!move) continue;
      // One row per MOVE. Keying on the reference extreme instead of the
      // sliding window's first tick is what stops 262 rows being written for
      // one BTW move, as happened on 2026-09-13.
      const id = `${symbol}|${move.episodeId}`;
      const nowMs = Date.now();
      if (!announced.has(id)) {
        announced.add(id);
        detections++;
        await d1(env,
          `INSERT OR IGNORE INTO flush_event
           (id, symbol, direction, detected_at, first_ts, ref_price, extreme_price, move_pct,
            oi_change_pct, oi_notional_change_pct, price_change_pct,
            classification, expected_recovery, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, symbol, move.direction, new Date(nowMs).toISOString(), move.refTs,
           move.refPrice, move.extremePrice, move.movePct,
           // All three over the identical span, so the row reconciles by
           // 1 + notional = (1 + contracts)(1 + price) and the dollar figure
           // can never again be read without the price move beside it.
           move.oiChangePct, move.oiNotionalChangePct, move.priceChangePct,
           move.classification, EXPECTED_RECOVERY[move.classification] ?? null, null]);
        const plan = planEntry({ ...move, symbol });
        const n2 = (v) => (v == null ? 'n/a' : `${v.toFixed(2)}%`);
        console.log(`  FLUSH ${symbol} ${move.direction} ${move.movePct.toFixed(2)}% `
          + `OI ${n2(move.oiChangePct)} contracts vs price ${n2(move.priceChangePct)} `
          + `over the same span (in dollars OI reads ${n2(move.oiNotionalChangePct)}) `
          + `-> ${move.classification}`);
        console.log(plan.ok ? `    PLAN ${plan.side} entry ${plan.entryPrice.toPrecision(6)} `
          + `stop ${plan.stopPrice.toPrecision(6)} target ${plan.targetPrice.toPrecision(6)} `
          + `max ${plan.maxLeverage}x, hold <=${plan.maxHoldMinutes}m`
          : `    NO TRADE: ${plan.reason}`);
      }

      // Whether to interrupt someone is a separate decision from whether to
      // record. Recording is cheap and wants every distinct move; alerting is
      // expensive to the reader and wants only material ones.
      const last = alertState.get(symbol);
      const verdict = shouldAlert(last, move, nowMs, { triggerPct: triggers.get(symbol) ?? MOVE_PCT_TRIGGER });
      if (!verdict.alert || !FOLLOWED.has(symbol)) continue;   // recorded either way; the phone hears of followed coins
      const { title, body } = buildAlert(symbol, move, history.get(symbol), nowMs);
      console.log(`    ALERT (${verdict.reason}): ${title}`);
      if (!await pushAlert({ title, body, up: move.direction === 'up' })) continue;
      const record = { episodeId: move.episodeId, movePct: move.movePct, alertedAtMs: nowMs,
        recent: [...recentAlerts(last, nowMs), nowMs] };
      alertState.set(symbol, record);
      await saveAlertState(symbol, record, new Date(nowMs).toISOString());
    }

    const elapsed = Date.now() - started;
    await sleep(Math.max(0, INTERVAL_SEC * 1000 - elapsed));
  }

  const scored = await resolveMaturedEvents();
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  await d1(env, 'DELETE FROM oi_tick WHERE ts < ?', [cutoff]);
  console.log(`done: ${samples} samples (${persisted} stored), ${detections} events detected, ${scored} resolved`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
