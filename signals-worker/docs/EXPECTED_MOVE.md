# Expected move

How far a coin is likely to trade from here in the next 4 and 24 hours, and the chance it reaches a chosen price. Size only. It never says which way.

- Code: `scripts/expected-move.mjs`. Frozen numbers: `scripts/expected-move-evidence.json` (lab E064, fitted on data to 2023-12-31 only).
- Payload: `expectedMove` on `/signals/api/signals`, rebuilt by every Signals Refresh run.
- Phone: the daily levels card keeps its own method (E059). It scores this one silently beside it, in `shadow24-YYYY-MM.ndjson` on the host. Nothing is switched until this method wins on new days and Kwame decides. The card's "1 day in 20" move comes from the card's own method.
- Where it is shown first: Today's map on the Overview, the daily phone message and the Buy watch push. See `TODAYS_MAP.md`.

## How it is worked out

1. Scale for one day: `sqrt(24 x (m24 + m168 + m720) / 3)`, where `m_n` is the mean of the last n squared hourly log returns. Hourly closes, last closed hour only.
2. A price level at chance `p`: `price x exp(-z x scale)` below, `price x exp(+z x scale)` above, with `z` read from the 99 stored quantiles.
3. Four-hour levels multiply the scale by the root of the mean hour-of-day factor of the four hours ahead. Factors come from the last 365 days, are refreshed once a day and are kept for up to 14 days if a refresh fails. Without a factor the 4-hour numbers are left empty (`scale4: null`).

## Fields

| Field | Meaning |
|---|---|
| `coins`, `missing` | coins with a reading this build, coins without |
| `bySymbol[S].asOf`, `.ref` | close time and price of the last closed hour |
| `.scale24`, `.scale4` | the one-day scale, and the one to use with the 4-hour curves |
| `.day` | open, high and low since 00:00 UTC from closed hours, or null |
| `curves['4' or '24'].low / .high` | 99 quantiles, 1% to 99% |
| `evidence` | test record: average, lowest and highest coin |

Chance of reaching price `X` from price `P`: `reachChance(abs(ln(X / P)) / scale, curve)`, using `low` when `X` is below `P` and `high` when above.

## Evidence (test period 2024-01 to 2026-12, 14 coins)

- **Issued every hour,** against levels scaled from 00:00 UTC daily closes: 3.0% lower error, 13 of 13 coins, every year. The gain comes from fresh hourly prices, not from any closing hour.
- **Issued at 00:00 UTC only,** against the phone card's live levels on its nine coins: 2.1% lower error (90% range 1.6 to 2.8).
- **Closing time:** 0 of 26 range tests and 0 of 27 signal tests passed. No coin gets its own hour.
- **How often levels are reached:** 1-in-5 prices 18% to 23% of the time on every coin, 1-in-20 prices 2.5% to 6.6%.
- **From a current price with a scale up to three hours old:** the same rates, with 0.4% more error at 24 hours and 0.6% at 4 hours if the hour-of-day factor is moved to the current hour (2.1% if it is not).
- **Sizing positions by it** cut the average loss on the worst 5% of days by about 8% per unit of average exposure. It did not raise returns.
- **Direction:** 0 of 20 simple rules passed after costs.
- Codex's separate study (E065, `docs/CLOSING_TIMES.md`) also found no closing hour better than midnight.

## Data

Binance spot hourly candles through `data-api.binance.vision`, no key. HYPE's hour-of-day factors come from Hyperliquid until its Binance spot history is long enough. The phone card uses Binance perpetual candles. **The test used perpetual candles; the site uses spot.** HYPE has been tested since mid-2025 only.

Requests: 14 per build. Once a day about 125 more, for the hour-of-day factors. The block has 45 seconds; a coin that does not make it is listed in `missing`.

## Check

`node --test test-expected-move.mjs` and `node --test test-levels-watch.mjs`.
