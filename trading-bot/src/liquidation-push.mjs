// Phone pushes for positions the bot does not own (Kwame's manual trades).
//
// Before 2026-12-06 an "extreme" manual position was logged and written to
// trading_bot_risk_alerts every cycle and never reached a phone: a manual XLM
// long sat 1.9% and then 1.5% from its liquidation price that morning with no
// push. This module decides when to push and words the push. It never places,
// changes or closes an order; manual-position mutation stays disabled in code.
//
// The decision has to survive between cycles, and the unit has no writable
// disk (ProtectSystem=strict, no state directory), so the last push per symbol
// lives in D1's notification_state table, the same pattern oi-sampler uses.

// Touch odds, the continuous model from the forecasting lab (E044 follow-up,
// code/e044_touch_model.py, 2026-12-06):
//
//     P(price touches a level b away within H hours) = 2 Phi(-b / (c x sd_h x sqrt(H)))
//
// sd_h is the standard deviation of the last 24 closed hourly log returns and
// b is the fractional price move from the mark to the level. c was fitted on 2025 and scored on 2026
// hours: it beat the volatility-fifths card in 12 of 14 cases and in all 14 of
// the top-5% volatility cases. Fitted values (XLM, 24-hour volatility):
// 2% within 1h 0.84, within 4h 0.90, within 24h 1.14; 10% within 24h 0.54.
// For 24 hours c is interpolated on the log distance between the two fits and
// held flat outside them. Neither model foresaw XLM's 12-02 crash from a calm
// start, so the push says these are rough.
export const TOUCH_SCALE = Object.freeze({ 1: 0.84, 4: 0.90 });
const C24_NEAR = { b: 0.02, c: 1.14 };
const C24_FAR = { b: 0.10, c: 0.54 };

export function touchScale(hours, b) {
  if (hours !== 24) return TOUCH_SCALE[hours] ?? 1;
  if (!(b > 0)) return C24_NEAR.c;
  if (b <= C24_NEAR.b) return C24_NEAR.c;
  if (b >= C24_FAR.b) return C24_FAR.c;
  const w = Math.log(b / C24_NEAR.b) / Math.log(C24_FAR.b / C24_NEAR.b);
  return C24_NEAR.c + w * (C24_FAR.c - C24_NEAR.c);
}

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, error < 1.5e-7).
export function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

// Sample sd of the last `n` log returns of the given closes (oldest first).
export function hourlySd(closes, n = 24) {
  const c = (closes || []).map(Number).filter((v) => v > 0);
  if (c.length < n + 1) return null;
  const tail = c.slice(-(n + 1));
  const r = [];
  for (let i = 1; i < tail.length; i++) r.push(Math.log(tail[i] / tail[i - 1]));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return v > 0 ? Math.sqrt(v) : null;
}

export function touchOdds({ markPrice, level, sdHourly, hours }) {
  if (!(markPrice > 0) || !(level > 0) || !(sdHourly > 0) || !(hours > 0)) return null;
  const b = Math.abs(level - markPrice) / markPrice;
  const c = touchScale(hours, b);
  return Math.min(1, 2 * normCdf(-b / (c * sdHourly * Math.sqrt(hours))));
}

// When to push. Pure, so the rules are tests rather than something only a bad
// morning can reveal.
//
//  - first push when a position becomes extreme (or flips side);
//  - again whenever the distance to liquidation has halved since the last push
//    (12% -> 6% -> 3% -> 1.5%: a handful of pushes at most, and never held back
//    by the hourly limit, because that is when a phone alert matters);
//  - a position that recovered and became extreme again pushes again, but not
//    more than once an hour;
//  - "recovered" means the distance went back above 1.5x the extreme threshold
//    (or the loss reading left extreme), so a position hovering at the line
//    does not chatter.
export const REPEAT_MIN = 60;
export const RECOVERY_FACTOR = 1.5;

