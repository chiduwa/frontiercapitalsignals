# Cross-exchange volume and range context, version 1

The dashboard describes recent trading for BTC, ETH, SOL, XRP, XLM, HBAR, ARB and HYPE. The inputs to the range label are CoinMarketCap cross-exchange daily USD candles. The live consolidation vote uses the hourly model's actual feed and evaluation time.

## Frozen display rules, November 30, 2026

Use exactly 364 consecutive completed UTC days ending yesterday. Validate symbol and CMC ID, dates, OHLC bounds and dollar volume. Missing coverage leaves the label unavailable. For the latest seven days compute the population standard deviation of seven daily log returns. Compare it with all seven-return windows whose final return precedes the first current return. The percentile is the fraction of reference windows at or below the current value, multiplied by 100. Divide the average of the latest seven daily high-to-low widths, measured as (high minus low) divided by close, by the median daily width on the earlier 357 days.

| State | Condition |
| --- | --- |
| Choppy | Closing volatility at or below the 25th percentile and width ratio at least 1.20 |
| Tight | Closing volatility at or below the 25th percentile and width ratio at most 0.80 |
| Wide | Width ratio at least 1.20 and closing volatility above the 25th percentile |
| Normal | Other valid observations |

For each of the latest seven days, divide its dollar volume by the median of its eight preceding observations on the same weekday. Show the median of those seven ratios. Compare CMC global adjusted rolling 24-hour volume to its previous four observations at the same UTC weekday and hour. Require all four and report the sample size. Source timestamps distinguish the hourly global comparison from the latest global quotes. Display CoinGecko and CoinPaprika separately. CMC derivatives turnover and DefiLlama spot DEX volume have distinct coverage.

Read the raw seven-day change, 15-bar OBV slope, consolidation vote and supplier from the current model build. Flag a near-boundary price within 0.5 percentage points of absolute 5% or a slope within 0.10 of absolute 0.5. Null means missing. A volume tilt says how trading was distributed across up and down closes. It does not measure an increase in overall volume. These descriptive thresholds are versioned separately from forecasts.

## Shared archive and replay

Each successful hourly refresh stores its normalized CMC daily inputs once per content hash and records the available CMC hourly global history, provider snapshots, the exact closes and volumes consumed by the current live engine, its source, and the displayed values. CoinGecko observation timestamps are retained when CoinGecko supplies the history. The existing CoinGecko market quote supplies the live rolling seven-day change. A daily bar is an observation for its labeled UTC session. A global hourly volume is trailing 24 hours ending at the supplied UTC timestamp.

The public JSON field `rangeContext.archive` identifies the gzip JSON objects in the Worker KV namespace, including SHA-256 of each uncompressed UTF-8 JSON document. The immutable hourly run references its immutable daily input set. The same pair ships as the `fcs-range-context` artifact of Signals Refresh for 30 days. On a machine with access to the forecasting lab, download that artifact and import it:

```sh
gh run download RUN_ID -R chiduwa/frontiercapitalsignals -n fcs-range-context -D /tmp/fcs-range-import
node signals-worker/scripts/import-range-archive.mjs /tmp/fcs-range-import/fcs-range-context.json.gz ../fcs-forecasting-lab/data/lake
```

The importer verifies both hashes and the run's daily reference before publishing the files under `data/lake/range/v1`. The archive includes only these tracked public-market inputs. For a historical score, use the run as published, including its supplier and acquisition time. Later provider revisions and current membership cannot establish past availability.
