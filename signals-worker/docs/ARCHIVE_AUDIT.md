# The crypto archive identity audit

2026-09-28. The cadence study (CADENCE.md, section 8) found production's daily
crypto archive (`asset_daily_bars`) carrying prices that were not the coin the
engine means. Asked to clean it up, the answer is
`scripts/crypto-archive-audit.mjs`: an audit that runs weekly, fixes what is
clearly wrong, and backs up every row it changes.

## What was wrong

The archive held 374 coins in 511,691 daily rows, 87% of them from Yahoo. A
ticker is not a token, and three kinds of wrong price had built up:

- **Another token under the ticker.**
  - SKY: Yahoo's SKY-USD is Skycoin, so SKY (Sky, ex-Maker) held Skycoin's
    prices from 2017 until Binance took over on 2026-09-23.
  - STRK held Strike (about $13) for years, not Starknet (about $2).
  - HOT, ID, APE, TIA and OP carried other tokens for long stretches.
  - JUP before 2024-01-31 is Jupiter Project, not Jupiter.
  - WLD before 2023-07-24 sat at $0.008, some other token, and W before its
    listing likewise.
  - BEAM, DBR and EDGE, which Binance does not list, are other tokens
    outright: Yahoo's BEAM-USD is the old privacy coin, not Merit Circle's
    Beam.
- **Prices rounded to too few decimals.** Yahoo kept SHIB, BONK, FLOKI, PEPE
  and NIGHT at about six decimals before Binance listed them. 1e-6 to 2e-6 is
  a +69% "day" that never happened.
- **Prices rounded to zero.** 2,847 rows had a close of 0: BABYDOGE (1,918),
  BTT (489), SHIB (258), BONK (175), FLOKI (5) and CATI (2).

**Why the existing guards missed them:**

- `bar-quarantine.mjs` looks for 4x spikes that revert and 10x level shifts.
  These prices sit well inside those bars: Skycoin was 4x off Sky, Strike
  6.6x off Starknet.
- The rounding check judged only a series' last 60 closes, and SHIB's rounding
  was in 2020-21.
- Yahoo's identity check accepted any latest close within 10x of the coin's
  current price.
- The rounded stretches that were caught went in as "stale", which consumers
  skip by default.

## What the audit does

**The reference** is the coin's own Binance daily candle: one token per pair,
full precision, a true UTC close.

- Binance counts as the reference only when its latest close is within 1.5x
  of CoinGecko's current price for the universe's coin, the one the engine
  means.
- A ticker on Binance is not proof either: Binance's ONE is Harmony, the
  engine's ONE is Cross. At 2x or more off, Binance is another token and the
  coin is left alone.

**For a coin where Binance is the reference:**

- **Wrong rows are replaced.** Every archived close more than 10% off
  Binance's close for the same day is replaced by Binance's bar (CoinGecko
  rows are compared a day earlier, their convention).
- **Early history is kept only if it was the same token and not rounded.**
  History before Binance's coverage is marked unusable (a level-shift marker
  at the listing, so `cleanBars` starts there) when any of these holds:
  - more than half of the archive's own rows in Binance's first month
    disagree with Binance (it was still carrying another token);
  - the series jumps 3x or more at the listing (the supplier re-pointed the
    ticker then). Listing days really do move 1.5-2x (YFI, ENS, CRV), so
    smaller jumps don't count;
  - the early history is rounded.
- **A redenomination on Binance's side** (SUN swapped 1,000 to 1 in 2021) is
  handled by comparing only after it.

**For a coin not on Binance** whose latest archived close is 2x or more off
the universe's price, CoinGecko's last year for the universe's id is the
reference. If the archive disagrees there too, that year is replaced by
CoinGecko's closes and the older history is marked unusable.

**Every close of zero** is quarantined as a spike.

**Every replaced row is copied first** to `asset_daily_bars_backup` (migration
0056), keyed by the run.

