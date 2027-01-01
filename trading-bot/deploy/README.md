# Hosting the bot on Oracle Cloud

Why it moved off GitHub Actions: two problems with one cause. The `*/5`
schedule **never fired once** (this repo has measured GitHub dropping
high-frequency crons before), and GitHub-hosted runners egress from 7,251
published CIDR blocks covering ~28 million rotating addresses, so a Binance
API key can never be IP-restricted. A single instance you own fixes both.

## Before you create anything: two Oracle-specific traps

**1. Your home region decides whether this can work at all.** Always Free
resources are pinned to the tenancy's home region, chosen at signup and not
changeable. Binance answers **HTTP 451** from restricted jurisdictions — so if
your home region is a restricted one, no amount of configuration on the
instance will help. `setup.sh` tests this first and aborts with that
explanation rather than installing a bot that cannot trade.

**2. Always Free compute gets reclaimed when idle.** Oracle reclaims Always
Free instances whose CPU, network and memory all sit below ~20% for 7 days.
A five-minute Node script is light enough to plausibly qualify — and a
silently reclaimed instance means a silently dead trading bot. Upgrading the
tenancy to **Pay As You Go** exempts you from reclamation while Always Free
resources stay free. Worth doing before you rely on this.

## Creating the instance

**What is actually deployed** (af-casablanca-1, provisioned 2026-09-05):

| Setting | Value |
|---|---|
| Name / shape | `fcs-trading-bot` · `VM.Standard.A1.Flex` · 1 OCPU / 6 GB |
| Image | `Canonical-Ubuntu-22.04-aarch64` (arm64) |
| Reserved IP | `84.8.217.132` |
| Boot volume | 45 GB usable, 6% used |

Shape note, corrected from an earlier draft of this file: **af-casablanca-1
offers ARM only.** `VM.Standard.E2.1.Micro` (the AMD micro shape usually
recommended because it dodges the capacity lottery) does not exist in this
region, so `A1.Flex` is the only Always-Free option here — which means the
lottery is unavoidable. This instance took ~2 hours of retrying at 1 OCPU /
6 GB, the smallest ask available, before a host freed up. Oracle also
rate-limits the launch API itself (`Too many requests for the user`)
independently of capacity, so a retry loop needs a real backoff or it makes
its own odds worse.

Both bot processes run on this one instance, with separate keys — see the note
in [`../README.md`](../README.md). This process/key separation does not isolate
manual Futures trades from the futures bot when both use the same Binance
one-way account. Use a dedicated Futures subaccount/account if hard position
isolation is required.

**Reserve the public IP.** OCI cannot convert an ephemeral IP to reserved in
place: you must release the ephemeral one and create a `RESERVED` public IP
against the same private IP object. Do it *before* creating the Binance key —
an ephemeral IP changes whenever the instance is stopped and started, which
would break the allowlist silently, with every API call rejected and no
obvious cause.

No firewall work is needed: the default security list already permits inbound
SSH and all outbound traffic, and the bot only needs outbound.

## Provisioning

```bash
ssh -i ~/.ssh/oracle_fcs_bot ubuntu@<RESERVED_IP>     # 'opc@' on Oracle Linux

curl -fsSL https://raw.githubusercontent.com/chiduwa/frontiercapitalsignals/main/trading-bot/deploy/setup.sh | sudo bash
```

**Re-running it after pushing a change to the script itself?** Use the local
copy, not the URL:

```bash
sudo git -C /opt/fcs fetch origin main && sudo git -C /opt/fcs reset --hard origin/main
sudo bash /opt/fcs/trading-bot/deploy/setup.sh
```

`raw.githubusercontent.com` serves a CDN-cached copy for several minutes and
**ignores a `?cache-buster` query string**, so a fresh `curl` can silently run
the previous version of the script. That cost real debugging time here: a fix
appeared not to work when the code under test simply was not the code that
ran. The one-liner above is for the first provision only.

It checks Binance reachability, prints the egress IP to allowlist, installs
Node 24, clones the repo, **runs the guardrail tests and refuses to install if
they fail**, creates an unprivileged `fcsbot` user, and installs the timers —
stopped, with two empty env files (futures and spot).

