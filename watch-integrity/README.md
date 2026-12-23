# Independent check of the four paper watches

[Signals Watch Integrity](https://github.com/chiduwa/frontiercapitalsignals/actions/workflows/signals-watch-integrity.yml) runs on a six-hour schedule and on demand. Read the job summary for results. These checks do not run in the scanner. There are no database writes, migrations, order operations, phone messages, model updates or automatic corrections.

## What a passing check covers

- The BTC, ETH, NEAR and XLM rows must each be present with the right coin, timestamp and current forecast relative to the five-minute close. Timing uses the watch page’s 390-second freshness window. A late hourly forecast is reported separately. The check verifies score counts and last settlement alignment. The cumulative hourly ledger has no complete issue history, so a total cannot be independently reconstructed from it.
- The audit reads the four watch rows first and then reads version 1 events in bounded pages. Per-coin cutoffs exclude commits made after the snapshot. Each start, decision, delayed mark, terminal observation and outcome must be in the right order. It checks the frozen rules, the timing of the one-hour stop, the entry and exit delays, the 14 basis point cost assumption and the terminal records retained in recent history.
- The audit recomputes case counts, skips, positive outcomes and cumulative changes for every rule using the earlier recorded prices. An entry that ends before its mark counts as a skip. An interruption counts separately as a gap. The event log and watch totals must agree. This cannot identify a signal that never reached either record.
- A separate process without D1 credentials checks seven days of recorded price marks against [Binance USD-M daily 5m files](https://github.com/binance/binance-public-data). It checks SHA-256, candle timestamps and prices. The start candle also has its extreme and midpoint checked. An unpublished day is pending until 48 hours after its UTC close. A 404 after that, a bad file, a mismatched price or a failed request fails the check. Pending is not a match. Revised exchange history can explain discrepancies.

## If a check fails

Inspect the job summary, compare the affected observations with the original venue archive and rerun the check. Treat affected scores as unverified until reconciled. Keep the original records intact. A source outage alone gives no basis to change a model, a historical mark or a trading decision.

To run the tests locally use Node 24 and Python 3 from this directory.

```sh
node --test test.mjs
python3 -B test_archive.py
```

For the operational check the workflow supplies the existing D1 environment to the Node step only. The temporary JSON of recent public price marks stays on the runner. The archive step never receives database credentials. Only summaries are written to GitHub Actions.
