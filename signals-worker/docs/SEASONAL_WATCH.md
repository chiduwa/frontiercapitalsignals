# Season check

Research only. It records what each coin did at the same time of year in earlier years, freezes a forecast before the outcome, and scores it against plain history. It feeds no bot, no weight and no published signal, and writes nothing to D1.

Code: `scripts/seasonal-watch.mjs`. Tests: `test-seasonal-watch.mjs`. It runs at the end of `scripts/sim-watch.mjs`, on the same timer (00:41, 06:41, 12:41 and 18:41 UTC), in its own folder, `/var/lib/fcs-sim-watch/seasonal`. The weekly 7, 14 and 30 day simulations are unchanged.

## What is recorded

| Start | When | Held | Judged on |
|---|---|---|---|
| Weekly | Every Monday, all year, from Sunday's close | 7, 14 and 30 days | Same close |
| P-55 | Dec 27, from the Dec 26 close | 5 days | Same close |
| P-56 | Jan 1, from the Dec 31 close | 14 days | The Dec 26 close, as in the lab study |

Coins: BTC, ETH, SOL, XRP, XLM, HBAR, ARB, HYPE, NEAR, BNB, TRX, ZEC, DOGE, LINK.

For each start the past years are the same calendar date in every earlier year. Counts are kept for all of them, for years with the same 30-day direction as now, the same 14-day direction, and both. The 30-day group is the main one. That was fixed before any forward result.

The forecast is the coin's plain history moved a little towards those years, with weight n / (n + 10). With fewer than 3 past years there is a count and no forecast. HYPE and ARB are in that position for most dates.

## What keeps it honest

- A row is written once, with a sha256. An edited row is left out and reported.
- Entry is the frozen close for weekly and P-55 starts, even if the feed later revises that day. `feed_entry` keeps the feed's later figure. P-56 is issued before its entry exists, so its entry is the feed's Dec 31 close.
- Up to 8 hours after the start is on time. Every row keeps `first_day_hours`, and anything over 1 hour is labelled in the message and counted as `partialFirstDay` on the board.
- 8 to 36 hours is late: scored, shown, never in the record.
- After 36 hours, or with no complete candles in time, the start is written down as missed. It is never filled in later.
- A window with a missing candle waits 10 days, then is marked unscored.
- Impossible dates and impossible candles are dropped.
- The record counts start dates as well as coins, because the coins move together. Under 20 start dates it says "Too few to judge."

Scores: chance of a rise (Brier), range (quantile loss and 80% cover), right or wrong lean, and the furthest price went below and above the entry.

## What the past says

Replay on public prices, starts from 2021 to December 2026, main group, each start cut at its own close:

| Start | Right | Plain history right | Brier gain | Starts where it was closer |
|---|---|---|---|---|
| 7 days | 743 of 1442 | 759 | -0.0035 | 130 of 263 |
| 14 days | 760 of 1431 | 787 | -0.0023 | 133 of 262 |
| 30 days | 751 of 1409 | 795 | -0.0063 | 119 of 260 |
| P-55 | 18 of 26 | 19 | +0.0106 | 3 of 5 |
| P-56 | 17 of 26 | 12 | +0.0175 | 3 of 5 |

The weekly leans did slightly worse than plain history. P-55 and P-56 have five start years and were found on these same years, so their rows prove nothing. Repeat with `node scripts/seasonal-watch.mjs replay out.ndjson`.

## The message

One a day: each coin's count and lean, how open windows are going, and every result since the last message with the lean marked right or miss. Results whose prices came late are listed when they arrive. A failed send is tried again the same day, and its results carry over to the next message.

## Switches

Both are on. Kwame chose recording and phone on 2026-12-26.

1. Recording: `Environment=SEASONAL_WATCH=on` in `trading-bot/deploy/fcs-sim-watch.service`.
2. Phone: `season-check` is in `ON` in `push-policy.js`. To silence it, move it to `MUTED` with a reason and move its row in `docs/PHONE_ALERTS.md`. Recording carries on.

`test-seasonal-watch.mjs` pins both, so a change to either changes that test in the same commit. Once on main, the host updater runs the tests, reinstalls the unit and reloads systemd. The next run of the timer picks it up. Nothing needs a restart. Setting the first switch to `off` stops it and keeps the record.
