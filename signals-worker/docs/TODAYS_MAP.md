# Today's map

One short view of the tracked coins: the price, the low and high each is reached about 1 day in 5, the bullish setup in progress, its next step, and the chance price trades there in 24 hours. Asked for by Kwame on 2026-12-21 (lab L52). It replaces two dense phone messages with one and is the first panel on the Overview.

| Where | What | Code |
|---|---|---|
| Overview | Panel "Today's map". Nine tracked coins, plus any coin with a setup; the rest behind a button | `worker.js` `renderTodaysMap` |
| Phone, 00:08 UTC | One message, about 1.3 KB. The title names stages reached at the last close | `scripts/levels-watch.mjs` `formatMap` |
| Phone, a 1-in-5 price is hit | Two lines: the price, and the 1-in-20 price beyond it | `formatTouches` |
| Phone, Buy watch | Adds how much lower price could trade in 24 hours, and the setup's end price | `worker.js` `dayLowOutlook`, `dayZoneNotification` |

## Stages

Same words on the phone and the site (`STAGES` in `scripts/setups.mjs`; `test-dashboard.mjs` compares the two). Only the 00:00 UTC close counts.

- **Shape:** a second low is forming near or above the first.
- **Early:** a daily close 5% above that low.
- **Low confirmed:** a daily close 10% above it.
- **Complete:** a daily close above the high between the two lows.
- **Tight base:** 30 quiet days in a narrow range. Completes on a close above it with 1.5x the usual turnover.
- **Ends:** a daily close below the lows, or no finish in 60 days.

A setup is a map, not a forecast. None of 11 tested setups beat similar coins (E063).

## The chances

- The chance is that price **trades** at the level, not that it closes there. The second is lower and is not shown.
- The site uses the expected move (E064). The phone uses the card's own method (E059) until the forward test in `EXPECTED_MOVE.md` is decided, so the two can differ by a few points.
- Beside open setups both hold (E066, every open step shown, on the curves in use). Phone, 2025-26: 6,689 prices, 767 expected, 730 reached. Site, 2024-26: 9,863 prices, 1,139 expected, 1,120 reached.
- Not shown where it failed: marks beyond a **completed** setup (reached 14% to 19% more often than stated), and "ends below" (did not pass in 2021-23).
- After a sharp, busy fall the usual 1-in-20 price was reached 8.7% of the time. The Buy watch therefore uses its own two numbers (`FALL_MOVE`), reached 21.1% and 5.4% of the time. In Codex's replay of the live alert rules the first pushes held ("near" 17.3% and 4.1% of 393, "at" 19.4% and 4.8% of 1,436). A later, lower push did not (29.1% and 7.9% of 189), so it leaves them out.

## Data

- `payload.setups`: `{ version, asOf, coins, missing, rows }`, built hourly by `buildSetups`. `asOf` is the last closed UTC day. A coin already read for that close is not fetched again; a missing one is retried every hour.
- Binance spot daily candles since listing. HYPE uses Binance perpetual candles on the phone. GitHub's runners cannot reach that feed, so the site falls back to Hyperliquid over the same dates.
- The page withholds setups more than 27 hours after their close, and prices more than three hours old, and says so. Between 24 and 27 hours it names the close and drops the NEW marks. An open page redraws itself when either runs out.
- Health check: `setups-today`.

## Switches (trading host)

`LEVELS_STYLE=full` sends the long card again. `LEVELS_SETUPS=off` leaves the setups out. The 1-in-2, 1-in-20, 7-day and support and resistance levels are no longer sent, but every card still records them in `cards-YYYY-MM.ndjson`.
