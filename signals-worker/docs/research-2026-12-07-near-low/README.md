# Near today's forecast low: a buy-side day-zone push (2026-12-07)

Asked by Kwame on 2026-12-07: "for the fcs model especially the alert system, i wanna focus on buying (bullish) at or near asset lows so make it send me notifications when an asset is close to the predicted low".

## What ships (worker.js, `dueDayZoneAlerts`)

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