Then:

```bash
sudo nano /etc/fcs-trading-bot.env      # futures key + Cloudflare token
sudo nano /etc/fcs-spot-bot.env         # spot key (a DIFFERENT Binance key)
sudo systemctl start fcs-trading-bot    # one cycle, by hand
journalctl -u fcs-trading-bot -n 100 --no-pager
sudo systemctl start fcs-spot-bot
journalctl -u fcs-spot-bot -n 60 --no-pager
sudo systemctl start fcs-account-journal
journalctl -u fcs-account-journal -n 100 --no-pager
```

Confirm in that log: `equity` is a real number **for the account you intend**
(`/fapi/v3/account` returns your standard USDS-M account, so check the figure
if you meant the Lead Trader portfolio), `signals_contract` shows
`confluence-v7`, skips cite real gates, and there are no `error_*` lines.
Expect **zero opens** — the engine withholds every call during its cold start,
and the bot records unfilled shadow LIMIT proposals instead.

Once that looks right:

```bash
sudo systemctl enable --now fcs-trading-bot.timer      # every 5 min
sudo systemctl enable --now fcs-trading-protection.timer # protection-only every 15 s
sudo systemctl enable --now fcs-spot-bot.timer         # every 4 h
sudo systemctl enable --now fcs-account-journal.timer  # read-only sync every 15 min
sudo systemctl enable --now fcs-trading-bot-update.timer
```

## Operating it

```bash
systemctl list-timers 'fcs-*'                        # next firing
journalctl -u fcs-trading-bot -f                     # follow decisions live
journalctl -u fcs-trading-protection -n 100 --no-pager # resting-fill protection
journalctl -u fcs-trading-bot --since '2 hours ago' | grep decision_open
journalctl -u fcs-bot-update -n 50 --no-pager        # update history
journalctl -u fcs-account-journal -n 100 --no-pager  # imported account fills
sudo systemctl stop fcs-trading-bot.timer            # stop trading now
```

Every timer schedules in UTC (`OnCalendar=... UTC`), not the host's local
clock, so a daylight-saving change can neither move a run nor skip or repeat
one. `trading-bot/test.mjs` fails on a timer without it, and the updater
checks each staged schedule with `systemd-analyze calendar` before it
installs any unit.

The update timer pulls `main` hourly into a detached staging worktree and runs
all guardrail suites there. A failed target never replaces `/opt/fcs`. After a
pass, the updater takes the journal, spot and futures runtime locks and switches
the checkout only for the short install step; services therefore cannot import
a half-switched tree. It neither restarts services nor enables timers. The
decision log is JSON on journald — that is the audit trail, the same role the
Actions job log used to play.

Schema is deployed separately from the host updater. Before pulling a version
that uses a new D1 table, apply migrations from a trusted checkout:

```bash
cd signals-worker
npx --yes wrangler@4 d1 migrations apply frontier-capital-signals-reliability --remote
```

For this release, verify that migrations through
`0031_account_journal_position_snapshots.sql` are reported as applied before
the next bot or journal cycle. Migration 0030 supplies the durable write-ahead
intent required before any live LIMIT submission and the conservative
hourly-OHLC reachability fields used by dry/shadow research; migration 0031
supplies the separate read-only current-position and append-only snapshot
journal tables.

The futures bot now places authorized entries as adaptive `LIMIT`/`GTD`
orders, 4–10% away from the immutable signal reference, and expires them after
the evidence clock (never longer than 24 hours). It reconciles and cancels by
the exact bot client ID. The protection-only timer checks resting fills every
15 seconds without fetching signals or opening trades; it shares the main
execution lease, so the two one-shot services do not mutate state together.
Dry and shadow rows are proposals, not fills. Manual
positions remain alert-only; inspect `foreign_position_*`,
`position_ownership_conflict`, `cancelled_tracked_entry` and
`retired_legacy_assisted_protection` events during rollout.

On an existing host, the updater installs but intentionally does not enable a
new timer. After this release has passed its staged update, explicitly arm the
protection-only timer without stopping or restarting the decision bot:

