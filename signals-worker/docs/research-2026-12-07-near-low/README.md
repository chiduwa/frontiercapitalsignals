# Near today's forecast low: a buy-side day-zone push (2026-12-07)

Asked by Kwame on 2026-12-07: "for the fcs model especially the alert system, i wanna focus on buying (bullish) at or near asset lows so make it send me notifications when an asset is close to the predicted low".

## Reviewed long-entry alerts

The push shows the current price, forecast low, lowest trade since 00:00 UTC and percentage above that traded low. Price must be within one quarter of a forecast move of the traded low as well as inside the forecast band. This keeps a bounced price from consuming the day's alert. The spot precheck and confirming five-minute candles use the venue that supplied the forecast. The freshest bar with trades must have opened within the last six minutes, and the session candles must be contiguous. A wick that has already recovered outside the band stays quiet.

| Alert | When it can fire |
|---|---|
| Near forecast low | Price has completed at least 75% of the forecast log fall and is still above the forecast low. |
| At/below forecast low | The current price reaches or crosses the forecast low. A direct touch also consumes the approach alert. |
| Lower entry watch | After an accepted at/below alert, price falls at least one additional forecast log move from the price in that alert. One follow-up per coin per UTC day. |

All three require a fall of at least the coin's usual daily decline and either 1.5× normal cumulative volume or 2× normal hourly volume. The 30-day volume medians are known at the open. On each tick the Worker checks the most recent completed hour and the current hour, including their cumulative volumes. It compares a partial hour to the full hour's norm, so a large burst can qualify as it happens. Hyperliquid candles use coin volume times close as a quote-volume approximation. A forecast for the new UTC date must have been published first. Older builds use their fresh completed-hour readings until the next build supplies the hourly norms.

A rejected push leaves the stages available. The next tick checks a fresh price before retrying. Accepted claims expire and are scoped to one UTC date. An ambiguous acknowledgement, a failed state write or overlapping Workers can still produce a duplicate.

### How close the alerts came to the final UTC low

The five-minute replay used all 365 days of 2025 for BTC, ETH, SOL, XLM, XRP, HBAR and ARB on Binance spot. The measure is the percentage the quoted entry price was above the lowest traded price of the full UTC day, including lows *before* the alert. The entry is the five-minute close observable at the tick. The last candle of the day contributes to the outcome only.

| Stage | Coin alerts | Median above final low | Within 1% of final low | Within 2% |
|---|---:|---:|---:|---:|
| Original near rule | 293 | 2.70% | 19% | 38% |
| Revised near rule | 289 | 2.70% | 20% | 38% |
| Original at/below rule | 685 | 2.28% | 23% | 45% |
| Revised at/below rule | 668 | 2.18% | 28% | 47% |
| Lower follow-up | 208 | 1.97% | 31% | 52% |

- After 256 of 289 near alerts (89%), price traded at the forecast low or lower later that day.
- Before 18:00 UTC, 105/513 first at/below alerts (20%) were within 1% of the final low. From 18:00 UTC it was 81/155 (52%). The late sample has fewer hours left for the low to change. These counts describe alerts at those times, and do not test delaying an earlier entry until 18:00.
- The 208 follow-ups represent 31% of first at/below alerts. On those same 208 coin-days the first alert was a median 5.58% above the final low, and the follow-up was 1.97% above it. The other 460 first alerts had no follow-up.
- On 1,247 coin-days the forecast low traded. The revised at/below notification occurred on 668 of those days (54%). The movement, volume and proximity requirements, and five-minute sampling, make coverage selective.
- Grouping simultaneous coins yielded 868 low-side pushes (2.38 per calendar day), compared with 675 (1.85/day) under the original rule on the same candles. Both figures assume continuous operation and accepted delivery.
- The hourly forecast is rebuilt using only preceding history and today's open. Each five-minute close is evaluated with volume observed by that time, in order, until a stage qualifies. The replay assumes today's forecast is available at midnight. Build delay, network latency, fees, spread and fills are outside this measurement. HYPE and the Hyperliquid fallback have no five-minute evidence in this sample. The forecast coefficients were fitted on a period including 2025, so this is a historical timing audit.

