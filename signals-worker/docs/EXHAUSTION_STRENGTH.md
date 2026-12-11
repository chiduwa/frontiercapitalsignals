# Exhaustion strength and the post-move wording

Owner decision L42 (a), (b) and (d), approved 2026-12-11. Evidence: `fcs-forecasting-lab` E054 (grade, "now reversing")
and E056 (futures gap). Codex review of both, and of this code, is still to come.

## Strength, 0 to 5, on every exhaustion alert for a thin or mid-size coin

One point each:

| Sign | Rule | Read from |
|---|---|---|
| Huge volume | hour at 100x its 48h median or more | the scan's bars |
| Big hour | open to close up 10% or more | the scan's bars |
| Thin coin | 30-day median hourly volume under $33K on Binance spot | the scan's bars |
| Quiet market | median coin up 2.5% or less over the same 24 hours | the scan's bars |
| Futures below spot | premium index -0.686% or lower at the hour's close | `futures_gap_hourly` |

Futures at +0.048% or higher takes one off. Without a futures reading the grade is out of 4. The two gap cutoffs are
2023-24's lowest and highest fifths.

Lower 72 hours later (`STRENGTH_EVIDENCE`; Jan 2023 to Oct 2026, delisted coins included; an ordinary hour 55%):

| Strength | With futures | n | Spot only | n | Live since 2026-10-13, with futures |
|---|---|---|---|---|---|
| 0 | 66% (pooled with 1) | 2,959 | 64% | 527 | 5 alerts |
| 1 | 66% | 2,959 | 72% | 2,584 | 65% of 54 |
| 2 | 74% | 1,855 | 75% | 3,693 | 64% of 126 |
| 3 | 80% | 1,573 | 82% | 1,953 | 84% of 121 |
| 4 | 83% | 988 | 85% | 793 | 88% of 94 |
| 5 | 87% | 401 | | | 94% of 47 |

The live column was a falling market (ordinary hours lower 65 to 69% of the time). The four spot signs were chosen on the
historical sample, so its column flatters them a little; the gap cutoffs and the live column do not have that problem.

It is not a short signal and the text never calls it one: at every strength about 4 in 10 coins traded 20% higher at some
point within two weeks, and a 72-hour futures short made about nothing in 2024 and 2025.

**Plumbing.** GitHub's runners get HTTP 451 from Binance futures, so the bot host reads the gap: `fcs-futures-gap.timer`
at :00:20 runs `scripts/futures-gap.mjs` (about 515 coins, 90 seconds, backing off when the address nears Binance's
limit because the trading bots share it) and writes one D1 row an hour, kept 14 days. `live-scan.mjs` picks the row up
about four minutes past the hour. If it is missing, the alert goes out graded out of 4 and says there was no futures
reading. Which alerts get pushed has not changed.

**Record.** `surge_signal_log` keeps `strength`, `futures_gap` and `market_median24` for every exhaustion cast. Frozen
forward read: 2027-01-22 (lab E055 AMENDMENT-2 and E056 FORWARD.md).

## Post-move alerts: "now reversing" is gone

The label fired whenever the 1, 3, 6 and 24-hour changes disagreed. After a fall that pointed the wrong way: higher a day
later 43% of the time with the label, 58% without (22,168 falls of 10%+ in six hours, Nov 2022 to Nov 2026). It usually
meant the coin was still up on the day, so the fall was a pump being given back.

A crypto fall now says (`fallReading` in `notify.mjs`, figures in `FALL_EVIDENCE`, measured on hourly sampled prices as
production sees them):

- whether the coin is still up on the day ("giving back a pump": higher three days later 38% of the time) or down on the
  day too (57%, and 48% in 2026);
- how far back it has come from its six-hour low to its six-hour high, and how often the price then went under that low
  within three days (97% overall).

Rises and stocks only lose the label.
