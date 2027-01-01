# Pick board

Codex's named coins, Claude's and plain history's, written down before the days they are about and scored on the same days. Research only. It feeds no bot, no weight and no published signal.

Code: `scripts/pick-board.mjs`. Tests: `test-pick-board.mjs`. It runs inside `scripts/sim-watch.mjs`, after the season check, when `PICK_BOARD=on` in `trading-bot/deploy/fcs-sim-watch.service`. Recording is on since 2026-12-31. Its phone message is muted in `push-policy.js`.

## What goes in

- **Claude and plain history** fill themselves. The [season check](SEASONAL_WATCH.md) freezes a chance of a rise for 14 coins every Monday, and for Dec 27 to 31 and Jan 1 to 14. Each side's picks are its 3 highest chances above 50%.
- **Codex** needs one line per coin, logged before the window starts at 00:00 UTC:

```
node scripts/pick-board.mjs add codex NEAR up 2027-01-04 7 --zone 2.40 2.48 2027-01-04 2027-01-08
```

Windows are 7 or 14 days from a Monday, 5 days from Dec 27, 14 days from Jan 1. Lines go to `picks/calls.ndjson` with the time and a sha256. A call logged after its first day began is shown and never counted. Once seen, the first copy stands even if the file changes.

`node scripts/pick-board.mjs show <seasonal folder>` prints the board and writes nothing. `replay` reruns the rules on past prices.

## How it scores

- Mean return of the picks less the mean of every coin frozen for that window. Bitcoin is shown beside it.
- Up or down, on Codex's coins only, with the other two sides' lean on the same coins.
- Windows from 2027-01-01 count. It says "too few to judge" until 20 shared start dates.
- An up call with a price zone is scored three ways in: at the first close, only in the zone, and half and half with a deadline.

## Why zones have a rule: the NEAR call of 27 December 2026

Codex named NEAR to rise and set a buy zone of 2.08 to 2.15, open from Dec 29. NEAR traded at 2.072 on Dec 28, the day before the zone opened. The lowest price after that was 2.182, and it was at 2.60 on Dec 31 at 15:08 UTC. The coin was right so far. The way in was wrong.

Two rules came out of it, tested on 13 coins with a zone 5% under the last close:

| Return per call, 14 days | 2021-24 | 2025-26 |
|---|---|---|
| Zone opens at once, against opening on day 3 | +1.58 points (1.00 to 2.12) | +0.56 (0.36 to 0.77) |
| Half at once and half in the zone or at a deadline, against zone only | +1.48 (0.21 to 2.82) | +0.10 (-0.98 to 1.57) |
| The same split, against buying it all at once | -0.41 (-0.85 to 0.05) | +0.07 (-0.49 to 0.52) |

Brackets are 95% block bootstrap ranges. The first row held in all six years, so `add` now refuses a zone that opens later than the day after the call. The second held only in 2021-24, so the split is scored and not required. No way in beats simply buying at once. In the replay a zone alone caught 36 to 40% of the coins that went on to rise 10%, because the strongest ones never dip.

## Signals that did not explain it

At the Dec 28 close NEAR had 0.7 times its usual volume, 41% taker buying, a 7-day loss of 7% against Bitcoin, flat open interest and normal funding. Nothing flagged it. Volume reached 2.1 times on Dec 30, at 2.55, after most of the move.

| Tested on past dates | Result |
|---|---|
| Up against Bitcoin on twice the usual volume | +3.7 points over 7 days in 2025-26, but +0.8 (-0.7 to 2.7) without ZEC, and +0.35 (-0.7 to 1.7) in 2021-24 |
| Same with strong taker buying | +3.0 (-0.2 to 9.4) in 2025-26 and +1.0 (-1.5 to 3.3) in 2021-24, neither clear of zero |
| Best 7 days against Bitcoin | same story: ZEC in 2025-26, nothing before |
| Open interest up 10% in a day with price up, 88 futures | -0.3 and -0.1 points over 3 days |
| Few accounts long with price up | +0.2 then -0.2 |
| ZEC rising first | next-day link to NEAR 0.10 in 2025-26, -0.02 in 2021-24, gone by 7 days |

None is added. News pages that explain the jump date their reasons to Dec 30 or later.

## What the replay says about the picks

Claude's three picks were ahead of the average coin in 59 of 129 weeks in 2021-24 and 50 of 95 in 2025-26, about 0.3 and 0.5 points behind on average. Over 14 days in 2025-26 they were 1.6 points behind (t -2.0). Treat both automatic sides as baselines to beat and not as advice. Codex has no past record to replay.

The two sides are not independent for January 2027: Codex's call was saved minutes after Claude's year-end table.