### Reproducing the five-minute review

Download the monthly **spot** five-minute kline ZIPs for the seven USDT pairs from October 2024 through December 2025. Keep their published filenames in one directory. The first three months supply warm-up history. The script handles the archive's switch to microsecond timestamps in 2025. [Binance public market data](https://github.com/binance/binance-public-data)

```sh
node signals-worker/docs/research-2026-12-07-near-low/scripts/replay-five-minute.mjs /path/to/spot-zips
```

Per-coin coverage and stage results are in [five-minute-2025.json](results/five-minute-2025.json).

### NEAR (added 2026-12-07)

Kwame asked the same day: "add NEAR to the alerts too". NEAR joins the day zones through `DAY_ZONE_SYMBOLS` (the favorites plus NEAR). It stays out of `FAVORITE_SYMBOLS`, so the board, rescue pass and accuracy keys are unchanged. Its zone comes from Binance spot, like the seven coins above. The day-zones-v3 coefficients were fitted without NEAR, so it is an out-of-sample coin for the forecast.

The same replay, NEAR alone, 2025 Binance spot five-minute candles (`node replay-five-minute.mjs <dir> NEAR`, [five-minute-2025-near.json](results/five-minute-2025-near.json)):

- All 365 days were complete. The forecast low traded on 186 (51%), the same "about half" calibration as the other coins.
- There were 167 alerts in the year, about one every two days.

| Stage | Before 18:00 UTC: within 1% of the final low | From 18:00 UTC: within 1% of the final low | Median above final low (all) |
|---|---:|---:|---:|
| Near forecast low | 4/29 (14%) | 4/6 (67%) | 3.25% |
| At/below forecast low | 14/81 (17%) | 14/23 (61%) | 2.56% |
| Lower entry watch | 3/18 (17%) | 4/10 (40%) | 3.28% |

These numbers are close to the seven-coin pool: 20% before 18:00 and 52% after for at/below. NEAR's pushes quote NEAR's own line rather than the pooled one, and the counts are small.

### Why the original hourly figures differ

The original gated study below took the first price crossing and *then* filtered by activity. A quiet crossing dropped the coin-day from the study even if a later busy retest would have pushed. Its “low already in” statistic also allowed an additional quarter of a forecast move and measured only lows *after* entry. The reviewed notifications use the five-minute timing counts above. The original methods and results below are retained for comparison.

## Original two-stage implementation (superseded)

The predicted low is the day-zone forecast low: today's 00:00 UTC open x exp(-D^), where D^ is day-zones-v3's forecast fall (see `scripts/day-zones.mjs`). It covers the eight always-tracked coins. Halfway calibrated: about half of days reach it.

On the low side, the Worker's 5-minute tick now pushes at **any hour** (before this change it only pushed after 18:00 UTC, and only at the level). It pushes in two steps, each at most once per coin per UTC day:

| step | when | state key |
|---|---|---|
| near | price <= open x exp(-0.75 D^): three quarters of the forecast fall done, within a quarter of the forecast move of the low | `<date>\|<coin>\|near-low` |
| at | price <= the forecast low | `<date>\|<coin>\|bottom` (the old key, so an 18:00 push already sent is not repeated) |

