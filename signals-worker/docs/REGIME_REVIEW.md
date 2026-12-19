# Crypto regime review • 19 December 2026

## Decision

**Keep the regime detector for context and the adjusted projections in research.** Weekly and daily direction failed the comparison with the unchanged adaptive model. The correction gate did not protect enough. No change to confluence weights, alerts, portfolio decisions, promotion rules or the model tournament. This is a local branch awaiting review. No deployment, scheduled run or production database write was made.

## What is actually learning

Read-only checks on 19 December found five consecutive calendar dates with completed adaptive runs. In the 08:49 UTC run, the current system counted 972 of 1,236 asset and horizon combinations as fresh. All eight tracked coins had a forecast at each horizon on the December 18 close. The combined daily training counts advanced from 14,330 to 14,362 in four eight-observation steps. BTC had 2,116 daily and 302 weekly training observations. HYPE had 361 and 51 respectively. Counts show ingestion, not forecast skill.

The live confluence function regimeOf in worker.js merges higher highs and lower lows into one trending category. Its reliability ledger learns technique accuracy within trending or choppy conditions. The separate adaptive-ridge-v2 model in scripts/adaptive-model.mjs learns gradually with a 180-day half-life. It is explicitly research-only. An early December 16 run still used December 14 data. The existing two-day freshness tolerance could count such lagging crypto forecasts as current. This branch tightens the report count for crypto and excludes warming models. The underlying ridge snapshots are retained.

## December 18 close from the FCS archive

Percentages are from the daily archive through the last completed UTC day. The threshold is the absolute three-day return required in log percentage units, calculated from the root mean square of 60 daily log returns. The change and moving average columns use simple percentages. A rally is an early warning within a bear regime. Quiet means below the short-move threshold.

| Coin | Regime | Three-day flag | Change % | Threshold | Distance from SMA50 % | SMA50 change over 20 days % |
|---|---|---|---:|---:|---:|---:|
| BTC | bear | quiet | 3.24 | 3.62 | -24.89 | -17.57 |
| ETH | bear | rally | 9.74 | 3.71 | -14.25 | -17.28 |
| SOL | bear | rally | 5.17 | 3.90 | -20.46 | -19.23 |
| XRP | bear | rally | 3.94 | 3.64 | -19.37 | -17.86 |
| XLM | bear | quiet | 1.20 | 3.76 | -11.81 | -15.17 |
| HBAR | bear | rally | 5.89 | 4.35 | -14.84 | -19.58 |
| HYPE | bear | rally | 7.00 | 4.09 | -2.49 | -9.55 |
| ARB | bear | rally | 13.71 | 4.44 | -13.21 | -19.39 |

BTC represents market context. Each coin can disagree with it. An independent replay of the Binance perpetual contracts produced the same eight end classifications. The exchanges and archive differ, and historical switch dates need not match. Today's intraday activity is excluded.

## Are these temporary moves or turning points?

Across 20 contracts, 358 bear-to-bull or bull-to-bear changes had a full two weeks to observe. Only three reversed all the way in 14 days. **69 lost their new classification**, including moves to neutral. Looking only at outright reversals would overstate stability. Bull confirmation came a median 37 days and 32.6% above the trailing 60-day low. Bear confirmation came 43.5 days and 27.6% below the trailing high. Those extrema are descriptive landmarks. A slow detector is a poor way to time the first entry.

An exploratory follow-up counted first warnings at least 30 days apart per coin and direction, with a complete next month. Of 474 rallies in bears, **74 reached bull within 30 days (15.6%)**, 64 ended the month bullish and 214 remained bearish throughout. Of 350 pullbacks in bulls, 70 reached bear (20%) and 67 ended bearish. For context, separately sampled non-warning days reached the opposite trend in 67/570 and 67/409 cases. The controls can overlap warning windows and differ in trend age. Several coins can reflect the same event. This is not a calibrated probability for a specific coin.

## Forecast results

Mean absolute error in percentage points, lower is better. Each decision date gets equal weight. The historical comparison uses E061 hourly Binance perpetual data aggregated to full UTC days, covering December 2021 through December 18, 2026 where available.

| Target | Scored rows | Dates | Ridge | Regime | Bias only | Zero change | Regime minus ridge, approximate 95% interval |
|---|---:|---:|---:|---:|---:|---:|---|
| 1 day | 33,265 | 1,751 | 3.0205 | 3.0234 | 3.0228 | 2.9785 | +0.0029 [+0.0016, +0.0041] |
| 7 days | 4,210 | 419 | 9.4722 | 9.4769 | 9.4827 | 9.1838 | +0.0047 [−0.0158, +0.0251] |

Daily error worsened in each calendar year and each BTC mode. Directional sign agreement went from 50.02% to 49.99% daily and 49.32% to 49.64% weekly. With the corrections enabled, the corresponding daily and weekly MAEs on that subset went from 3.036 to 3.049 and 7.349 to 7.449. Of 99 randomized label replays, 79 daily and 30 weekly did at least as well. Shuffling breaks persistence and is a negative control only. The isolated rally subset had a small apparent daily improvement with uncertainty spanning zero. There is no basis to force every new bear reading into a sell call.