export function liquidationPushDecision(last, { severity, side, distancePct, extremePct }, nowMs,
  { repeatMin = REPEAT_MIN, recoveryFactor = RECOVERY_FACTOR } = {}) {
  const extreme = severity === 'extreme';
  if (!extreme) {
    const recovered = !Number.isFinite(distancePct) || distancePct > extremePct * recoveryFactor;
    if (last && !last.cleared && recovered) return { push: false, state: { ...last, cleared: true }, reason: 'recovered' };
    return { push: false, state: last ?? null, reason: 'not extreme' };
  }
  const fresh = { side, distancePct: Number.isFinite(distancePct) ? distancePct : null, sentAtMs: nowMs, cleared: false };
  if (!last) return { push: true, state: fresh, reason: 'became extreme' };
  if (last.side !== side) return { push: true, state: fresh, reason: 'new position on the other side' };
  if (last.cleared) {
    if ((nowMs - last.sentAtMs) / 60000 >= repeatMin) return { push: true, state: fresh, reason: 'extreme again after recovering' };
    return { push: false, state: last, reason: `extreme again within ${repeatMin} min of the last push` };
  }
  if (Number.isFinite(distancePct) && Number.isFinite(last.distancePct) && distancePct <= last.distancePct / 2) {
    return { push: true, state: fresh, reason: `distance halved since the last push (${last.distancePct.toFixed(2)}% -> ${distancePct.toFixed(2)}%)` };
  }
  return { push: false, state: last, reason: 'already pushed; distance has not halved' };
}

const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(d)}%`);
const price = (v) => (v == null || !Number.isFinite(v) || v <= 0 ? 'n/a' : Number(v).toPrecision(5));
const oddsText = (p) => (p == null ? 'n/a' : p < 0.01 ? 'under 1%' : `${Math.round(p * 100)}%`);

// Factual only: where the position stands and how often price has moved that
// far in that time. Never which way to trade, and never an instruction.
export function buildLiquidationPush({ symbol, side, metrics, odds, sdHourly }) {
  const base = symbol.replace(/USDT$/, '');
  const dir = side === 'BUY' ? 'long' : 'short';
  const m = metrics || {};
  const title = Number.isFinite(m.distanceToLiquidationPct)
    ? `${base} ${dir}: mark ${pct(m.distanceToLiquidationPct, 2)} from liquidation`
    : `${base} ${dir}: loss ${pct(m.unrealizedVsEquityPct)} of equity`;
  const lines = [
    `Mark ${price(m.markPrice)}, liquidation ${price(m.liquidationPrice)} (${pct(m.distanceToLiquidationPct, 2)} away).`,
    `Unrealized P&L ${Number.isFinite(m.unrealizedPnl) ? m.unrealizedPnl.toFixed(2) : 'n/a'} USDT, `
      + `${pct(m.unrealizedVsEquityPct)} of account equity.`
  ];
  if (odds) {
    lines.push(`Chance price touches the liquidation price at the last 24 hours' volatility `
      + `(hourly sd ${pct(sdHourly * 100, 2)}): within 1h ${oddsText(odds[1])}, 4h ${oddsText(odds[4])}, 24h ${oddsText(odds[24])}.`);
    lines.push('These estimates use XLM downside data. They missed the 12-02 XLM drop that started from a calm day.');
  } else {
    lines.push('Touch odds unavailable (no recent hourly prices).');
  }
  lines.push('Manual position: the bot does not change it. This is a risk notice, not a call on direction.');
  return { title, body: lines.join('\n') };
}

export async function pushNtfy({ title, body, priority = 'high', tags = 'warning' }, { topic = process.env.NTFY_TOPIC, fetchImpl = fetch } = {}) {
  if (!topic) return { sent: false, reason: 'NTFY_TOPIC unset' };
  const res = await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: { Title: title, Priority: priority, Tags: tags },
    body,
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  return { sent: true };
}