**Markers are sticky.** Once a coin's early history is marked as another
token, the rows that showed it (its first month on Binance) have been
replaced, so a later run can no longer see the evidence. The first rerun
proved it: it would have dropped 5 of the 19 markers (SKY, HOT, ID, APE, OP).
So the audit only adds markers: a level-shift upgrades a spike or stale mark
on the same day, and nothing is deleted. The markers carry their own version
(`identity-audit-v1`), and the older detector (`quarantine-bars.mjs`) now
updates only its own rows, so neither can overwrite the other.

## What it found (first run, 2026-09-29 03:40 UTC)

| | Coins | Rows |
|---|---:|---:|
| Checked against Binance | 202 | |
| rows off Binance by more than 10%, replaced | 52 | 5,559 |
| early history marked unusable | 16 | |
| Binance lists another token (AI, ONE): left alone | 2 | |
| Not on Binance | 143 | |
| another token outright (BEAM, DBR, EDGE): last year replaced from CoinGecko, older history unusable | 3 | 907 |
| Stablecoins, skipped | 27 | |
| Zero closes quarantined | 6 | 2,847 |

The biggest replacements:

| Coin | Rows replaced |
|---|---:|
| HOT | 1,866 |
| ID | 1,286 |
| STRK | 722 |
| APE | 568 |
| TIA | 496 |
| SKY | 371 |
| OP | 127 |

All of it was applied from `signals-archive-audit.yml`: 6,466 rows replaced and
backed up (13 on a first run that stopped at D1's 100-value query limit, since
fixed, and 6,453 on the rerun), 19 early-history markers and 2,847 zero-close
markers. A dry run afterwards finds nothing left to replace.

Most other coins had one to four days where a Yahoo close sat more than 10%
off Binance's: a glitch, or a gap between venues during a crash. BTC on
2017-12-23 is one. Aligning those to Binance, the venue the bots trade on, is
the point.

## So it does not come back

- **Binance first.** The daily backfill (`backfill-history.mjs`) now takes a
  coin's Binance candles first when Binance's latest close is within 1.5x of
  the coin's current price. It fetches only the last 60 days once the coin is
  archived. Yahoo and CoinGecko are the fallbacks.
- **A tighter identity check.** Yahoo's check tightened from 10x to 3x
  (`IDENTITY_MAX_RATIO` in `archive.mjs`). That rejects Skycoin, Strike and
  the old Beam.
- **A weekly audit.** `signals-archive-audit.yml` runs every Sunday at 06:23
  UTC. It tests first, applies, and keeps its report as an artifact for 90
  days.

- **The scores too** (2026-12-21). Repairing a price did not repair the
  forecast scores already built from it. On 2026-12-21, 14,936 of 351,658
  crypto scores (4.25%, mostly SKY, BEAM, ID, EDGE and HOT) rested on a price
  the archive no longer holds or on another coin's. HOT's typical day read
  15.9% instead of 3.5%. `scripts/outcome-audit.mjs` now runs in the same
  weekly job, after the prices.

## Every close against the futures price (2026-12-21)

About 90 coins have no Binance spot pair. They were checked on their latest
price only, and that was not enough:

| Coin | What was stored |
|---|---|
| BEAM | the old Beam's prices, 2.7x too high in October. The two had converged by the time the audit looked |
| EDGE | another EDGE at a third of the price, December 6 to 14 |
| TAG | one frozen price for 14 months |
| MEW, MOG, POPCAT, DEEP, SPX and about ten more | a block of wrong CoinGecko closes, January 10 to March 27, up to 3x off |

Binance publishes the open interest of each perpetual in dollars and in coins
(`derivatives_daily`). One divided by the other is the futures price at the UTC
close. Over 245,782 stored closes the two differ by 0.1% on a typical day.
Bybit and OKX agreed with the futures price, not the archive, on the disputed
days of 17 coins.

- A stored close counts as wrong when it is more than 10% off the futures price
  and CoinGecko's current history for the coin's id agrees with the futures
  price within 5%. It is replaced by CoinGecko's close for that day.
- A few wrong Yahoo days inside a Yahoo stretch are marked `spike` instead. The
  two suppliers date a close differently, so swapping them would add a false
  flat day.
- Ten or more wrong days older than CoinGecko's one-year limit make the history
  up to them unusable (`level-shift`).
