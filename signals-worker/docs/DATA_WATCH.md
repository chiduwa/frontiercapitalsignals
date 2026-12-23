# Data watch

Asked for by Kwame on 2026-12-20: "put systems/measures in place to ensure that we always get accurate and timely data else our models might be useless."

## What the audit found (2026-12-20)

| Area | Finding |
|---|---|
| Stored daily history | Sound. 14 coins, 90 of 90 days, closes within 0.6% of Binance |
| Ticker mix-ups | None in 187 coins. The daily-history match already checks price |
| Buy watch push | Had no spot prices. Binance refuses Cloudflare's network (HTTP 403), so about 280 of 288 scheduled looks a day failed, every day from 12-13 (the oldest day checked) to 12-20, and nothing reported it |
| Site's own pushes | 49 refused and 16 timed out in a week, and a refused best-hour push was counted as sent |
| Site live prices | Wrong or old. Binance.US last trades up to 11% off, one price of zero, and at 17:52 UTC all 37 were an hour old but stamped "now" |
| Host jobs | Nobody watched them. The account journal failed 1,403 times in two weeks in silence |
| Database | 200 to 340 refused requests a day on the host, most of them around the microstructure job's full re-read every 15 minutes |

## What is in place

0. **Quote relay** (`scripts/quote-relay.mjs`, `fcs-quote-relay.timer`, every minute on the host at :42). The host can reach Binance and the Worker cannot, so the host stores Binance's spot prices in D1 (`live_quotes`): every USDT pair with 500 trades a day, the 5-minute bars since midnight UTC for the nine Buy watch coins, twice an hour their completed days for scoring past pushes, and every fifth minute CoinGecko's price for the few coins Binance does not trade (CoinGecko answers 429 to Cloudflare; `/api/prices` lists the ids in `feed.gecko`). The Worker refuses a stored Binance row over 5 minutes old, a CoinGecko row over 10 minutes old (it is refreshed every fifth minute), or one from the future, and then asks the exchange and CoinGecko itself. Each part is saved on its own, so a failed Binance call keeps good candles and CoinGecko prices, and a bad answer never overwrites a good row. The Buy watch needs only the candles. The data watch checks the age of the rows and that all nine Buy watch coins are in them.
   The same job sends phone pushes that ntfy.sh refused from the Worker. ntfy answers 429 to Cloudflare's shared addresses, so on 12-14 every try from 18:00 to 19:35 UTC failed. `sendPush` in `worker.js` tries once and otherwise leaves the push in D1 (`push_outbox`), one copy per alert; it goes out within a minute, never once it is more than 10 minutes old, and a best-hour push never after its hour starts. A Buy watch alert that never reached the phone stays out of the live record, which times each alert from its delivery, and a coin already queued is not pushed again in another group. The account-journal push keeps its own retry.
1. **Live prices** (`worker.js`, `buildLivePrices`). Binance's global book (relayed) first, CoinGecko by coin id for the rest. A zero price, a quote over 15 minutes old by its source's own clock, with no time or with one in the future, or one more than 1.5 times from the build's price is refused; a real jump that large shows once both sources agree on it. Two coins that share a ticker get no live price and keep their hourly one. A price nobody answered keeps `copied_from`, and when most are copies `/api/prices` reports the build's time. Copies never set the day's high or low, never place a coin in its day range, never fire a push and never replace a newer hourly price, on the server or on the page.
2. **Data watch** (`scripts/data-watch.mjs`, `fcs-data-watch.timer`, every 10 minutes on the host).

   | Group | Checks | Limit |
   |---|---|---|
   | jobs | every scheduled job finished a good run recently; one in progress only delays an alarm | per job, `JOBS` |
   | exchanges | Binance futures, Binance spot, OKX, Bybit agree on 14 coins; server clock | 1.5%; 2 s |
   | candles | 24 hourly candles closed, complete, in order, possible, and close to OKX | 1.5% |
   | site | build and price age, prices against the exchanges, age of the relayed prices, pushes that never reached the phone | 3 h, 20 min, 2%, 5 min, none |
   | history | 10 days of stored daily closes against Binance, once a day | 1%, stored by 12:00 UTC |
   | recorder | liquidation recorder connected, saving and losing nothing; open interest still stored | 30 min |
   | records | the daily refresh finished every part; the weekly price and score check ran; volume warnings are being scored; open interest is stored for every followed coin; once an hour | 40 h, 9 days, 10% open, 30 min |

   A problem is pushed when seen twice, again after a day, and once more when fixed. One that comes and goes is pushed at most every 6 hours, or hourly when money depends on it. Trade jobs and wrong exchange prices are sent as high priority. `DATA_WATCH_PUSH=off` silences it, and what was found while silent is pushed when it is switched back on.

   A check that could not be made is its own problem. A fault clears only when the same coin, candle, day or job has been seen healthy twice, and an exchange that hangs cannot hold up the rest for more than 75 seconds.
