# Five-minute setup confirmation study

Protocol written 22 December 2026 before running the comparisons. Scope is BTC, ETH, NEAR and XLM perpetual watches. Use the existing sweep, four-hour reference, midpoint, invalidating close, expiry, one-open-watch and once-per-side rules unchanged. Keep running the original detector even when a candidate abstains. No changes to order handling, model coefficients or notifications.

## Fixed comparisons

The primary universe is the historical filtered subset (pre-existing hourly edge and daily cap). Show all detected setups separately as a sensitivity check. Compare every policy with taking each original setup and with remaining flat. Give each original opportunity equal weight. Skips have zero change. A higher return per accepted case alone cannot justify a rule.

1. **Quiet enough** skips busy readings (last day's hourly RMS over 1.2 times last week's). Unknown or invalid volatility is ineligible.
2. **Follow-through** waits for the very next five-minute close. The original setup must still be live. Require the price inside the prior range and on the favorable side of the sweep candle's high-low midpoint. No extra waiting for a later pass.
3. **Combined** requires both, keeps the original distance check at confirmation (room at least 0.30% and at least the distance to the invalidating extreme), and avoids a decision within 15 minutes either side of 00, 08 and 16 UTC. This is a fixed clock screen, not an economic calendar or a claim about actual funding times.

Claude suggested testing volatility, follow-through and session filters. The definitions above adapt those ideas to FCS, preserving the established volatility labels and using consistent UTC times. The opposite sign on the same entry and exit is a diagnostic only.

## Outcome protocol

- 2025 is descriptive. January–November 2026 serves as a later replication, already seen in the earlier unfiltered performance audit. Reserve complete December UTC days through the latest common validated day (at most December 21) for a separate, short check. Never fit these rules on that slice. Exclude cases whose maximum one-hour path and delayed exit could cross each partition boundary.
- Inputs are completed venue candles. The main entry and exit marks are one-minute opens two minutes after each decision. Keep the original close-based exits and one-hour clock. Also test five-minute closes five minutes later for forward observation and one additional bar of delay (seven minutes). If the setup has already ended by the entry mark, abstain. No retrospective limit fills or wick exits.
- Assume 14 basis points round trip for execution (5 fee and 2 slippage per side), stress at 28. These are scenarios. Report before funding and check cases whose full window avoids the fixed eight-hour boundaries. No leverage. Record gross and net change, median, positive share, terminal count, downside and profit factor. No-action return is zero.
- Compare each candidate with taking every setup at the same latency. Use 4,000 paired moving seven-day block resamples on calendar days shared across coins. On the later replication adjust simultaneous 95% limits for three policy comparisons and their absolute returns, pooled and per coin. December is descriptive only.
- Promotion requires positive lower limits against both alternatives, a positive result at doubled cost and at added latency, at least 300 accepted signals over two independent years in at least three coins, profit factor above 1.15 and a minimum of 90 days of new forward observation with execution costs measured. None can qualify solely from this replay. A passing confirmation describes price behavior only.

## Results and decision

**No validated entry.** Keep these rules in observation mode. Every rule lost money after assumed costs in January–November 2026 on every coin. The combined rule's improvement came largely from skipping trades. The setup scanner, phone policy and order logic remain separate.

### January–November 2026 · primary comparison

All columns below use a two-minute delay on each leg. Positive is the share of accepted setups with a gain after 14 basis points of assumed round-trip costs, before funding. Mean per opportunity includes skips at zero. Staying out returned zero.

| Rule | Accepted / 971 | Positive | Mean per accepted | Mean per opportunity |
|---|---:|---:|---:|---:|
| Original | 971 | 33.7% | −0.180% | −0.180% |
| Volatility filter | 799 | 34.9% | −0.165% | −0.136% |
| Next close | 651 | 36.7% | −0.185% | −0.124% |
| Combined | 384 | 34.6% | −0.170% | −0.067% |

The combined rule improved on entering every signal by 0.113 percentage points per original opportunity (approximate simultaneous 95% limits +0.065 to +0.161). Against staying out the corresponding limits were −0.105 to −0.029. The combined rule's gross mean was already −0.030% per accepted case. The average with doubled costs was −0.310%, and with a seven-minute delay it was −0.134% at normal costs. Excluding potential eight-hour boundary crossings or including all setups left the mean negative.

