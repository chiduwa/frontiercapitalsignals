# XLM watch and practice

Open /signals/xlm from Today’s map. The page and the five-minute phone scanner use completed Binance USD-M XLMUSDT perpetual candles. The overview's spot prices can differ. This is a market study, with no order path.

## A five-minute routine

1. Check the last completed hour. Compare the 24-hour and weekly return gaps against BTC and XRP. If XLM fell 2% while BTC fell 4%, it gained two percentage points relative to BTC and still lost dollar value.
2. Compare the high–low range with the preceding 29 non-overlapping 24-hour windows. Compare hourly XLM volume and typical range with the same UTC hour on the last 30 days. A large range can continue to expand.
3. Mark yesterday's high and low, the trailing week and the previous completed four-hour candle. Distinguish a wick through a level from a close back inside. Check the exact invalidation and expiry on an active watch.
4. During the first 15 minutes pick a reason, then higher, lower or skip. The reference is the preceding hour’s final close. Return within seven days to score the actual close. The browser keeps the last 100 choices on this device. Ties and skips are excluded. Compare results by reason. Small counts can be misleading and a high hit rate can still lose money.

## What has been tested

E041 hourly model fitted through December 2024. The coefficients in xlm-model.json reproduce the Dec 4, 2026 13:00 UTC archive, with a reference of 0.11323 and close band 0.11156036 to 0.11492463. Four and 24-hour touch levels use E064. The closer and wider levels describe separate historical reach frequencies on each side.

The watch uses the same fixed rules as [NEAR](NEAR_WATCH.md). The previous four-hour candle defines the levels. One five-minute candle must sweep one edge, close back inside with a matching body direction and leave at least 0.30% to the midpoint and at least as much room as the distance to the invalidating extreme. Watch the next 12 closes. A setup alert also needs a touch of the preexisting hourly band edge. One setup alert per side per UTC day. Quiet daily and first outer-level notices accompany setup and end notifications.

The descriptive replay used complete UTC 5-minute bars from the E027 XLM perpetual minute archive. Run `node scripts/replay-near-watch.mjs bars.json XLM` with the [input format documented for NEAR](NEAR_WATCH.md). Use five decimal places. From 2025-01-01 through 2026-11-30, 13,332 of 16,776 hourly closes were inside, or 79.47%.

| Sample | Count | Midpoint | Invalidated | Expired | Average signed change before costs |
| --- | ---: | ---: | ---: | ---: | ---: |
| All setups | 2,922 | 467 | 1,564 | 891 | −0.009% |
| Alert subset | 495 | 74 | 259 | 162 | −0.028% |
| Low reclaim alerts | 261 | 36 | 140 | 85 | −0.036% |
| High rejection alerts | 234 | 38 | 119 | 77 | −0.019% |

These compare trigger and ending closes. They omit execution delays, spread, fees and funding. The alerts identify conditions to study, with no demonstrated profitable directional advantage.

## Phone wording

These messages have been off the phone since 2026-12-21 ([PHONE_ALERTS](PHONE_ALERTS.md)). The page and the record carry on. The wording below applies if they are turned back on.

Messages use plain words: what happened, the next price, what ends it. Only the daily brief lists the 24-hour levels, the hourly close range and the size of the move. The page keeps the names Low reclaimed, High rejected, Midpoint reached, Invalidated and Expired; the phone says back above, back under, reached its mark, failed and ran out of time. When price is already past the previous four-hour low or high, the message says so. Wording never changes a trigger: a replay of 2025-01-01 to 2026-11-30 gives the same state after every candle, with 2,561 XLM and 2,655 NEAR messages, about 3.7 and 3.8 a day.

On the perpetual over the same period, the four-hour outer levels were reached 18.8% (low) and 20.6% (high) of 4,194 windows for XLM, 19.7% and 22.7% for NEAR. The 24-hour outer levels: 17.7% and 19.7% of 699 days for XLM, 19.0% and 22.3% for NEAR. The aim is 20%.

## Operation

The existing staged host updater installs the service. Start or stop the timer with `sudo systemctl enable --now fcs-xlm-watch.timer` or `sudo systemctl disable --now fcs-xlm-watch.timer`. It checks every five minutes at 21 seconds UTC. The data watchdog checks this timer. No new secrets or database migrations. Each watch has separate history, deduplication and scoring in live_quotes and push_outbox. The XLM row is xlm-watch and its push key starts with xlm:. Missing BTC or XRP history hides only that comparison. Bad or missing XLM candles withhold the update. The Worker hides expired prices. The relay expires unsent pushes at the next candle.

Run `node --test test-xlm-watch.mjs test-near-watch.mjs test-expected-move.mjs test-quote-relay.mjs test-data-watch.mjs`.