```bash
sudo systemctl enable --now fcs-trading-protection.timer
systemctl is-active fcs-trading-bot.timer fcs-trading-protection.timer
```

## Going live

`DRY_RUN=true` until you have days of cycles you are happy with. Then set
`DRY_RUN=false` in the env file and `sudo systemctl restart fcs-trading-bot.timer`.

The bot trades a $30 pot, not the account (see the bot README). Make sure the host
runs that version **before** switching to live: `sudo fcs-bot-update`, then
`grep -c bankrollUsd /opt/fcs/trading-bot/src/config.mjs` must not print 0.
The first live cycle logs the pot as `bot_entry_risk`.

Remember what actually gates you: the bot places nothing until
`classSkill.crypto` goes `proven: true` and an individual row earns its full
calibration. Flipping `DRY_RUN` does not change that, and the thresholds must
not be lowered to make it change.

## Rolling the key

The Binance secret lives only in `/etc/fcs-trading-bot.env` (mode 640,
root:fcsbot) — not in GitHub, not in this repo. To rotate: create the new key
with the same IP restriction, edit the file, restart the timer, then delete
the old key on Binance.

## Research recorders (added 2026-10-13, data only)

Two read-only recorders came out of the NEAR/RED liquidation review
(`signals-worker/reports/scenarios/2026-10-12-near-red/`, gitignored). Neither sends
alerts, places orders or writes to D1.

| Unit | What it records | Where |
|---|---|---|
| `fcs-liquidation-collector.service` (always on, restarts daily) | Binance `!forceOrder@arr` liquidation snapshots, from the `/market/ws` route (the old `/ws` route delivers nothing) | `/var/lib/fcs-liquidations/forceorder-YYYY-MM-DD.ndjson[.gz]` |
| `fcs-fuel-shadow.timer` (every 15 min, :04 UTC) | Squeeze-warning signs for 12h after each pushed exhaustion alert: contracts OI change, premium index, account ratio, thrust | `/var/lib/fcs-fuel-shadow/fuel-shadow-YYYY-MM.ndjson` |

The hourly updater installs the unit files but never enables a new unit, so turn
them on once (needs SSH):

```sh
sudo systemctl enable --now fcs-liquidation-collector.service fcs-fuel-shadow.timer
journalctl -u fcs-liquidation-collector -n 20 --no-pager
```

Disable with `sudo systemctl disable --now` on the same names; the updater will not
re-enable them.

## Positioning watch (added 2026-12-03, owner decision L28)

