// Push notifications via ntfy.sh (https://ntfy.sh) -- a free, signup-free
// pub/sub notification service. The destination is just a topic name kept
// in the NTFY_TOPIC secret; the user subscribes to it via the ntfy app or
// a browser (https://ntfy.sh/<topic>). User-requested 2026-08-24: alert on
// a peak/bottom signal, and immediately on disruptive/extremely good news
// (hacks, major contracts/deals/policy).
//
// env.NTFY_TOPIC unset is treated as "notifications not yet configured" --
// every exported function here silently no-ops rather than throwing,
// matching this project's established pattern for an optional,
// user-provided credential (CMC_API_KEY, CRYPTOPANIC_API_TOKEN).
import { d1, chunk } from './d1-client.mjs';
import { summarise, changeLadder, formatSummary, formatPct, formatPrice } from './price-change.mjs';
import { batchPushes } from './push-batch.mjs';
import { OUTCOME_MODEL_VERSION, OUTCOME_LABEL_VERSION, WEIGHT_INDEPENDENT_MODEL_VERSIONS, loadDirectionBaselines } from './reliability.mjs';
import { MIN_RELIABILITY_SAMPLES, currentSignalConfidence, noSkillBaseline, skillOverBaseline } from '../worker.js';

const NTFY_TIMEOUT_MS = 10000;
const CONFIDENT_MOVE_ALERTS_PER_RUN = 5;
const REVERSAL_ALERT_COOLDOWN_HOURS = 6;

function fmtAlertPrice(v) {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 1) return Number(v).toFixed(2);
  if (abs >= 0.1) return Number(v).toFixed(4);
  return Number(v).toFixed(6);
}

async function sendNtfy(topic, { title, message, priority = 'default', tags = [], click }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), NTFY_TIMEOUT_MS);
  try {
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Title': title,
        'Priority': priority,
        ...(tags.length ? { Tags: tags.join(',') } : {}),
        ...(click ? { Click: click } : {})
      },
      body: message,
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  } finally {
    clearTimeout(t);
  }
}

// Sends a notification only if (kind, symbol)'s dedup value has genuinely
// changed since the last one sent for it -- so a state that just KEEPS
// holding (the same hack record seen again tomorrow, the same reversal
// direction still active next hour) doesn't re-notify every single run,
// only a real change does. `value` should be something that's guaranteed
// to differ between two genuinely distinct occurrences (a hack's own
// (date, description) key; a reversal transition's own run_at) and
// IDENTICAL between repeated observations of the exact same occurrence.
// Returns true only if a notification was actually sent.
//
// Also appends to notification_log -- a real, permanent history of every
// notification ever sent, distinct from notification_state's own
// current-value-only, no-history design (see that table's own docs).
// User-requested 2026-08-24: an RSS feed "on the side" for news/alerts,
// which needs an actual list to read from, not just the latest dedup
// state per (kind, symbol) — see the Worker's /api/feed route.
export async function notifyOnChange(env, kind, symbol, value, notification, nowIso) {
  if (!env.NTFY_TOPIC) return false;
  if (!(await isNewNotification(env, kind, symbol, value))) return false;
  await sendNtfy(env.NTFY_TOPIC, notification);
  await recordNotification(env, kind, symbol, value, notification, nowIso);
  return true;
}

// The two halves of notifyOnChange, for a caller that sends several coins'
// alerts as one push (checkAndNotifySuddenMoves): the same dedup read, and the
// same per-coin state and log rows once the push has gone out.
async function isNewNotification(env, kind, symbol, value) {
  const existing = await d1(env, 'SELECT last_value FROM notification_state WHERE kind = ? AND symbol = ?', [kind, symbol]);
  return !(existing.length && existing[0].last_value === value);
}

