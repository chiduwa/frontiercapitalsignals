# Phone alerts

One file decides what reaches the phone: [push-policy.js](../push-policy.js). Detection, scoring and the pages never read it. A muted alert is still found, recorded and shown.

Kwame, 2026-12-21: "turn off alerts that dont add much/i cant use the infor for trade or decision making". The test for each alert: does it change what he would do, and does its own record support that? Counts below cover the 14 days to 2026-12-21.

## On

| Alert | When |
|---|---|
| Today's map | Once a day, 00:08 UTC |
| Touch alerts | Price reaches its 1-in-5 low or high for the day. A high alert also names the weakest one or two of the other coins at that moment, a low alert the strongest, with an open five-minute setup on BTC, ETH, NEAR or XLM listed first (Kwame, 2027-01-01). In the 2024 to 2026 replay the named coins moved no further than the rest |
| Broad move after a touch | Quiet. Within four hours of the first two high or low alerts of the day, when the other coins have moved at least 0.5% the other way and two thirds agree |
| Buy watch | Price near the low for the day |
| Volume warnings | Coins he holds or follows, and other coins only at strength 4 or 5 with a futures contract. When the futures side could not be read for that hour, from strength 3, and the message says so |
| One-hour follow-up to a volume warning | Only when volume is still hot and the price has held |
| Post-move spikes and drops | Coins he follows, and the whole market |
| Five-minute positioning spikes | Coins he follows |
| Ranges | One short note at 12:00 UTC, 24-hour ranges only |
| His positions, liquidation risk, the bot | As they happen |
| Exchange listings, delistings, hacks | As they happen |
| Trend turns, average crosses, weekly story, cycle and simulation notes | As before |
| Season check | Once a day, research only. See [SEASONAL_WATCH.md](SEASONAL_WATCH.md) |
| Data and job problems | As they happen |

Followed coins: XLM, NEAR, BTC, ETH, SOL, XRP, HBAR, ARB, HYPE.

## Off

| Alert | Why |
|---|---|
| Five-minute setups on NEAR, XLM, BTC, ETH, with their daily brief and level touches | 278 of 1,997 replayed alerts reached their mark and 1,028 failed first |
| Big move building | 12% moves came up (85) about as often as down (93) |
| Sudden burst | Of 67 alerts, 6 rose 30% or more, 8 fell 20% or more, 23 were higher a day later |
| Stand-out coins | 3 of 18 kept pulling away |
| Calm creep | 2 of 7 continued |
| Consolidation | A calmer day follows, with no direction |
| Best hour (BTC, ETH) | The average gain is smaller than the cost of the trade |
| Forecast top | Reaching the forecast top is not a top |
| Big-move list | No direction |
| Missed moves | Already over |
| Positioning builds, unwinds, account extremes and their daily digest | No direction |
| Pick board | Research only. Recorded, not sent. See [PICK_BOARD.md](PICK_BOARD.md) |

## Bring one back

Delete its line from `MUTED` in `push-policy.js`, move it to `ON`, and push to main. The Worker reads it on deploy and the host after its next update. `test-push-policy.mjs` fails if a listed alert has no gate in the code.

## When a push does not go through

- Nothing counts as sent until ntfy accepts it. Long lists are split into several messages and each one is marked by itself.
- A refused range note is tried again on the next hourly runs for three hours, marked with the time it was made. The ranges are issued and scored either way.
- A refused sudden-move push is tried again at the next build, only while the move still holds.
- A Buy watch message that expired unsent does not use up the coin's one alert for the day. It fires again at the new price.
- A note saved for later is dropped if its kind has been switched off since.

## How a volume warning is scored

By the coin's own hourly candles: from the close at the warning to the close exactly 24 (or 72, or 168) hours later, against the market over the same hours. `scripts/surge-scoring.mjs`. Before 2026-12-21 the last price at the time of scoring was used, on average about an hour early and once 150 hours late. Scored again exactly, the 1,095 decided warnings came out at 76.6% right instead of 76.2%.

"You hold it" is said only for a long position open on the futures account in the last 6 hours. That list is read at the moment of sending and never stored or logged.

## How recording still works

- A volume warning kept off the phone is stored with `notified = 2` in `surge_signal_log`. A later run in the same hour does not offer it again, it gets no one-hour follow-up, and the squeeze log still includes it.
- Follow-ups that stay off the phone are still written with their state.
- Sudden moves write a `notification_log` row for every coin, which the public feed reads.
- Ranges are issued and scored at every digest hour, as before.
- The five-minute watches save their reading, coverage and ended setups every run.