`fcs-positioning-watch.timer` (hourly, :14 UTC) runs `signals-worker/scripts/positioning-watch.mjs`. For every coin in
`signals-worker/scripts/positioning-monitor-config.json` (50 coins from the lab's E028 study plus HYPE), it ranks the 24h
and 72h open-interest change (contracts) against that coin's last 180 days (quantiles frozen at 2026-11-14).

- **Build:** top 5%, with the side named by the price move: shorts into a fall, longs into a rise.
- **Unwind:** OI 3% off its post-build high while price runs half a daily SD against the crowd, within 72h.
- **Pushes:** ntfy (`NTFY_TOPIC`) for the eight tracked coins' 24h builds and unwinds, plus one digest on the first run of
  each UTC day when anything is building. `POSITIONING_PUSH=off` in the env file makes it shadow only; `all` pushes every coin.
- **Account ratio (added 2026-12-03):** each coin's Binance global long/short *account* ratio is ranked against every hour
  since 2021-12 (lab E023 panel; `ls_q` in the config, from `code/account_ratio_quantiles.py`). It appears in build
  messages and the digest. BTC, ETH and SOL push once when they enter their top or bottom 1%, re-arm after leaving the 2%
  band, and stay silent for 24h after a push. The push also shows the top traders' position ratio. Fact wording only:
  whether a crowded reading predicts direction is lab decision L26, not decided.
- **Never:** orders, D1, or direction calls. E028 found size information, not direction.
- **Data:** states and events in `/var/lib/fcs-positioning/{states,events}-YYYY-MM.ndjson`, dedup and active builds in
  `state.json`. The events file is the forward record for E028-D.
- **Refresh:** refresh the quantiles monthly from the lab (`experiments/E028-positioning-buildups/code/export_monitor_config.py`).

```sh
sudo systemctl enable --now fcs-positioning-watch.timer
sudo systemctl start fcs-positioning-watch.service && journalctl -u fcs-positioning-watch -n 5 --no-pager
```

**Moving-average crosses (added 2026-12-03, asked by Kwame).** Once per UTC daily close the same job checks the 50/200-day
cross of the eight tracked coins (Binance futures daily candles) and the total market (CoinMarketCap, dated as on the
Overview card; fetched at most every 6 hours until the new day lands). A new golden or death cross is pushed once,
separately from the positioning notes:
- the close and both averages;
- whether they cross back if the price holds;
- the coin's earlier crosses of the same kind, with what followed 90 days later (marked too few to rely on);
- the tested record: no difference since 2019 on BTC and the total market.

The current state of all nine sits in `state.json` under `ma`. Ledger rows have `kind: "ma_cross"`.
`scripts/ma-cross.mjs`, tests in `test-ma-cross.mjs`.

After a missed day or an outage, every cross since the stored date is pushed, each with its own date, close and
averages (Codex review, 2026-12-03). The series must run on consecutive days: after a missing, duplicate or broken day
only the part after it counts, and a coin with fewer than 201 such days, or stored too long ago to replay, is skipped
with `short or broken series` in the run log. A failed `premiumIndex` or `fundingInfo` call no longer stops the run
(funding interval then reads "unknown interval"), and notes are kept for retry while delivery is paused.

## Market log (added 2026-12-03)

`fcs-market-log.timer` (hourly, :24 UTC) runs `signals-worker/scripts/market-logger.mjs`. It records public data that
only exists live, so later lab studies have a history to test:

- **Deribit options, BTC and ETH:** compact chain; ATM implied volatility at 7 and 30 days (constant maturity), 25-delta
  risk reversal and butterfly, put/call open interest, max pain of the next and the largest near expiry; DVOL; the
  dated-futures basis curve. Deltas are Black with Deribit's mark IV (they match Deribit's own greeks to 4 decimals).
- **Other venues:** OKX, Bybit and Hyperliquid open interest (USD) and funding for every USDT perp; Binance OI for the
  tracked coins and its share of the four-venue total; OKX and Bybit account long/short ratios for the tracked coins.
- **Hyperliquid large accounts:** the top 100 by account value plus the top 50 by all-time PnL (leaderboard cached a day
  in `hl-leaders.json`), their positions, and the per-coin long/short totals. Public on-chain data; kept on the host only.
- **Borrow rates:** Binance margin VIP 0 and OKX lending/loan rates for stablecoins and the tracked coins.
- **Premia:** Upbit KRW-USDT against USD/KRW, Upbit coin prices against Binance, Upbit's total KRW turnover, and
  Coinbase BTC-USD and ETH-USD against Binance.

Files: `/var/lib/fcs-market-log/summary-YYYY-MM.ndjson` (one line per run, the computed readings and per-source errors)
and `rows-YYYY-MM-DD.ndjson.gz` (compact rows, one gzip member per run; `zcat` reads them whole). Each source fails on
its own; the unit fails only when 6 or more of the 9 fail. No secrets, pushes, orders or D1.

```sh
sudo systemctl enable --now fcs-market-log.timer
sudo systemctl start fcs-market-log.service && journalctl -u fcs-market-log -n 3 --no-pager
```

## Futures gap (added 2026-12-11)

`fcs-futures-gap.timer` (hourly, :00:20 UTC) runs `signals-worker/scripts/futures-gap.mjs`: every Binance perpetual's
premium index at the hour's close, one D1 row (`futures_gap_hourly`), for the strength grade on exhaustion alerts
(`signals-worker/docs/EXHAUSTION_STRENGTH.md`). Public data in, no orders or pushes. It waits for the next minute when
this address has used over 1,500 of Binance's 2,400 weight, and stops on a 429.

