# Daily close comparison

Open /signals/#panel-closeStudy. Read-only research. The daily range and returns are independent of alert, setup, model, scoring and order decisions. Publication uses the usual Signals Refresh job. No new credential, database table or scheduler.

## Data

The fixed cohort combines the eight tracked coins, E041 size leaders and December 19 market-cap leaders (excludes pegged coins), plus December 20 12:53 UTC highAccuracy crypto names. These 35 assets overlap. They were chosen at the end of the record and include survivors. See scripts/clock-study.json for the exact list. The file is the compact E065 export. Treat its dates and tested hours as frozen. Never overwrite the choices with the highest scores from the monitoring window.

scripts/closing-times.mjs reads 450 public daily bars per needed hour. Binance USDT spot uses the timeZone option with the opposite offset to align a daily open to a UTC hour. HYPE uses Binance spot and PIEVERSE uses KuCoin spot for current daily ranges. Their historical ranges used USD-M perpetual prices. LEO uses Bitfinex USD. These three have no profit estimate. A missing feed never borrows a different market. Daily bars can include intraday data gaps that the retrospective hourly check excluded. The supplementary hour monitor uses spot only. The midnight cutoff is the end of the previous UTC day. An offset series ends on the previous calendar date so that no later observation enters the run. Offset opens are deliberately taken from completed bars only, which adds reporting lag for the return series.

The first successful refresh after midnight calculates each asset once. Same-day completed entries are reused. Failed feeds retry on subsequent builds. Requests are bounded by six workers, seven seconds each and a shared one-minute budget. Failed fresh reads leave the frozen comparisons visible and the missing current values blank. Bump the revision when changing definitions. New listings omit the first candle from short histories because trading can begin partway through the day.

## Interpretation

- For each period, use the median signed percentage high and low relative to the anchor close over the last 60 already completed daily starts, requiring 45. Count both levels touched using each earlier forecast over the last 90 mature starts.
- Range accuracy is 100 × (1 − mean endpoint error / mean absolute excursion). Positive scores beat the zero-move forecast. These are different future windows by hour and horizon. They say nothing about directional hit rate.
- E065 selected the highest score per period in 2023–24 with at least 300 common dates. It compared each frozen candidate to midnight on common 2025–26 dates through December 18. Lower errors and higher accuracy in both years with 180 dates each, two points pooled gain and Holm-adjusted p ≤ .05 were required (105 tests, paired 28-day blocks). No switch passed. The rolling comparison is descriptive and needs 60 of 90 paired dates.
- Near-low means a nonflat day closing in its bottom fifth. Evaluate a hypothetical long at the 01 UTC open and exit at the same hour 1, 3 or 7 days later. Subtract 0.20 percentage points round trip. Compare with every eligible entry. Report overlapping arithmetic means, never compounded portfolio returns. Non-overlap count greedily skips starts before the last accepted exit. The rough interval uses 2.27 times the cluster standard error of the event mean on 28-day blocks with ≥10 active blocks and ≥30 events. This is pointwise and does not correct a search over coins. Rolling results overlap historical results.
- The frozen stress test at 0.40% also required excess over ordinary dates and consistency across years. No signal passed. Positive recent averages carry no promotion authority.

## Check

Run node --test test-range-context.mjs and node test-dashboard.mjs. Compare both Worker copies with diff worker.js src/worker.js. Verify closeStudy.day, assets[].complete and each latest stats.through in the public API after refresh.

## Hourly comparison

The expected-move panel shares its coin choice with the historical one. For the 14 coins with hourly evidence, the price box estimates a one-sided touch over four or 24 hours, anchored to the same completed hourly candle and expiry times as the table. Price ticks never move this reference. The comparison table uses the completed hourly candle. The 1-, 3- and 7-day medians always start at the UTC midnight close. Coins outside the hourly study keep their own daily figures. The calculator will not infer missing curves or carry targets between coins. See EXPECTED_MOVE.md for the model.

## Monitoring

The live data probe checks both Timing panels on every scheduled data health run. It checks all 14 hourly references against the hour of calculation, both volatility scales and the four target probability curves. The three-hour limit matches the calculator. It checks every daily symbol, all three sample counts and exactly dated return cutoffs for the 32 comparable markets. An entry at 01 UTC needs a completed offset candle at exit, so the latest eligible entry date is the snapshot date minus the horizon and two days. The daily probe allows three hours after UTC midnight for publication. Gaps name the affected coins in the existing health report. This read-only check has no permission to change trading decisions or learning history.
