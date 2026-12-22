# BTC, ETH, NEAR and XLM watch audit

21 December 2026 · Binance USD-M perpetual contracts · UTC

## Decisions

Keep the hourly bands as estimates of uncertainty. Treat the four-hour midpoint as an experimental checkpoint. Leave five-minute watch notifications muted under [the phone policy](PHONE_ALERTS.md). The four watches continue to record observations. No changes to order handling, model coefficients or live learning weights.

## Hourly close forecast

January 2025 through November 2026, 16,776 issues per asset. At each hour T the prediction used only hours ending by T. The target was the next hourly close. E041 was fitted through December 2024. The table shows the percentage of closes within the nominal 80% interval and the share falling through each side. The two score columns are in log basis points, lower is better.

| Asset | Inside | Below | Above | FCS score | Baseline | Score reduction |
|---|---:|---:|---:|---:|---:|---:|
| BTC | 78.02% | 10.97% | 11.00% | 151.07 | 166.38 | 9.20% |
| ETH | 79.62% | 10.41% | 9.97% | 227.97 | 248.97 | 8.43% |
| NEAR | 80.01% | 9.66% | 10.34% | 362.56 | 384.01 | 5.59% |
| XLM | 79.47% | 10.30% | 10.23% | 289.49 | 310.17 | 6.67% |

The baseline centers a Gaussian random walk on the last close with log half-width 1.28155 times the root mean square of the preceding 168 hourly log returns. The central 80% interval score is log width plus ten times the distance outside the interval, scaled by 10,000. It penalizes unnecessarily wide forecasts and large misses. Compare models on the same asset. Coverage and score do not measure directional accuracy, execution quality or profit.

### Where the model missed

- BTC fell short overall (simultaneous 95% interval 76.87–79.18%) with misses on both sides. At 03, 13 and 14 UTC the next close was inside 72.1%, 73.5% and 72.5% of the time. Calm periods also fell short at 77.3%.
- ETH had no individually flagged issue hour after adjustment. This leaves uncertainty about smaller effects.
- NEAR was closest to target overall. Midnight coverage was high at 87.1%.
- XLM was low at 14 and 15 UTC (74.0%, 73.7%) and high at 00 and 16 UTC (85.4%, 84.8%).

Hours are forecast start times. Each has 699 observations. Calm and busy mean the ratio of trailing 24-hour to trailing 168-hour RMS returns was below 0.8 or above 1.2 at issuance. Other observations were regular. These describe volatility. They do not determine bull or bear direction.

The [complete results](watch-coverage.csv) use 4,000 circular seven-day block resamples. Days are paired across assets and models. The 95th percentile of the maximum absolute standardized deviation supplies simultaneous approximate limits across 124 comparisons. Coverage uses an 80% reference, each tail 10%, and paired score difference zero. All four score gaps favor FCS. Results are descriptive and depend on the block length, archive period and comparison selected. Repeated research on this period can introduce selection bias. Require new forward evidence before recalibrating.

## Setup replay and availability

| Coin | Filtered setups | Midpoint | Invalidated | Expired | Mean signed move |
|---|---:|---:|---:|---:|---:|
| BTC | 433 | 56 | 216 | 161 | −0.025% |
| ETH | 541 | 68 | 274 | 199 | −0.041% |
| NEAR | 528 | 80 | 279 | 169 | −0.076% |
| XLM | 495 | 74 | 259 | 162 | −0.028% |

The [setup rules](NEAR_WATCH.md) use closes and the previous four-hour range. 278 of 1,997 filtered cases reached the midpoint, 1,028 were invalidated and 691 expired. Moves are signed from trigger close to terminal close before execution delays, spread, fees, funding or slippage. These results establish no profitable entry rule. Exact decimal equality at the minimum distance and midpoint now counts under the inclusive rules. We used exchange five-minute bars in place of rounded one-minute reconstructions.

Each asset had five exchange-published zero-trade bars with open, high, low and close equal to the prior close. They started at 01:25 and 01:30 UTC on 29 January 2025 and 06:20, 06:25 and 06:30 UTC on 29 August 2025. The full calendar replay above includes those published bars. A second replay blocked publication whenever one appeared in the required 96 bars, as the live scanner does. It scored 16,758 hours per coin and retained 278 midpoint hits in 1,996 filtered cases. All four mean signed moves remained negative. Other real-world downtime and delayed availability are unknown.

## Live checks

- The scanner checks timestamps, OHLC, volume, trade counts, hour agreement and freshness. A delayed forecast cannot earn coverage or become a fixed four-hour anchor. A damaged cached forecast is rebuilt while preserving cumulative history. Published reference boundaries remain fixed within the block.
- The scanner uses the full annual history for time-of-day factors and passes only the required 721 hours to the rolling scale calculation. Subsequent five-minute scans reuse that forecast.
- Paired scoring starts on the first newly issued complete forecast with a stored baseline. The older coverage counter remains intact. Missing intervals, late issues and the transition from a forecast without a baseline count as skipped. A scan within an already recorded hour earns no new score. The page shows the mean paired scores after 30 eligible forecasts as an early diagnostic. A long forward sample across changing conditions is still needed.
- The one-hour volume follow-up now waits for a complete and current reading. Unusable volumes and discontinuous baselines cannot trigger a continuation warning. Muting does not stop recording.

## Reproduction

Use the 24 monthly ZIPs per asset from December 2024 through November 2026 in one local directory. Example [BTC archive](https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/5m/BTCUSDT-5m-2024-12.zip). Substitute the symbol and month in the URL. Run from signals-worker with Node 24, Python, NumPy and pandas.

```sh
python3 scripts/prepare-watch-bars.py "$DATA"
node scripts/audit-watch-intervals.mjs "$DATA" > "$DATA/intervals.csv"
python3 scripts/audit-watch-coverage.py "$DATA/coverage.csv" < "$DATA/intervals.csv"
for coin in BTC ETH NEAR XLM; do
  name=$(printf '%s' "$coin" | tr '[:upper:]' '[:lower:]')
  node scripts/replay-near-watch.mjs "$DATA/$name-actual-ms.json" "$coin"
  node scripts/replay-near-watch.mjs "$DATA/$name-actual-ms.json" "$coin" "$DATA/$name-empty-ms.json"
done
```

The first setup replay for each coin exits unsuccessfully if the public totals differ. Automated page tests compare hour labels, warnings and overall coverage with the archived CSV.

## Forward check on 22 December 2026

At 06:00 UTC, an independent calculation from fresh hourly exchange candles agreed with all four published hourly bands, prior four-hour ranges, 24-hour outer levels and all 39 paired scores. BTC had nine graded hours and each other coin had ten. NEAR and XLM had lower interval loss than the benchmark so far. BTC and ETH had higher loss. This short record cannot settle which forecast is better.

BTC timed out on the 05:00 UTC read. Its 05:05 update was marked late and received no credit. The four watches now allow one retry of the identical main-symbol candle request on timeout, selected network errors or HTTP 502–504, within the freshness and service time budgets. This does not retry throttling, bad candles, peer reads, writes or phone messages.

The hourly spot volume scan checks that its last row is forming in the current hour and uses only consecutive observations after any broken historical row. It stops if collection crosses the hour or no current pairs remain. Invalid scores stay open and a concurrent rerun cannot replace a settled outcome.