```sh
sudo systemctl enable --now fcs-futures-gap.timer
sudo systemctl start fcs-futures-gap.service && journalctl -u fcs-futures-gap -n 3 --no-pager
```

## Burst watch (added 2026-12-11)

`fcs-burst-watch.timer` (every 5 minutes, 15 seconds after the candle closes) runs `signals-worker/scripts/burst-watch.mjs`.
Owner decision L43, forecasting lab E057. It pushes the first sudden burst out of a quiet day on any crypto perpetual:
20 times normal volume and 3% up in 15 minutes after a day with a range of 20% or less, when a frozen score says the odds
of a 50% day are about double an ordinary burst's. At most 7 a day. Past odds for a push (April to December 2026): 7% rose
50% within 24 hours, 14% rose 30%, 7% fell 20%, and 65% were lower a day later. It is a heads-up, not a signal to trade.

Files in `/var/lib/fcs-burst-watch`: `state.json`, `fires-YYYY-MM.ndjson` (every burst, pushed or not), `scored-YYYY-MM.ndjson`
(what followed) and `deliveries-YYYY-MM.ndjson` (pushes that needed a retry). Pushes stop by themselves, with one message,
once 150 have been scored over 20 days and the record is clearly worse than an ordinary burst's. `BURST_PUSH=off` mutes it.

```sh
sudo systemctl enable --now fcs-burst-watch.timer
sudo systemctl start fcs-burst-watch.service && journalctl -u fcs-burst-watch -n 3 --no-pager
```

## Flash-risk shadow (added 2026-12-03)

`fcs-flash-shadow.timer` (hourly, :02 UTC) runs `signals-worker/scripts/flash-shadow.mjs`. Owner decisions L27 (a) and
L30 (a) in the forecasting lab: one shadow record, no pushes. For each tracked coin, every hour, it logs:

- the E027 1-hour model (Codex's frozen contract): the chance that a 5% flash move opens in the next hour, with its
  frozen alarm level;
- the E030 models: a flash move within 24 hours and within 7 days, a top-2% 24-hour move, and a top-2% alt week, each
  with its volatility-only reference and its retrained challenger. Each score is ranked against the coin's own last 90
  days and against the frozen training quantiles.

Forecasts settle when their outcome matures (E027's episode detector, ported and checked against the lab's 76 November
episodes). On the first run of each month the champions are retrained on the lab matrix plus every settled host hour.
A challenger replaces a champion only after the model tournament's forward e-process clears it (alpha 0.05 spent
6/(pi^2 j^2); at least 60 daily blocks for 24-hour targets, 20 for 7-day; retire at reverse e >= 20). The E027 model has
no challengers. Size only: nothing here forecasts direction.

Files in `/var/lib/fcs-flash-shadow`: `forecasts-YYYY-MM.ndjson` (one line per coin-hour, including `missed` hours),
`settlements-YYYY-MM.ndjson`, `rows-YYYY-MM.ndjson` (feature history for the ranks), `registry.json` (champions,
challengers, e-values), `runs.ndjson`, `models/` (host-retrained challengers), `bars/` (35 days of 1-minute bars),
`oi/`, `dvol/`. The store is seeded once from the lab export (`experiments/E030-leadup-anatomy/data/shadow/`:
`seed/bars`, `seed/rows.ndjson` as `seed-rows.ndjson`, `train_matrix.csv.gz`). After an outage of more than about 7 days,
reseed. `node scripts/flash-shadow.mjs --verify verify.json` recomputes the lab's verify rows from the store and prints
the largest differences.

```sh
sudo systemctl enable --now fcs-flash-shadow.timer
sudo systemctl start fcs-flash-shadow.service && journalctl -u fcs-flash-shadow -n 3 --no-pager
```

### Recorder data quality update (2026-10-14)

