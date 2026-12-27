// The bot's own money. Owner decision 2026-12-27: the futures bot trades a
// $30 pot inside a larger Binance account, and the pot grows or shrinks only
// with the bot's own results ("if it doubles the money, then it uses 60").
//
//   pot = starting amount + the bot's settled net P&L (after fees and funding)
//         - losses open right now on the bot's own positions
//
// Open gains do not count until they are booked. Deposits, withdrawals and
// the operator's own trades never change the pot. Every percentage in
// config.mjs (5-20% a trade, 50% in total) is then a percentage of the pot.
//
// Pure: no exchange or database access here.
import { config } from './config.mjs';
import { TOURNAMENT_SOURCE } from './contract.mjs';

export const potMode = () => config.bankrollUsd != null;

const EPS = 1e-9;

// Margin the bot itself has committed: open positions plus resting entries,
// which can all fill while this process is asleep. The operator's own
// positions are not in state.openOrders and are deliberately not counted.
export function botCommitments(state) {
  return Object.entries(state?.openOrders || {}).map(([symbol, r]) => ({
    symbol, side: r.side, source: r.source || 'confluence-v7',
    margin: Number(r.marginUsed), leverage: Number(r.leverage)
  }));
}

export function botOpenPositions(state) {
  return botCommitments(state).map((c) => ({
    symbol: c.symbol, side: c.side, source: c.source,
    notional: c.margin * c.leverage, leverage: c.leverage
  }));
}

// Exchange minimums matter at this size: 5% of $30 at 5x is a $7.50 order and
// most contracts need $5, some $20 or more. An order below the minimum is
// raised to it only while it stays inside the per-trade maximum (20% of the
// pot); otherwise the coin is skipped. Returns { ok, quantity, margin } or
// { ok: false, reason }.
export function planPotOrder({ pot, positionPct, leverage, limitPrice, market }) {
  const fail = (reason) => ({ ok: false, reason });
  const step = Number(market?.quantityStep);
  if (![pot, positionPct, leverage, limitPrice, step].every((n) => Number.isFinite(n) && n > 0)) {
    return fail('pot, size, price or lot step unavailable');
  }
  const minNotional = Number(market.minNotional);
  const minQuantity = Number(market.minQuantity);
  if (!(minNotional > 0) || !(minQuantity > 0)) return fail('exchange minimum order size unavailable');
  const digits = Math.min(12, Math.max(0, Number(market.quantityPrecision) || 0));
  const exact = (units) => Number((units * step).toFixed(digits));

  let quantity = exact(Math.floor(pot * positionPct * leverage / limitPrice / step + EPS));
  let raised = false;
  if (quantity * limitPrice < minNotional || quantity < minQuantity) {
    quantity = exact(Math.ceil(Math.max(minNotional / limitPrice, minQuantity) / step - EPS));
    raised = true;
  }
  const margin = quantity * limitPrice / leverage;
  if (margin > pot * config.maxPositionPct + EPS) {
    return fail(`smallest allowed order needs $${margin.toFixed(2)} margin, more than ${config.maxPositionPct * 100}% of the $${pot.toFixed(2)} pot`);
  }
  return { ok: true, quantity, margin, raised };
}

// The caps again with the exact margin, immediately before an order. A raised
// order can be larger than the size decideEntries reserved for it.
export function potCapitalIssue({ pot, margin, side, source, state, account }) {
  const available = account?.availableBalance == null ? NaN : Number(account.availableBalance);
  if (!(pot > 0) || !(margin > 0) || !Number.isFinite(available)) return 'pot or available margin unavailable';
  if (margin > available) return 'insufficient available margin in the account for this order';
  const held = botCommitments(state);
  if (held.some((c) => !Number.isFinite(c.margin) || c.margin < 0)) return 'margin of an existing bot trade is unknown';
  const used = (match) => held.filter(match).reduce((sum, c) => sum + c.margin, 0) + margin;
  const cap = (match, pct, name) => used(match) > pot * pct + EPS
    ? `${name} would exceed ${Math.round(pct * 100)}% of the $${pot.toFixed(2)} pot` : null;
  return cap(() => true, config.maxTotalExposurePct, 'all bot trades together')
    || (config.checkerMode === 'live'
      ? cap((c) => c.side === side, config.maxSideExposurePct, `all bot ${side === 'BUY' ? 'longs' : 'shorts'} together`) : null)
    || (source === 'research-confirmed'
      ? cap((c) => c.source === source, config.maxResearchExposurePct, 'research trades') : null)
    || (source === TOURNAMENT_SOURCE
      ? cap((c) => c.source === source, config.maxTournamentExposurePct, 'tournament trades') : null);
}
