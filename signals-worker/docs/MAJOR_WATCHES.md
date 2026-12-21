# BTC and ETH watches

Phone alerts from this watch have been off since 2026-12-21 ([PHONE_ALERTS](PHONE_ALERTS.md)). The page and the record carry on.

Use /signals/btc and /signals/eth. Both watches use Binance USD-M perpetual data, including the peer comparisons. Each scanner has an independent hourly model, five-minute check, daily brief, setup history, coverage count, and practice record. BTC compares with ETH and SOL. ETH compares with BTC and SOL. Positive gaps mean a larger percentage gain or a smaller percentage loss over the same period.

The XLM [practice routine](XLM_WATCH.md) also applies here. Record a higher, lower or skip decision in the first 15 minutes. A call compares the next hourly close with the previous close. Scores by reason stay in the local browser for the last 100 choices per coin. Revisit within seven days to grade skipped hours of browsing. No orders are placed.

## Retrospective

Fit the E041 hourly model and calibration factor separately on each symbol's historical hourly USD-M candles through December 2024. The model uses log ranges, the hour of day, and weekend status. USD-M ticks were 0.1 for BTC and 0.01 for ETH. E064 supplies the separate 4h and 24h high/low estimates. Alerts follow the [same fixed setup rules](NEAR_WATCH.md), including the preexisting band condition. Only a close at or beyond the prior four-hour midpoint counts as reaching the mark. The hourly close band and setup outcomes have different denominators.

Replay UTC January 2025 through November 2026 using complete five-minute bars aggregated from the E027 one-minute perpetual archives. Keep at least 168 hours of warmup. From signals-worker run `node scripts/replay-near-watch.mjs bars.json BTC` or replace BTC with ETH. Each input row is [open timestamp in milliseconds, open, high, low, close]. Use the appropriate tick precision.

| Coin | Hourly closes inside | All setups reaching midpoint | Alert subset reaching midpoint | Invalidated | Expired | Mean signed move before costs |
| --- | --- | --- | --- | --- | --- | --- |
| BTC | 13,089 / 16,776 | 247 / 2,028 | 56 / 433 | 216 | 161 | -0.025% |
| ETH | 13,357 / 16,776 | 340 / 2,476 | 68 / 541 | 274 | 199 | -0.041% |

The alert columns refer to simulated setup alerts. Signed changes compare the trigger close with the ending close in the indicated direction, excluding fees, spread, delay and funding. This retrospective provides no verified profitable signal.

## Operations

The standard staged host updater installs the services. Enable with `sudo systemctl enable --now fcs-btc-watch.timer fcs-eth-watch.timer`. To stop both use `sudo systemctl disable --now fcs-btc-watch.timer fcs-eth-watch.timer`. The two timers run seven and 28 seconds after every five-minute boundary. The data watchdog monitors both. No database or secret changes. Separate rows in live_quotes use the lowercase ticker followed by -watch. The existing push_outbox relay has separate deduplication keys and checks expiry before sending.

Run `node --test test-major-watches.mjs test-xlm-watch.mjs test-near-watch.mjs test-data-watch.mjs test-quote-relay.mjs test-expected-move.mjs`.