For move size, daily median absolute-move error was 1.983 points with a rolling median, 1.972 with volatility scaling, and 1.975 with regime conditioning. Since October 19 those figures were 1.917, 1.941 and 1.944. At seven days the simple median won overall at 5.859 versus 6.005 and 6.017. The conditioned 80th percentile covered 79.0% daily and 80.1% weekly overall, but only 75.3% weekly during BTC bulls. These measure final closes. They cannot establish intraday support or resistance. See [full results by asset, year, state and gate](REGIME_REPLAY.json).

## Automation, safeguards and review

The existing daily adaptive workflow invokes the new comparison in scripts/adaptive-research.mjs. A complete run stores separate research fields under a versioned run identity with insert-only semantics. It replays the cleaned archive on each run and learns only from non-overlapping targets strictly before the next anchor. Switching selects a different history. It never clears ridge or old snapshots. New bars can change a future replay through backfills and retrospective quarantine. Current BTC and coin closes must be from yesterday, with 70 contiguous valid bars. A gap pauses classification until the window recovers. No alert logic reads the research projections.

The issued-crypto.json workflow artifact independently scores the first eligible saved forecast per issue day at the original reference price. It flags revised references, rejects late and duplicate runs and skips missing targets. It begins collecting comparisons only once this version has previously issued forecasts. Select a fixed weekday for independent weekly assessment. Close-to-close targets include time before publication. No live execution results exist. A failed forward check is visible in the workflow after the original research report is preserved. The installed workflow would retain reports for 90 days. The branch has not been run on the production scheduler.

Claude reviewed the design, including leakage, sparse groups, a bias-only control, shuffled labels and scoring the gate itself. The 20-asset dry run produced 40 usable comparisons. All baseline forecasts, metrics and group results matched a separate run of the unmodified code. The gate changed seven shadow estimates and left every tracked coin's daily ridge estimate unchanged. Reconsider direction only after genuinely new issued observations beat simple controls and the baseline across regimes. Do not select thresholds on this sample.

## Design fixed before running the comparisons

Daily UTC closes, benchmark BTC and each crypto independently. Price and SMA50 slope over 20 days must agree with a volatility buffer (half a daily RMS log return for price and a quarter for slope, minimum volatility 1%). Three consecutive qualifying closes establish bull or bear. Five ambiguous days clear the trend. Disagreement or pending confirmation goes to transition immediately for prediction. A three-day move of at least one daily volatility unit in the opposite direction flags a countertrend move. This is a warning, with no claim about how long it will last. Test gaps, stale prices, isolated spikes, flips, sideways periods and deterministic replay.

Keep adaptive-ridge-v2 unchanged. Shrink the normalized residual mean by 24 prior observations at zero, clipping individual updates at two volatility units and using a one-year half-life. Require at least 12 units of decayed mass per group. Average separate asset trend, BTC trend and short-term move groups within each asset and horizon, avoiding a sparse three-way split. Cap changes at a quarter of horizon volatility or 1 percentage point times the square root of days, whichever is smaller. Apply only if the previous 40 eligible proposals (at least 12) and most recent 12 both reduce mean absolute error against ridge. Keep testing even when disabled. Separate one- and seven-day models. No forced bearish calls during a bear market.

Use E061's fixed 20-contract sample through December 18. Compare mean absolute error against ridge, zero, a state-blind version and 99 shuffled state sequences. Score by year, market regime and gate decision. Average within dates first and use a 28-calendar-day Bartlett HAC uncertainty estimate for paired loss differences. Inspect rapid reversals within 14 days. These are exploratory retrospective tests on a previously examined sample with today's membership, subject to selection and revision bias. No promotion or tuning on these outcomes.

## Follow-up fixed after observing the directional failure

Test movement size separately on the same histories. Target is absolute close-to-close return. Compare the trailing 90 non-overlapping realized moves with an exponentially weighted volatility forecast (existing market-trend alpha 0.06, 60 prior daily returns, root mean square, same 1% floor). Scale prior outcomes by their own issue-time volatility. Use the rolling median and 80th percentile, with the same 90 observations for both methods. Add regime conditioning by blending the normalized estimates with each matching asset mode, BTC mode and fast-move group, using n/(n+24) and averaging across groups when n >= 12. All windows require 30 or more settled observations. Compare size MAE and 80th-percentile pinball loss and coverage. Keep the unconditioned volatility control, even if regime grouping adds nothing. No dollar price levels, trading interpretation or promotion from this replay.

## Local reproduction

From signals-worker with Node 24, set DATA to the E061 directory holding the 20 hourly gzip files. Use an empty scratch directory as OUT. These commands do not call production services.

```sh
node --test test-adaptive-model.mjs test-crypto-regime.mjs test-workflows.mjs
node scripts/check-crypto-regime.mjs "$DATA" > "$OUT/replay.json"
cmp "$OUT/replay.json" docs/REGIME_REPLAY.json
node scripts/check-crypto-regime.mjs "$DATA" --panel > "$OUT/panel.json"
node scripts/check-regime-warnings.mjs "$OUT/panel.json"
node scripts/adaptive-research.mjs --as-of 2026-12-19 --input "$OUT/panel.json" --output "$OUT/run" --dry-run
```

The separate FCS archive check above used the tracked symbols in asset_daily_bars from August 15 through December 18, excluding quarantined spikes and level shifts and aligning legacy midnight samples. The dry run uses exchange data and quote volume. Historical point-in-time membership and unrevised past FCS snapshots are unavailable for this new variant.