3. **Who watches the watch.** Each look writes one row to D1 (`data_health`). The hourly build publishes its time and status (no details, the payload is public) as `payload.dataHealth`, and `health-check.mjs` fails (`data-watch-alive`) if the row is over 45 minutes old, or from 2026-12-21 06:00 UTC if there is none. The watch in turn checks the site.
4. **Model inputs** (`health-check.mjs`). Warns when the tournament, day zones or hourly levels were built on old data, cover too few coins or are missing, and when under 80% of live prices are live.
5. **Database load** (`scripts/microstructure.mjs`). Windows are still collected every 15 minutes. The full re-test of 831,592 stored rows runs every 6 hours instead of every time. The time is kept only when a whole pass finishes, so a failed one is repeated on the next run.

6. **Jobs that say what failed** (2026-12-21). The daily refresh carries on when one part fails, and it reported success for six weeks while the best-hour table and the fundamentals half of the cross-section failed every day: one read had outgrown D1's 50 MB answer limit. Both are now read a few coins at a time (`readBySymbol` in `d1-client.mjs`), and the refresh leaves a `data_health` row naming every failed part, which the records group reports.

7. **Inputs that must be new** (2026-12-23, `scripts/model-inputs.mjs`). The daily job reported "ok" whenever its own steps ran. That hid a day with no stock closes and a 2-year yield that had ended on 11-27. As its last step it now checks the newest date of each input table and how many stocks have the last US session (from Yahoo's own dates, so holidays need no calendar). Anything old is added to the failed parts above, so the phone message is the one that already exists.
8. **Old numbers are not read as today's.** `loadRecentBars` leaves out a series with no bar for 6 days and the technique abstains. Before, `yieldcurve` voted bearish on every coin sampled, every day to 12-22, on five days of yields that ended on 11-27.
9. **Blank closes** (`yahooCloses` in `worker.js`). From 12-22 Yahoo sent `close: null` for the newest session of every stock. It is filled from Yahoo's official last price when that price is from the same session. The archive also requires the closing bell, since its rows are never corrected. A blank left in the middle is filled from the next day's "previous close" only when no weekday lies between.
10. **2-year yield** from the US Treasury (FRED when it is down), not the thinly traded 2YY=F future. Rows before 2026-11-28 are the old series. `yieldcurve` does not vote until it passes a retest on official yields (`YIELD_CURVE_VOTES` in `build-signals.mjs`).
11. **Live prices through a busy database.** The Worker's cron waits up to 20 seconds in all for refused relay reads, and the wait counts as age. Then it keeps the last quotes that are still under 15 minutes old (`feed.kept`) with their own time. Hourly copies are the last resort.
12. **Daily job backstop.** If the daily refresh has not reported by 12:00 UTC the Worker starts it. The job first checks whether today's run has reported, so the late one of the two does nothing (`force` overrides). A run that reported a failed part gets one more try at noon.

## What it does not do

- It does not switch off a model, an alert or an order. It tells a person.
- It does not check stock prices or CoinMarketCap totals against a second source. It checks that stock closes arrived, not that they are right.
- The feed clock records an update attempt. Crypto board rows show individual observation times in UTC and mark an older retained value with “Last”. Stock quotes still use the feed clock.

## Switching it on

The host's updater installs timers but does not enable new ones. Once, on the host, the relay first: `sudo systemctl enable --now fcs-quote-relay.timer`, then `sudo systemctl enable --now fcs-data-watch.timer`, then check that `/var/lib/fcs-data-watch` has a look and that the next build carries `dataHealth.checkedAt`.

- Limits are first settings, not fitted ones. Every look is kept in `/var/lib/fcs-data-watch/looks-YYYY-MM.ndjson` so they can be tuned on real false alarms.

## Adding a job

`test-data-watch.mjs` fails if a new `fcs-*.timer` is in neither `JOBS` nor `UNWATCHED`.

## Verifying the relay

The relay starts at second 42 and the monitor starts at second 45. A long sequence of successful runs can therefore appear to have no completed run. When the relay is still running, the monitor checks again after 5, 12 and 20 more seconds. Only the same invocation may supply its exit status. Other jobs keep their original observations. Missing database reads for relay timestamps or pending notifications are separate failures. The previous failure still needs two successful observations to clear.

The live price cache rechecks individual source times even before the batch expires. It excludes invalid and expired ticks, retains the list of CoinGecko IDs for the next relay request and refuses a future fetch time. A provider observation time can differ from the last trade time on a thin market. The minimum daily trade count is a liquidity screen and cannot rule out a recent trading pause.