New liquidation rows have `schemaVersion: 2`, retain the complete exchange
payload in `raw` (including `st` and `ps` when provided), and identify the
connection with `epochId`. Binance publishes sampled snapshots, not a complete
liquidation tape. No received message does not mean no liquidations occurred.
Separate `forceorder-health-YYYY-MM-DD.ndjson[.gz]` files record connection
attempts, minute heartbeats, valid/invalid/written/dropped counters, storage
failures and uncertain coverage intervals. Connection, valid-message silence
and close deadlines prevent a silently stuck connection. Both file families
rotate and follow the same retention policy; incomplete compression is
recovered from the retained raw file.

Fuel rows have `schema_version: 2` and protocol `fuel-shadow-prospective-v2`.
They retain candle inputs, OI/account-ratio values and timestamps, source receipt
times, a source-file hash, and separate `price_asof` and
`decision_available_at` times. Missing, stale, duplicate or malformed inputs
leave affected features and combined counts null; valid independent features
remain available. Every eligible alert gets a coverage row, including unsupported
perpetuals and failed sources. `fuel-shadow-runs-YYYY-MM.ndjson` records run
start, expected cohort and completion counts, so an interrupted run is visible.
First valid historical OI and account-ratio baselines are frozen under
`baselines/fuel-shadow-prospective-v2/`; later source revisions are recorded
without changing those baselines.

The timer still runs at :04, :19, :34 and :49 UTC. This prospective protocol
uses the latest closed five-minute boundary at each observation and is not the
historical study's decision grid. Outcome studies must use actual availability
times plus their declared execution delay. Existing unversioned rows stay intact
and must be analyzed separately; missing old coverage cannot be reconstructed.

The Worker CI and host updater both run the offline recorder and delivery
regression suites. After the updater installs a recorder change, restart only
the continuous collector to load it immediately. A manual fuel run records an
additional observation without sending an alert or placing an order:

```sh
sudo systemctl restart fcs-liquidation-collector.service
sudo systemctl start fcs-fuel-shadow.service
systemctl show fcs-liquidation-collector.service fcs-fuel-shadow.service -p ActiveState -p Result
```

## Event watch (added 2026-12-05, owner decision L29)

`fcs-event-watch.timer` (every minute, :20 s) runs `signals-worker/scripts/event-watch.mjs` with
`EVENT_SOURCES=binance,upbit-markets`. It reads Binance's public announcement lists (catalog 48 every run; 49 and 161
every 5 minutes) and Upbit's public market list, and logs every classified event to `/var/lib/fcs-events/events-YYYY-MM.ndjson`.

- **Pushed for every coin:** a new Binance USDⓈ-M perpetual (TradFi and pre-IPO contracts excluded), a new Binance spot
  listing, a new Upbit KRW market. Each push carries Binance prices (1h, 24h, 7d; spot and perp availability) and the base
  rate: lab E029 for Binance events, `signals-worker/docs/LOWCAP_SPIKES.md` section 7 for Upbit KRW listings.
- **Pushed for the tracked coins plus `EVENT_EXTRA_COINS` (comma list in the env file):** Binance Monitoring Tags and
  delistings, Upbit warning flags and removed KRW markets. Logged for every coin.
- **Not pushed:** the first read of each source (it records what is there), anything first seen more than 24 hours after
  posting (logged `stale`), new Upbit BTC/USDT-only markets (logged `upbit_other`).
- **Wording:** facts and history, never a forecast or "buy"/"sell". None of these was tested as a signal from the moment
  of the push.
- **Health:** a source that fails every read for 3 hours sends one note, repeated daily while it lasts. Failed pushes are
  retried for 6 hours. Journal: a line per event, a heartbeat each hour (`journalctl -t fcs-event-watch`).
- **Upbit's notice board** (`api-manager.upbit.com`) answers this host with 403, so the early Upbit signal (the notice,
  usually 1-3 hours before the KRW market opens) runs on the owner's Mac instead:
  `bash signals-worker/scripts/mac/install-upbit-notices.sh <ntfy-topic>` (`--remove` to uninstall).
- `EVENT_PUSH=off` in the env file makes it log only. Tests: `signals-worker/test-event-watch.mjs`.

```sh
sudo systemctl enable --now fcs-event-watch.timer
journalctl -t fcs-event-watch -n 5 --no-pager
```