**Gate (Kwame's follow-up the same day: "the alerts should come when theres been the most movements", then "busy (most activity for the day) and big moves").** A low-side step pushes only when both of these hold:
- **busy:** today's volume so far is at least 1.5x its 30-day norm for the same hours, or the latest completed hour is at least 2x that hour's 30-day norm. Both readings come from the hourly build (`volumeSoFar`, and the new `lastHour` in `scripts/day-zones.mjs`), and are used only while at most 2 hours old.
- **big move:** price is down at least the coin's 60-day median daily fall from the 00:00 UTC open.

If price reaches the low first, that push claims both keys, so a bounce back into the near band stays quiet. Coins due on the same tick share one push. The low side is listed first. The forecast top is unchanged: it still pushes only from 18:00 UTC and quotes the 2026-10 odds by volume.

Each push quotes, for the hours the alert came in (00-06, 06-12, 12-18 or 18-24 UTC), what followed in the replay below. It says "Not a bottom signal" every time.

## Method

- `scripts/replay.mjs` runs the **live** `dayZoneForecast` for every coin-day (8 coins, 2018-01 to 2026-12-06; HYPE from 2025-05 on Hyperliquid's perp). It uses the hourly bars cached by the 2026-10-06 study, topped up to 12-07 by `scripts/topup.mjs` with the same fetchers the build uses.
- Harness check: the old 18:00 bottom rule, run through this code on 2023-01 to 2026-10-05, gives near 0.31, back 0.25, further 0.45/0.93 and drift +4 bp. That matches `DAY_ZONE_EVIDENCE.bottom.all` exactly.
- Detection uses the first **hourly close** beyond the level, standing in for the 5-minute tick (the same convention as the 2026-10 evidence). The entry price is that close. "Any hour" base rates come from every hourly close in the same hours and period.
- Outcomes:
  - **reached**: the near step went on to touch the low that day.
  - **lowIn**: the day's low ended within a quarter of the forecast move of the entry.
  - **further**: the day's low beyond the entry, in forecast-move units.
  - **closedAbove**: the day closed back above the low.
  - **up24**: price 24 h later was above the entry.
- t-statistics are clustered by date, because the coins move together.
- Random-walk check: the same code runs on each coin's hourly bars, shuffled in time (`--shuffle`).

### The trap this avoided

Detecting on hourly **lows** (a touch of the level inside the hour, entry at the level) manufactures a bounce: the shuffled random walk shows +21 to +23 bp at 24 h (t 2.7 to 3.2). That is because a level touched by a wick is a price the rest of the bar recovers from, and the 5-minute tick rarely sees it. With close-based detection, the random walk shows +0 to +5 bp (t <= 0.6). The real bars under touch detection (+13 to +16 bp) were *below* the random walk's figure. Both runs are in `results/summary.txt`.

## First pass, ungated (2023-26; `results/evidence.json`)

| step | UTC hours | n | reached low | low already in | further, median / p75 (units) | closed above low | up 24 h | any hour |
|---|---|---|---|---|---|---|---|---|
| near | 00-06 | 1,093 | 91% | 15% | 1.06 / 1.86 | | 49% | 48% |
| near | 06-12 | 939 | 91% | 16% | 0.85 / 1.40 | | 53% | 49% |
| near | 12-18 | 887 | 84% | 23% | 0.66 / 1.19 | | 50% | 49% |
| near | 18-24 | 410 | 61% | 51% | 0.24 / 0.52 | | 54% | 49% |
| at | 00-06 | 1,019 | | 12% | 1.18 / 2.16 | 42% | 51% | 48% |
| at | 06-12 | 1,081 | | 14% | 0.92 / 1.61 | 43% | 53% | 49% |
| at | 12-18 | 1,397 | | 21% | 0.68 / 1.27 | 39% | 52% | 49% |
| at | 18-24 | 669 | | 48% | 0.27 / 0.55 | 36% | 57% | 49% |

- 2018-22 gives the same picture: reached 85-91% before 18:00 and 60% after, low already in 15-26% before 18:00 and 49-54% after.
- Per coin (near, 2023-26): reached 83-88% and low already in 20-25% on every coin.
- Bounce: the 24 h excess over any hour is -8 to +28 bp (t -0.5 to +1.3) in 15 of 16 cells. The exception is "at, 18-24", with +61 bp (t 2.4) in 2023-26 and +41 bp (t 1.4) in 2018-22. That is one of 16 post hoc cells, and it is not quoted as an edge.
- Volume, ungated: about 5 coin alerts a day, in about 3 pushes (90th percentile 6), estimated at hourly resolution. The gate below cuts this to about 0.7.

**Plain reading:**
- Being close to the forecast low means the low usually still lies ahead. Before 18:00 UTC, price went on to reach the forecast low about 9 times in 10, and only about 1 time in 6 was the day's low already in.
- After 18:00 the alerts arrive closer to the day's real low (about half the time).
- Nothing on record says price rises afterwards more than from any other hour.
- These pushes help with buying at a better price on a day you meant to buy anyway. They do not time a bottom. Waiting for dips over longer spans has lost to buying straight away (dip-ladder study 2026-10-18; lab E012/E020/E022).

## The busy + big-move gate (second pass, same day)

`scripts/replay-gate.mjs` reruns the replay above and records, at each alert, what the Worker can actually see. That means activity from the hour **before** the alert (the build only knows completed hours), plus the fall from the open in units of the coin's 60-day median daily fall. `scripts/gate-filters.py` compares about 20 gates. `scripts/gate-final.py` writes the odds the pushes quote (`results/evidence-gated.json`). Everything is in `results/summary-gated.txt`.

The shipped gate is "LIVE R3": busy (day >= 1.5x or last hour >= 2x) AND fall >= 1x the usual daily fall.

| step | UTC hours | n (2023-26) | reached low | low already in | further, median / p75 | closed above low | up 24 h | any hour |
|---|---|---|---|---|---|---|---|---|
| near | before 18 | 388 | 92% | 14% | 0.88 / 1.44 | | 53% | 49% |
| near | after 18 | 49 | 76% | 33% | 0.40 / 0.71 | | 51% | 49% |
| at | before 18 | 867 | | 14% | 0.89 / 1.55 | 45% | 56% | 49% |
| at | after 18 | 153 | | 42% | 0.30 / 0.60 | 35% | 60% | 49% |

- **Volume:** about 0.7 pushes a day (on 34% of days), down from about 3. Oct-Dec 2026 had 50 pushes in 67 days.
- **Rebound tilt, plain reading:** after busy big falls, price was higher 24 h later more often than from any hour.
  - At the low: 57% vs 49%, +77 bp, week-clustered t 3.1 (2023-26); 57% vs 50%, +76 bp, t 1.8 (2018-22).
  - Every coin is 52-61% at the low.
  - Near the low it is weaker: +45 bp, t 1.2 (2023-26); +121 bp, t 2.1 (2018-22).
- **Counter-case:**
  - It was found after trying about 20 gates.
  - Only 2023-26 clears t 2 at the low.
  - It belongs to the same family as lab E038 (bounce after a 12% fall, Holm 0.11) and E046 FW1 (frozen forward read 2027-06-07), which Codex traced to a few market-wide rebound days.
  - So the pushes show it as history with n, and call it not a tested edge.
- **Random-walk check** (shuffled bars, same gates): no rebound, -88 to +75 bp, |t| <= 1.8. The gate itself does not manufacture one.
- **Live check on 12-07 at 17:09 UTC:** HYPE was below its low (2.2x its usual fall) and ARB near its low (1.4x), but their volumes were 1.3x and 1.0x. Neither was busy, so nothing would push.

## Reproduce

```sh
# 1. hourly bars: the 2026-10-06 study's npz cache -> JSON rows [t,o,h,l,c,qv] in reports/near-low/
#    (python: np.load(f)['t'], ['s'][:, :5]), then top up to today:
node docs/research-2026-12-07-near-low/scripts/topup.mjs
node docs/research-2026-12-07-near-low/scripts/replay.mjs             # events_0.75.json
node docs/research-2026-12-07-near-low/scripts/replay.mjs --shuffle   # events_shuffled.json
python3 docs/research-2026-12-07-near-low/scripts/summarize.py reports/near-low/events_0.75.json REAL approach_close,bottom_close
python3 docs/research-2026-12-07-near-low/scripts/final.py            # evidence.json (ungated first pass)
node docs/research-2026-12-07-near-low/scripts/replay-gate.mjs [--shuffle]   # ev2.json / ev2_shuffled.json
python3 docs/research-2026-12-07-near-low/scripts/gate-filters.py reports/near-low/ev2.json REAL
python3 docs/research-2026-12-07-near-low/scripts/gate-final.py       # evidence-gated.json = DAY_ZONE_LOW_EVIDENCE
```

Run everything from `signals-worker/` with `NEARLOW_DATA` pointing at the data folder. `summarize.py` takes the events file path as written. Stages `approach`/`bottom` are the rejected touch detection; `approach_close`/`bottom_close` are what ships.