| Coin | Original cases | Combined accepted | Combined net per accepted | Five-minute paper timing |
|---|---:|---:|---:|---:|
| BTC | 218 | 71 | −0.143% | −0.147% |
| ETH | 260 | 109 | −0.189% | −0.181% |
| NEAR | 253 | 116 | −0.184% | −0.143% |
| XLM | 240 | 88 | −0.148% | −0.138% |

The 2025 combined rule admitted 391 of 1,022 cases, averaging −0.148% per accepted case. On **December 1–20, 2026** it admitted 26 of 72, averaging +0.139% gross and −0.001% after costs. Half were positive. These twenty days were held apart for this check only. They are far too short to establish a change in performance.

### Selection versus simply trading less

In a second review Claude suggested testing equal-count random skips. This was an exploratory addition after the initial results. For each of 4,000 random draws, match the number of accepted cases in each coin, side and seven-day block. Price controls at the same decision time and delay. For the later decision, include only opportunities still open at its entry mark. The combined filter returned −16.96 basis points per accepted case versus a random mean of −18.31. Random selections equaled or beat it 23.5% of the time (276 of 384 admissions were exchangeable). None of the three filters showed reliable selection. No conclusion about alternative exit rules follows from this test.

- [Detailed metrics](entry-results.csv) use basis points for return columns. The positive share is a percent. The profit factor divides summed gains by absolute summed losses. The fifth percentile measures downside. The reverse column uses the same marks on the opposite side.
- [Paired uncertainty](entry-limits.csv) covers 30 comparisons with simultaneous limits on the January–November replication.
- [Random-skip comparisons](entry-thinning.csv) report descriptive randomization results. The fixed seven-day groups start on January 1.

## Paper record

Each new filtered signal creates a start record. The next close either ends the setup or freezes the follow-through decision. A further five-minute close supplies the delayed mark only if the setup remains live. The terminal price used for comparison is also delayed by one close. Thus a skipped opportunity still counts in the denominator, even when it ends before any entry. An interrupted observation counts separately as a gap. All setup statuses are observational. Only the filtered subset enters the performance table. The forward counter starts at deployment and never imports replay outcomes.

The host adds events to watch_entry_observations using the winning live_quotes row in the same batch. The primary key prevents a repeated phase changing its record. Public pages expose aggregate counts and the current condition only. A case that never occurs cannot be counted. Downtime can reduce the number of observed setups. The page uses the five-minute comparison because the scanner already sees those closes, avoiding another live feed. The numbers are price proxies with assumed costs. They do not measure fills, leverage or funding.

## Reproduction and integrity

1. Prepare five-minute USD-M files as in [the watch audit](WATCH_AUDIT.md). Use the same coin tickers. For one-minute inputs use [Binance public data](https://github.com/binance/binance-public-data), USD-M monthly klines for January 2025 through November 2026, and daily files for December 1–20. Validate each ZIP against its published SHA-256 checksum. December 21 was unavailable at collection. Use a separate directory for the minute files.
2. Run the following from signals-worker using Python with NumPy and pandas, and Node 24. MINUTES and FIVE are the input directories. OUTPUT is a separate existing results directory.

```sh
python3 scripts/prepare-entry-study.py "$MINUTES"
node scripts/replay-entry-study.mjs "$FIVE" "$MINUTES" > "$OUTPUT/cases.csv"
python3 scripts/score-entry-study.py "$OUTPUT/cases.csv" "$OUTPUT"
node --test test-near-watch.mjs test-xlm-watch.mjs test-major-watches.mjs test-push-policy.mjs
```

All 172 minute ZIPs passed checksum verification. The one-minute rollups disagreed with the five-minute tape on 12 candles. The five-minute exchange series remained authoritative. Excluding conflicts, no-trade windows and partition boundaries left 1,993 of the 1,997 original filtered cases. Unavailable marks exclude the opportunity from the matched delay comparison. In total one additional unfiltered opportunity lacked a mark at one delay. An independent recalculation checked all 31,928 available setup and latency rows. The live comparison totals were also reproduced by the offline runner before the archive-quality and partition exclusions.