async function recordNotification(env, kind, symbol, value, notification, nowIso) {
  await d1(env, `
    INSERT INTO notification_state (kind, symbol, last_value, last_sent_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (kind, symbol) DO UPDATE SET last_value = excluded.last_value, last_sent_at = excluded.last_sent_at
  `, [kind, symbol, value, nowIso]);
  await d1(env, `
    INSERT INTO notification_log (kind, symbol, title, message, priority, click_url, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [kind, symbol, notification.title, notification.message, notification.priority || 'default', notification.click || null, nowIso]);
}

async function setNotificationState(env, kind, symbol, value, nowIso) {
  await d1(env, `
    INSERT INTO notification_state (kind, symbol, last_value, last_sent_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (kind, symbol) DO UPDATE SET last_value = excluded.last_value, last_sent_at = excluded.last_sent_at
  `, [kind, symbol, value, nowIso]);
}

// Fresh reversal detection: technique_id='reversal' composite votes are
// already logged every hourly build (same technique_votes table every
// other technique uses, see logRun/evaluateMatured) -- this reads just
// the last couple of hours of them (NOT a deep rescan -- see
// detectAndLogCallFlips' own 200h-vs-8h lesson, 2026-08-22, for exactly
// why that would be a real, avoidable cost) and finds symbols whose
// LATEST vote is a fresh bottom/peak (dir 1 or -1) that the IMMEDIATELY
// PRECEDING vote wasn't already -- a transition, not a level. A symbol
// that returns to neutral and later bottoms again correctly re-alerts
// (there's no "already alerted this direction" memory beyond the
// adjacent pair), while a bottom that just keeps holding hour after hour
// does not spam. `lookbackHours` needs only to comfortably span 2-3 real
// build cycles.
// Chooses an exact-horizon, exact-direction reversal record only when its
// conservative lower bound clears that market's measured no-skill baseline.
// Rows come from forecast_outcomes, whose windows are non-overlapping; this is
// intentionally not compatible with the old pooled 24h+168h counter.
export function selectReliableReversalEvidence(rows, baselines, assetClass, symbol, dir) {
  const qualified = [];
  for (const row of rows || []) {
    if (row.asset_class !== assetClass || row.symbol !== symbol || Number(row.dir) !== Number(dir)) continue;
    if (!Number.isFinite(Number(row.correct)) || Number(row.total) < MIN_RELIABILITY_SAMPLES) continue;
    const horizonHours = Number(row.horizon_hours);
    const baseline = noSkillBaseline(baselines && baselines[`${assetClass}|${horizonHours}`], dir === 1 ? 1 : 0, dir === -1 ? 1 : 0);
    const skill = skillOverBaseline(Number(row.correct), Number(row.total), baseline);
    if (!skill || !skill.significant || skill.lowerEdge <= 0) continue;
    qualified.push({ ...row, horizon_hours: horizonHours, ...skill });
  }
  qualified.sort((a, b) => b.lowerEdge - a.lowerEdge || a.horizon_hours - b.horizon_hours);
  return qualified[0] || null;
}

export async function checkAndNotifyReversals(env, nowIso, lookbackHours = 6,
  { loadBaselines = () => loadDirectionBaselines(env) } = {}) {
  if (!env.NTFY_TOPIC) return 0;
  const cutoff = new Date(new Date(nowIso).getTime() - lookbackHours * 3600 * 1000).toISOString();
  const rows = await d1(env, `
    SELECT symbol, asset_class, run_at, dir FROM technique_votes
    WHERE technique_id = 'reversal' AND run_at >= ? AND run_at <= ?
      AND EXISTS (SELECT 1 FROM forecast_run_versions v
                  WHERE v.run_at = technique_votes.run_at AND v.model_version = ?)
    ORDER BY symbol, run_at
  `, [cutoff, nowIso, OUTCOME_MODEL_VERSION]);

  const bySymbol = {};
  for (const r of rows) (bySymbol[`${r.asset_class}|${r.symbol}`] ??= { symbol: r.symbol, assetClass: r.asset_class, rows: [] }).rows.push(r);

  const fresh = [];
  for (const { symbol, assetClass, rows: symRows } of Object.values(bySymbol)) {
    if (symRows.length < 2) continue;
    const prev = symRows[symRows.length - 2], cur = symRows[symRows.length - 1];
    const beforePrev = symRows.length >= 3 ? symRows[symRows.length - 3] : null;
    // One full subsequent build must confirm the same side. This turns a
    // one-hour PEPE-style up/down whipsaw into an invalidated research event,
    // not a stream of categorical "bottomed / peaked" alerts.
    if ((cur.dir === 1 || cur.dir === -1) && cur.dir === prev.dir && (!beforePrev || beforePrev.dir !== cur.dir)) {
      fresh.push({ symbol, assetClass, dir: cur.dir, runAt: cur.run_at });
    }

  }
  if (!fresh.length) return 0;

  const symbols = fresh.map((f) => f.symbol);
  const placeholders = symbols.map(() => '?').join(',');
  const priceNow = {};
  const priceRows = await d1(env, `SELECT symbol, asset_class, price FROM asset_price_log
    WHERE symbol IN (${placeholders}) AND run_at >= ? AND run_at <= ? ORDER BY run_at DESC`, [...symbols, cutoff, nowIso]);
  for (const r of priceRows) {
    const key = `${r.asset_class}|${r.symbol}`;
    if (!(key in priceNow)) priceNow[key] = r.price;
  }

  const relRows = await d1(env, `
    SELECT symbol, asset_class, dir, horizon_minutes / 60 AS horizon_hours,
           SUM(correct) AS correct, COUNT(*) AS total
    FROM forecast_outcomes
    WHERE series_kind = 'technique' AND series_key = 'reversal'
      AND aggregated = 1 AND symbol IN (${placeholders})
      AND model_version IN (${WEIGHT_INDEPENDENT_MODEL_VERSIONS.map(() => '?').join(',')}) AND label_version = ?
    GROUP BY symbol, asset_class, dir, horizon_minutes
  `, [...symbols, ...WEIGHT_INDEPENDENT_MODEL_VERSIONS, OUTCOME_LABEL_VERSION]);
  const baselines = await loadBaselines();
  const stateRows = await d1(env, `SELECT symbol, last_sent_at FROM notification_state WHERE kind = 'reversal' AND symbol IN (${placeholders})`, symbols);
  const lastSent = Object.fromEntries(stateRows.map((row) => [row.symbol, Date.parse(row.last_sent_at)]));

  let sent = 0;
  for (const f of fresh) {
    if (Number.isFinite(lastSent[f.symbol]) && Date.parse(nowIso) - lastSent[f.symbol] < REVERSAL_ALERT_COOLDOWN_HOURS * 3600 * 1000) continue;
    const evidence = selectReliableReversalEvidence(relRows, baselines, f.assetClass, f.symbol, f.dir);
    if (!evidence) continue; // thin/unproven means wait and keep learning, not alert with an invented claim
    const price = priceNow[`${f.assetClass}|${f.symbol}`];
    const label = f.dir === 1 ? 'bottom' : 'top';
    const emoji = f.dir === 1 ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend';
    const horizonLabel = evidence.horizon_hours === 24 ? '24h' : `${Math.round(evidence.horizon_hours / 24)}d`;
    const checkpoint = new Date(Date.parse(f.runAt) + evidence.horizon_hours * 3600 * 1000).toISOString();
    const notified = await notifyOnChange(env, 'reversal', f.symbol, `${f.dir}@${f.runAt}`, {
      title: `${f.symbol}: possible ${label} reversal watch`,
      message: `${f.symbol} (${f.assetClass}) produced a two-build ${label}-reversal setup` + (price != null ? ` near ${fmtAlertPrice(price)}` : '') + `. Its same-direction ${horizonLabel} record is ${Math.round(evidence.accuracy * 100)}% across ${evidence.total} non-overlapping outcomes; the conservative lower estimate is ${Math.round((evidence.lowerEdge + evidence.baseline) * 100)}% versus a ${Math.round(evidence.baseline * 100)}% no-skill baseline. This does not identify the exact ${label}. Next evaluation checkpoint: ${checkpoint}. No validated target or invalidation level is available, so wait for price/volume confirmation rather than treating this as an entry.`,
      priority: 'default',
      tags: [emoji],
      click: 'https://frontiercapitalsignals.com/signals/'
    }, nowIso);
    if (notified) sent++;
  }
  return sent;
}

// Alert only on entry into a coiled state; dedup prevents hourly spam while
// the same consolidation remains active.
export async function checkAndNotifyConsolidations(env, nowIso, lookbackHours = 4) {
  if (!env.NTFY_TOPIC) return 0;
  const cutoff = new Date(new Date(nowIso).getTime() - lookbackHours * 3600 * 1000).toISOString();
  const rows = await d1(env, `SELECT symbol, asset_class, run_at, dir FROM technique_votes WHERE technique_id = 'accum' AND run_at >= ? ORDER BY symbol, run_at`, [cutoff]);
  const bySymbol = {};
  for (const r of rows) (bySymbol[r.symbol] ??= { assetClass: r.asset_class, rows: [] }).rows.push(r);
  let sent = 0;
  for (const [symbol, rec] of Object.entries(bySymbol)) {
    if (rec.rows.length < 2) continue;
    const prev = rec.rows[rec.rows.length - 2], cur = rec.rows[rec.rows.length - 1];
    if (![1, -1].includes(cur.dir) || cur.dir === prev.dir) continue;
    const direction = cur.dir === 1 ? 'upside' : 'downside';
    if (await notifyOnChange(env, 'consolidation', symbol, `${cur.dir}@${cur.run_at}`, {
      title: `${symbol}: consolidation detected`,
      message: `${symbol} (${rec.assetClass}) entered a coiled range with ${direction} volume bias. Watch for a confirmed break; this is not a trade recommendation.`,
      priority: 'default', tags: ['hourglass_flowing_sand'],
      click: 'https://frontiercapitalsignals.com/signals/'
    }, nowIso)) sent++;
  }
  return sent;
}

// Reads the per-asset composite record at each fixed maturity horizon after
// this run has evaluated due outcomes. Alerting deliberately does not reuse a
// broader presentation score: range containment and pivot accuracy are useful
// dashboard context but are not evidence that THIS directional composite call
// will be right.
async function loadCompositeRecordsForAlerts(env, signals) {
  const symbols = [...new Set(signals.map((s) => s.symbol).filter(Boolean))];
  const out = {};
  for (const batch of chunk(symbols, 80)) {
    const placeholders = batch.map(() => '?').join(',');
    const rows = await d1(env, `
      SELECT symbol, horizon_hours, correct, total
      FROM technique_reliability
      WHERE technique_id = 'composite'
        AND horizon_hours IN (24, 168)
        AND symbol IN (${placeholders})
    `, batch);
    for (const row of rows) out[`${row.symbol}|${row.horizon_hours}`] = row;
  }
  return out;
}

function alertHorizonHours(signal) {
  return signal && signal.horizon && Number.isFinite(signal.horizon.days)
    ? (signal.horizon.days <= 4 ? 24 : 168)
    : null;
}

// Transition-based alert when the current composite call clears a stricter
// confidence bar than the normal dashboard ranking alone: detailed
// score-calibration plus this asset's own matching-horizon composite history,
// with extra gates on agreement and historical horizon/range basis. State is
// explicitly reset to 'none' when a symbol falls out of this actionable set so
// a later re-entry can alert again without requiring the direction to change.
export async function checkAndNotifyConfidentMoves(env, nowIso, signals, calibration, baselines) {
  if (!env.NTFY_TOPIC || !Array.isArray(signals) || !signals.length) return 0;
  const compositeRecords = await loadCompositeRecordsForAlerts(env, signals);
  const ranked = signals
    .map((s) => {
      const horizonHours = alertHorizonHours(s);
      return {
        signal: s,
        confidence: currentSignalConfidence(s, calibration, horizonHours != null ? compositeRecords[`${s.symbol}|${horizonHours}`] : null, baselines)
      };
    })
    .filter((x) => x.confidence && x.confidence.actionable)
    .sort((a, b) => b.confidence.estimatedWinRate - a.confidence.estimatedWinRate || b.signal.score - a.signal.score || a.signal.symbol.localeCompare(b.signal.symbol));

  const actionable = new Map(ranked.map((x) => [x.signal.symbol, x]));
  const activeRows = await d1(env, 'SELECT symbol, last_value FROM notification_state WHERE kind = ?', ['confidentmove']);
  const priorState = new Map(activeRows.map((row) => [row.symbol, row.last_value]));
  for (const row of activeRows) {
    if (!actionable.has(row.symbol)) await setNotificationState(env, 'confidentmove', row.symbol, 'none', nowIso);
  }

  let sent = 0;
  for (const { signal, confidence } of ranked) {
    const stateValue = String(signal.dir);
    if (priorState.get(signal.symbol) === stateValue) continue;
    // On a cold start several symbols can qualify together. Record lower-ranked
    // entrants as active without sending them, rather than turning the next few
    // runs into a backlog of stale notifications.
    if (sent >= CONFIDENT_MOVE_ALERTS_PER_RUN) {
      await setNotificationState(env, 'confidentmove', signal.symbol, stateValue, nowIso);
      continue;
    }
    const dirLabel = signal.dir === 1 ? 'up' : 'down';
    const agreementPct = Math.round(confidence.agreementRatio * 100);
    const horizon = signal.horizon ? signal.horizon.label : 'next move';
    const calText = confidence.calibration
      ? ` ${confidence.calibration.source === 'asset-class-direction-horizon' ? 'Matching asset-class/direction/horizon' : 'Pooled'} score bucket ${confidence.bucket * 10}-${confidence.bucket * 10 + 9} has a ${Math.round(confidence.calibration.accuracy * 100)}% raw hit rate (${confidence.calibration.samples} calls; conservative lower estimate ${Math.round(confidence.calibration.lowerBound * 100)}%).`
      : '';
    const assetText = confidence.assetCompositeRecord
      ? ` ${signal.symbol}'s own ${confidence.horizonHours || 'matching'}h composite calls have a ${Math.round(confidence.assetCompositeRecord.accuracy * 100)}% raw hit rate over ${confidence.assetCompositeRecord.samples} outcomes (conservative lower estimate ${Math.round(confidence.assetCompositeRecord.lowerBound * 100)}%).`
      : '';
    const priceText = signal.price != null ? ` Current price: ${fmtAlertPrice(signal.price)}.` : '';
    const rangeText = signal.range ? ` Modeled range over ${horizon}: ${fmtAlertPrice(signal.range.low)} to ${fmtAlertPrice(signal.range.high)}.` : '';
    const notified = await notifyOnChange(env, 'confidentmove', signal.symbol, stateValue, {
      title: `${signal.symbol}: confident ${dirLabel} move setup`,
      message: `${signal.symbol} (${signal.asset_class}) has a high-confidence ${dirLabel} setup now: score ${signal.score}, ${signal.agree}/${signal.total} techniques aligned (${agreementPct}%). Conservative reliability estimate ${Math.round(confidence.estimatedWinRate * 100)}%.${priceText}${calText}${assetText}${rangeText} Mechanical model output only, not financial advice.`,
      priority: confidence.estimatedWinRate >= 0.75 ? 'high' : 'default',
      tags: [signal.dir === 1 ? 'rocket' : 'chart_with_downwards_trend'],
      click: 'https://frontiercapitalsignals.com/signals/'
    }, nowIso);
    if (notified) sent++;
  }
  return sent;
}

// What followed past falls of 10%+ in six hours (2026-12-11, owner decision L42,
// fcs-forecasting-lab E054). These replace the words "now reversing", which fired
// whenever the 1, 3, 6 and 24-hour changes disagreed. After a fall that usually
// means the coin is still up on the day, so the fall is a pump being given back,
// and those bounced LESS: higher three days later 38% of the time, against 57%.
// Measured on prices sampled hourly, as production sees them: 22,168 falls (the
// first each day) on every Binance perpetual trading $1M+ a day, delisted
// included, Nov 2022 to Nov 2026. lowerLow: share whose traded low went below the
// lowest HOURLY reading of the six hours (not the true traded low) within three days, by how far back toward the six-hour high it was:
// [up to this far back, share, falls].
export const FALL_EVIDENCE = Object.freeze({
  pump: { n: 5170, higher72: 0.38, lowerLow: [[0.10, 0.99, 4550], [0.25, 0.93, 490], [Infinity, 0.82, 130]] },
  day: { n: 16998, higher72: 0.57, lowerLow: [[0.10, 0.99, 16047], [0.25, 0.68, 657], [Infinity, 0.25, 294]] },
  lowerLowAll: 0.97
});

// The odds were measured on falls of 10%+ over exactly six hours. The detector
// takes the price nearest to six hours back, which can sit up to two hours off,
// so the reading is attached only when the window really is about six hours
// (Codex reviews, 2026-12-12 and 2026-12-21).
export function fallReading(summary, windowHours = 6) {
  // The odds were measured on six-hour falls against the price a day before, so
  // they are quoted only when both anchors sit close to those times.
  if (windowHours !== 6) return null;
  const near = (min, slack) => summary?.rungs?.find((r) => r.minutes === min && Math.abs((r.actualMinutes ?? min) - min) <= slack);
  const day = near(1440, 60), six = near(360, 30);
  const range = summary?.range;
  if (!day || !Number.isFinite(range?.position)) return null;
  if (!(six?.available !== false && Number.isFinite(six?.pct) && six.pct <= -10)) return null;
  const pump = day.pct > 0;
  const e = pump ? FALL_EVIDENCE.pump : FALL_EVIDENCE.day;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const n = e.n.toLocaleString('en-US');
  const [, lower, lowerN] = e.lowerLow.find(([top]) => range.position < top);
  return {
    pump,
    line: pump ? `giving back a pump, still ${formatPct(day.pct)} on the day` : '',
    text: (pump
      ? `Giving back a pump: it is still ${formatPct(day.pct)} on the day. Past falls like this were higher three days later ${pct(e.higher72)} of the time (${n} since late 2022), against ${pct(FALL_EVIDENCE.day.higher72)} when the coin was down on the day too.`
      : `It is down on the day too. Past falls like this were higher three days later ${pct(e.higher72)} of the time (${n} since late 2022), but only 48% in 2026, so treat it as a coin flip.`)
      + ` It has come ${pct(range.position)} of the way back from its ${windowHours}h low to its ${windowHours}h high. From there, the price traded below that low (the lowest hourly reading) within three days ${pct(lower)} of the time${lowerN < 1000 ? ` (only ${lowerN} cases)` : ''}.`
  };
}

// User-requested 2026-08-24, broadening the original "hacked" ask: "any
// breach or negative news that usually disrupts an asset/the entire
// market" -- extremely good news is the flip side of the same request
// ("disruptive OR extremely good news"). DeFiLlama's hacks tracker only
// covers named, matched DeFi exploits (notifyOnNewHacks above); this
// catches the broader case with no news source at all -- a genuinely
// abrupt price move is itself evidence something just happened, whatever
// it is. Reads asset_price_log (already hourly-fresh, already flowing,
// no new fetch) over a short recent window per real tracked asset, and
// separately takes the MEDIAN of those same per-asset moves as a live,
// hourly-fresh market-wide read -- deliberately NOT the existing
// marketReturn/loadMarketReturn (MCAP:TOTAL/BROAD), which only updates
// once a day from the daily job and would describe yesterday's move, not
// "right now," failing this feature's whole point.
//
// Dedup is UTC-date-bucketed (not a true state-transition like
// checkAndNotifyReversals' adjacent-pair check) -- there's no discrete
// per-hour "vote" row here to anchor a precise transition timestamp to,
// only whatever this run happens to compute fresh each time. A date
// bucket means at most one alert per (symbol, direction) per UTC day:
// re-fires on a genuinely new day's move, doesn't spam every run an
// ongoing move keeps qualifying. Simpler than reconstructing a true
// state machine, and lines up with the user's own stated tolerance
// ("max a day or two old") for this alert family specifically.
export async function checkAndNotifySuddenMoves(env, nowIso, windowHours = 6, cryptoThresholdPct = 10, stockThresholdPct = 6, marketThresholdPct = 5, { phoneFor = () => true } = {}) {
  if (!env.NTFY_TOPIC) return 0;
  const nowTs = Date.parse(nowIso), windowMin = windowHours * 60;
  const cutoff = new Date(nowTs - (windowHours + 1) * 3600 * 1000).toISOString();
  const rows = await d1(env, `SELECT symbol, asset_class, run_at, price FROM asset_price_log WHERE run_at >= ? ORDER BY symbol, run_at`, [cutoff]);

  const bySymbol = {};
  for (const r of rows) (bySymbol[r.symbol] ??= { assetClass: r.asset_class, rows: [] }).rows.push(r);

  // One pair of prices for everything the alert says: the newest one, and the
  // one nearest to six hours before it. The oldest price in the window can be
  // seven hours old, and a coin then fired on a move its own ladder denied.
  const moves = []; // { symbol, assetClass, pct, atTs }
  for (const [symbol, { assetClass, rows: symRows }] of Object.entries(bySymbol)) {
    const atTs = Math.max(...symRows.map((r) => Date.parse(r.run_at)));
    if (!(nowTs - atTs <= 2 * 3600 * 1000)) continue; // the newest price is old: no reading, rather than a late one
    const [rung] = changeLadder(symRows, { nowTs: atTs, horizonsMin: [windowMin] });
    if (rung?.available && Number.isFinite(rung.pct)) moves.push({ symbol, assetClass, pct: rung.pct, atTs });
  }
  if (!moves.length) return 0;

  const dateBucket = new Date(nowIso).toISOString().slice(0, 10);
  let sent = 0;

  const cryptoMoves = moves.filter((m) => m.assetClass === 'crypto');
  if (cryptoMoves.length >= 5) {
    const sortedPct = cryptoMoves.map((m) => m.pct).sort((a, b) => a - b);
    const medianPct = sortedPct[Math.floor(sortedPct.length / 2)];
    if (Math.abs(medianPct) >= marketThresholdPct) {
      const dir = medianPct > 0 ? 1 : -1;
      // A refused push must not stop the coins below from being recorded.
      const notified = await notifyOnChange(env, 'marketmove', 'CRYPTO_MARKET', `${dir}@${dateBucket}`, {
        title: dir === 1 ? 'Post-move crypto surge detected' : 'Post-move crypto drop detected',
        message: `Observed after the move: the tracked crypto market's median changed ${formatPct(medianPct)} measured against the price ~${windowHours}h ago (${cryptoMoves.length} assets). This is an anomaly notice, not an advance prediction or entry/exit signal.`,
        priority: 'high',
        tags: [dir === 1 ? 'rocket' : 'chart_with_downwards_trend'],
        click: 'https://frontiercapitalsignals.com/signals/'
      }, nowIso).catch((e) => { console.error(`market move push failed, retried next build: ${e.message || e}`); return false; });
      if (notified) sent++;
    }
  }

  const triggered = moves.filter((m) => Math.abs(m.pct) >= (m.assetClass === 'crypto' ? cryptoThresholdPct : stockThresholdPct));

  // A ladder needs more history than the detection window, but only for the
  // handful of symbols that actually fired. Fetching 24h for the whole universe
  // to serve two alerts would be the expensive way to do this.
  const ladderRows = triggered.length
    ? await d1(env,
        `SELECT symbol, run_at, price FROM asset_price_log
         WHERE run_at >= ? AND symbol IN (${triggered.map(() => '?').join(',')}) ORDER BY symbol, run_at`,
        [new Date(nowTs - 26 * 3600 * 1000).toISOString(), ...triggered.map((m) => m.symbol)])
    : [];
  // Two notes per coin: in the feed, and told on the phone. A refused push
  // leaves only the second one open, so the coin is logged once and told later.
  const stateRows = triggered.length
    ? await d1(env, 'SELECT kind, symbol, last_value FROM notification_state WHERE kind IN (?, ?)', ['suddenmove', 'suddenmove-phone']) : [];
  const noted = new Map(stateRows.map((r) => [`${r.kind}|${r.symbol}`, r.last_value]));
  const seriesBySymbol = {};
  for (const r of ladderRows) (seriesBySymbol[r.symbol] ??= []).push({ ts: Date.parse(r.run_at), price: r.price });

  const pending = [];
  for (const m of triggered) {
    const dir = m.pct > 0 ? 1 : -1;
    // The move that triggered the alert is measured over `windowHours`. What a
    // reader needs alongside it is every other horizon, each with its own
    // anchor stated, because a 6-hour number can be strongly positive while the
    // last hour was strongly negative and the old single-number alert could not
    // say so. See scripts/price-change.mjs.
    const summary = summarise(seriesBySymbol[m.symbol] || [], {
      nowTs: m.atTs,
      horizonsMin: [60, 180, windowMin, 1440],
      rangeWindowMin: windowMin
    });
    const detail = summary ? `\n\n${formatSummary(summary, { symbol: m.symbol })}` : '';
    const mixed = summary && summary.agreement === 'mixed';
    const fall = dir === -1 && m.assetClass === 'crypto' ? fallReading(summary, windowHours) : null;
    const value = `${dir}@${dateBucket}`;
    const logged = noted.get(`suddenmove|${m.symbol}`) === value;
    const loud = phoneFor(m.symbol) && noted.get(`suddenmove-phone|${m.symbol}`) !== value;
    if (logged && !loud) continue;
    const ladder = summary ? summary.rungs.map((r) => `${r.label} ${formatPct(r.pct)}`).join(', ') : '';
    pending.push({ symbol: m.symbol, value, fall, logged, loud,
      line: `${m.symbol} ${formatPct(m.pct)} over ${windowHours}h${fall?.line ? `, ${fall.line}` : ''}`
        + `${summary ? `; ${formatPrice(summary.price)} now (${ladder})` : ''}`,
      push: {
      title: mixed
        ? `${m.symbol}: ${formatPct(m.pct)} over ${windowHours}h${fall?.pump ? ', giving back a pump' : ''}`
        : `${m.symbol}: post-move ${dir === 1 ? 'spike' : 'drop'} detected`,
      message: `Observed after the move: ${m.symbol} (${m.assetClass}) changed ${formatPct(m.pct)} `
        + `measured against its price ~${windowHours}h ago.${detail}\n\n`
        + (fall ? `${fall.text}\n\nThose are odds from past falls, not an entry/exit signal; ` : 'This does not predict continuation or reversal and is not an entry/exit signal; ')
        + 'check verified news, liquidity, spread, and volume before acting.',
      priority: dir === 1 ? 'high' : 'urgent',
      tags: [dir === 1 ? 'rocket' : 'warning'],
      click: 'https://frontiercapitalsignals.com/signals/'
    } });
  }
  // The feed first (/api/feed), so no push problem can lose a coin from it.
  // Coins the reader does not follow (push-policy.js) stop here.
  for (const p of pending) if (!p.logged) await recordNotification(env, 'suddenmove', p.symbol, p.value, p.push, nowIso);
  // One push for the build's movers, split only when one message cannot hold
  // them (push-batch.mjs). A coin counts as told once its own push is accepted.
  const batches = batchPushes(pending.filter((p) => p.loud), {
    noun: 'Post-move',
    footer: `Observed after the moves, each against its price ~${windowHours}h ago. `
      + (pending.some((p) => p.loud && p.fall) ? `Past falls like these were higher three days later ${Math.round(FALL_EVIDENCE.pump.higher72 * 100)}% of the time when giving back a pump, ${Math.round(FALL_EVIDENCE.day.higher72 * 100)}% when down on the day too, and the price traded below the lowest hourly reading of those six hours within three days ${Math.round(FALL_EVIDENCE.lowerLowAll * 100)}% of the time. ` : '')
      + 'This does not predict continuation or reversal and is not an entry/exit signal; '
      + 'check verified news, liquidity, spread, and volume before acting.'
  });
  for (const { push, items } of batches) {
    try { await sendNtfy(env.NTFY_TOPIC, push); }
    catch (e) { console.error(`post-move push for ${items.map((p) => p.symbol).join(', ')} failed, retried next build while the move holds: ${e.message || e}`); continue; }
    for (const p of items) await setNotificationState(env, 'suddenmove-phone', p.symbol, p.value, nowIso);
    sent += items.length;
  }
  return sent;
}

// Immediate, high-priority alert for a NEWLY-matched hack/exploit against
// a tracked symbol. `matched`: matchHacksToUniverse's own output (this
// run's full DeFiLlama pull, symbol=null for anything not in the tracked
// universe) -- filtered here to real matches only. Dedup value is the
// hack's own (event_date, description) key, the SAME uniqueness
// asset_events itself already uses (see schema.sql) -- the full 600+
// history gets re-matched every daily run, so without this every already-
// known hack would re-alert daily forever.
//
// RECENCY_MAX_DAYS guards a real bug found live, 2026-08-24: dedup alone
// only stops an ALREADY-SEEN event from re-alerting -- it does nothing on
// a symbol's FIRST-ever pass, when notification_state has no row for it
// yet. Against DeFiLlama's full multi-year history, that meant the very
// first time this ran, every tracked symbol's oldest matched hack fired
// an alert regardless of whether it happened in 2026 or 2020. User's own
// framing: alerts should land "a few seconds to a few hours, max a day or
// two" after the real event -- so this is a hard filter on event_date
// BEFORE the dedup check ever runs, not a dedup problem to solve more
// cleverly. DeFiLlama's hack records carry only a date, not a precise
// timestamp, so the window is necessarily date-granular.
const HACK_ALERT_MAX_AGE_DAYS = 2;

export async function notifyOnNewHacks(env, matched, nowIso) {
  if (!env.NTFY_TOPIC) return 0;
  const cutoffDate = new Date(new Date(nowIso).getTime() - HACK_ALERT_MAX_AGE_DAYS * 86400000).toISOString().slice(0, 10);
  let sent = 0;
  for (const h of matched) {
    if (!h.symbol || h.date < cutoffDate) continue;
    const amountStr = h.amount ? `$${(h.amount / 1e6).toFixed(1)}M` : 'undisclosed amount';
    const notified = await notifyOnChange(env, 'hack', h.symbol, `${h.date}|${h.name}`, {
      title: `URGENT: ${h.symbol} hacked`,
      message: `${h.symbol}: "${h.name}" -- ${amountStr}${h.classification ? `, ${h.classification}` : ''}, ${h.date}.`,
      priority: 'urgent',
      tags: ['rotating_light', 'money_with_wings'],
      click: 'https://frontiercapitalsignals.com/signals/'
    }, nowIso);
    if (notified) sent++;
  }
  return sent;
}
