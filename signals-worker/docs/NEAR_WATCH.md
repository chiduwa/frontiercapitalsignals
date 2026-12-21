# NEAR watch

Phone alerts from this watch have been off since 2026-12-21 ([PHONE_ALERTS](PHONE_ALERTS.md)). The page and the record carry on.

The FCS overview links to /signals/near. It uses only Binance USD-M NEARUSDT perpetual candles. It has no order path. The market scanner runs separately from the site's spot forecasts and the account journal.

## Operation

- The host updater installs fcs-near-watch.service and its timer. Enable with `sudo systemctl enable --now fcs-near-watch.timer`. Disable with `sudo systemctl disable --now fcs-near-watch.timer`. The existing relay drops pending pushes when their five-minute window expires.
- Every fifth minute at 12 seconds UTC, the job reads closed candles. It requires the latest 96 five-minute candles, plus 721 hours at a new hour or 8,761 at the first scan of a new day. Missing bars, conflicts at the hourly boundary and scans more than 90 seconds late withhold publication. The data watchdog checks this timer.
- The latest reading, cumulative close coverage and last 30 ended watches live in one live_quotes row named near-watch. A matching push_outbox row queues an alert in the same D1 batch. One deduplication key per candle. The relay uses the existing ntfy topic and checks expiry again on send. Acknowledgment means the phone service accepted the message. An individual device can be offline.
- The page hides expired reads, including at the hour change. Its hourly coverage counts only complete intervals with the starting forecast recorded on the first scan and an observed close at the next hour. There is no model refit.
- A quiet brief at startup and the first scan each UTC day. Quiet price alerts at the outer levels fixed at 00, 04, 08, 12, 16 and 20 UTC, limited to once per side per UTC day. Setup notifications and their endings take precedence. One message maximum per scan.
- Wording is described in [XLM_WATCH](XLM_WATCH.md#phone-wording). Setup alerts need the wick to reach the preexisting hourly band edge on the relevant side, limited to one per side per UTC day. Other qualifying setups appear on the page. A starting or ending notice can be missed if the feed or delivery channel is down. Check the current page before acting.

## Evidence

E041's frozen hourly log range model and 80% close calibration are in near-model.json. The 2026-12-04 13:00 UTC archive replay gave 3.2256727179 to 3.3944798365 from 3.309. Four and 24-hour touch prices use E064, calculated anew from perpetual closes each hour. Touch levels are different from a close interval.

The setup rules are descriptive. A five-minute candle must sweep one side of the previous completed four-hour candle and close inside with a matching body direction. Require space to the prior midpoint of at least 0.30% and at least the distance to the wick extreme. Use one setup per side per block and only one open watch. Check the next 12 closes against the midpoint and extreme, including the final close. There is no setup on the boundary candle when the reference changes or on a candle used to settle an active watch.

Replay using the E041 NEAR one-minute perpetual archive, 2025-01-01 through 2026-11-30 UTC. Aggregate complete UTC groups of five, with at least eight hours of warmup. In time order use reference(), signal() and settle() with the limits above. Exclude an unresolved final watch.

| Trigger | Midpoint | Invalidated | Expired | Total |
| --- | ---: | ---: | ---: | ---: |
| Low reclaimed | 226 | 793 | 423 | 1,442 |
| High rejected | 244 | 799 | 417 | 1,460 |

These 470 midpoint closes out of 2,902 are a check on all setups, before the phone filter. There is no profitability claim, modeled fill, or separate validation of the alert subset. The phone filter was added after the replay to limit noise. The midpoint is only a checkpoint.

Running `node scripts/replay-near-watch.mjs bars.json` on the same history with the additional extreme and frequency filters gives 527 setup alerts. Of these, 79 reached the midpoint, 278 were invalidated and 170 expired. Mean signed price change to the ending close was -0.0728% before costs. Replaying all 16,776 hourly bands over this period gave 13,422 closes inside. This is a retrospective, not independent forward validation. Input is an array of [open timestamp in milliseconds, open, high, low, close] arrays starting by 2024-12-25 UTC and covering November 2026. Use the first open, maximum high, minimum low and last close per complete UTC five minutes and round the float32 archive to five decimals.

Run `node --test test-near-watch.mjs test-expected-move.mjs test-quote-relay.mjs test-data-watch.mjs` from signals-worker.