- Where CoinGecko does not side with the futures price, nothing changes and the
  run lists the coin. ONE and PRL are other tokens on Binance. IDOL is a real
  dispute: CoinGecko still serves the odd closes itself.

At the source, the daily backfill now refuses a Yahoo series that disagrees with
the coin's own last 20 stored closes (`yahooMatchesStored`), not only one that is
3x off today's price. CoinGecko, asked by coin id, takes over.

## How a score is judged

- A replayed score was entered at the archived close itself. If either close
  has moved more than 5% since, the score goes.
- A live score needs both prices near the coin's own low to high range for that
  day or the day on either side (35% of room, or three times where the archive
  has only closes).
- A score from before the ticker belonged to this coin goes.
- No candle for one of the days means no verdict. A large move is never a
  reason by itself.
- Everything scored on the same run (each technique, pair and range) goes with
  it, and the summary tables are rebuilt.
- A run that would remove more than 0.5% of scores stops, changes nothing and
  reports a failure. Look at the archive first; `max_share` on a manual run
  raises the limit.

The rows are copied whole into `forecast_outcomes_removed` before they are
deleted. To put a run back:

```sql
INSERT OR IGNORE INTO forecast_outcomes (id, run_at, asset_class, symbol, horizon_minutes, series_kind, series_key, dir, actual_dir, correct, score,
  regime, return_pct, target_at, observed_at, entry_price, exit_price, path_high_pct, path_low_pct, minutes_to_high, minutes_to_low, model_version,
  label_version, evaluated_at, aggregated, provenance)
SELECT id, row_json ->> 'run_at', row_json ->> 'asset_class', row_json ->> 'symbol', row_json ->> 'horizon_minutes', row_json ->> 'series_kind',
  row_json ->> 'series_key', row_json ->> 'dir', row_json ->> 'actual_dir', row_json ->> 'correct', row_json ->> 'score', row_json ->> 'regime',
  row_json ->> 'return_pct', row_json ->> 'target_at', row_json ->> 'observed_at', row_json ->> 'entry_price', row_json ->> 'exit_price',
  row_json ->> 'path_high_pct', row_json ->> 'path_low_pct', row_json ->> 'minutes_to_high', row_json ->> 'minutes_to_low',
  row_json ->> 'model_version', row_json ->> 'label_version', row_json ->> 'evaluated_at', row_json ->> 'aggregated', row_json ->> 'provenance'
FROM forecast_outcomes_removed WHERE removed_at = '<removed_at>' AND row_json ->> 'symbol' = '<coin>';
```

Then run `refreshRollups()` (the nightly replay does it whenever it adds rows).

## What is left

- **Readers that ignore the quarantine** still see the marked early history:
  `archive.mjs`'s daily computations (including the broad market index
  MCAP:BROAD), `market-context`, `market-explanations` and `retrospective`.
  They do get every replaced row. MCAP:BROAD is an equal-weighted average of
  about 370 coins, so one mislabeled coin moves it by about 1/370 of that
  coin's error. Making it quarantine-aware would rewrite its whole history, so
  it was left as it is.
- **AI and ONE** keep their archive as it is: Binance lists other tokens under
  those tickers, and there is no second reference for them.
- **Coins with neither a Binance spot pair nor a perpetual** (AI and BTT) are
  checked only on their latest price.

## Undoing a replacement, or removing a marker

```sql
INSERT INTO asset_daily_bars (symbol, asset_class, date, open, close, high, low, volume, source)
SELECT symbol, 'crypto', date, open, close, high, low, volume, source
FROM asset_daily_bars_backup WHERE audit_run = '<run>' AND symbol = '<coin>'
ON CONFLICT (symbol, date) DO UPDATE SET open = excluded.open, close = excluded.close, high = excluded.high,
  low = excluded.low, volume = excluded.volume, source = excluded.source;
DELETE FROM asset_bar_quarantine WHERE detector_version = 'identity-audit-v1' AND symbol = '<coin>';
```

Tests: `test-crypto-archive-audit.mjs` covers each failure mode on synthetic
series shaped like the real ones: SKY, WLD, a real listing-day jump, SHIB,
ONE, SUN, BEAM. `test-archive-sources.mjs` pins the new identity bands.
