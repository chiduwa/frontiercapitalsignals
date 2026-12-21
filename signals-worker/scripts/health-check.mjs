// Probes the LIVE site and says what is wrong, in words someone can act on.
//
// WHY A SECOND LAYER AT ALL
//
// Everything else in this repo tests the SOURCE, before deploy. That cannot see
// the failures that actually hurt this project, because all of them happened to
// code that was already correct:
//
//   - 2026-09-11..15  Signals Discovery died daily on a D1 size ceiling. The
//                     code was fine; the archive had grown. Five days passed
//                     before anyone noticed, and the tell was sitting in the
//                     public payload the whole time: every research_registry
//                     row frozen at 2026-09-10T10:00:08.
//   - same window     daily-refresh hit the same ceiling inside a try/catch, so
//                     the job stayed GREEN while lead/lag and support/resistance
//                     silently lost their input. No alert is possible from CI
//                     for a job that reports success.
//   - the scheduler   sub-daily GitHub crons deliver 7-26% of what they request.
//                     A job that never runs emits no failure to notice.
//
// The through-line: a green pipeline is not evidence that the live thing works.
// So this asks the live thing directly, and it is deliberately weighted towards
// STALENESS and MISSING-ness rather than errors, because that is the shape every
// real incident here has taken.
//
// DELIBERATELY NOT SELF-HEALING. This reports; it does not repair. An automated
// fixer for a system whose failure mode is "quietly publishing something it
// should not" is a worse risk than the outage it would paper over. The place
// bugs get FIXED automatically is the pre-deploy gate, which refuses to ship
// them; this is the place they get NOTICED.
//
// Optional env: NTFY_TOPIC (alerting), FCS_HEALTH_ORIGIN (defaults to prod).
import { JSDOM, VirtualConsole } from 'jsdom';

// ---- take back the fetch that jsdom quietly took over ----------------------
//
// THE 2026-09-22 INCIDENT, and the reason this runs before anything else here.
//
// jsdom bundles its own copy of undici. Merely IMPORTING it registers that copy
// as the process-wide HTTP dispatcher, on the well-known global symbol
// `undici.globalDispatcher.1` — and Node's BUILT-IN fetch reads that very same
// symbol. So from the import above onwards, every fetch in this file was being
// dispatched through jsdom's undici instead of Node's, and undici 8.11.0
// (published 06:57 UTC that morning) hands Node's fetch back a response it
// cannot read: `res.headers` is EMPTY and the body is never content-decoded.
//
// What that looked like from the outside was not a transport fault at all. The
// probe read raw brotli as text and reported, in order: content-type null, the
// risk disclaimer missing, the canonical link missing, the signals API
// "unreachable", the price feed empty and the sitemap unreadable. Five failures
// and two warnings, every one of them false — the site was serving perfectly to
// every other client throughout. The run at 06:45 was green and the 07:20 one
// was not, with no commit in between, because `npm install` here is resolved
// fresh on every run and undici had moved underneath it.
//
// The symbol is non-configurable, so it cannot be deleted — but it IS writable.
// Clearing it makes Node's fetch lazily re-install its own Agent on the next
// call, which is exactly the state this file needs. Constructing and using a
// JSDOM afterwards does not re-take it, so once is enough; probeFetch re-asserts
// it anyway, because being wrong about that costs another silent outage.
const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

export function reclaimFetchDispatcher() {
  const held = globalThis[UNDICI_GLOBAL_DISPATCHER];
  // Node's own dispatcher is an `Agent`; jsdom's is a `Dispatcher1Wrapper`
  // around undici's v2 Agent. Anything that is not Node's own gets cleared.
  if (held && held.constructor?.name !== 'Agent') {
    globalThis[UNDICI_GLOBAL_DISPATCHER] = undefined;
    return true;
  }
  return false;
}

// Runs at module load, i.e. immediately after the hoisted jsdom import above
// and before any request this file makes.
reclaimFetchDispatcher();

const ORIGIN = process.env.FCS_HEALTH_ORIGIN || 'https://frontiercapitalsignals.com';
const { NTFY_TOPIC } = process.env;
const SIGNALS = `${ORIGIN}/signals/`;

// Every live request goes through here: one identifiable user-agent, and the
// dispatcher re-asserted each time so that nothing imported later can take the
// fetch back without this file noticing.
//
// A GET that throws or answers 5xx is asked again before it counts. One blip on
// any of the run's requests used to fail the whole run: /signals/api/feed gave
// "fetch failed" once on 10-10 and a 503 once on 10-15, and both answered
// normally on the next request. Anything broken for longer than these delays
// still fails. Other methods (the ntfy alert) are sent once, so a retry cannot
// page twice.
export const PROBE_RETRY_DELAYS_MS = Object.freeze([2000, 5000]);

export async function probeFetch(url, opts = {}, fetchImpl = fetch, delays = PROBE_RETRY_DELAYS_MS) {
  const repeatable = !opts.method || opts.method.toUpperCase() === 'GET';
  for (let i = 0; ; i++) {
    const last = !repeatable || i >= delays.length;
    reclaimFetchDispatcher();
    try {
      const res = await fetchImpl(url, { ...opts, headers: { 'User-Agent': 'fcs-health-check', ...(opts.headers || {}) } });
      if (last || res.status < 500) return res;
      console.log(`  (GET ${url} returned ${res.status}; asking again in ${delays[i] / 1000}s)`);
      try { await res.body?.cancel(); } catch { /* the retry does not need it */ }
    } catch (e) {
      if (last) throw e;
      console.log(`  (GET ${url} failed: ${e.message}; asking again in ${delays[i] / 1000}s)`);
    }
    await new Promise((resolve) => setTimeout(resolve, delays[i]));
  }
}

// A body that arrived without being content-decoded reads as replacement
// characters and control bytes from its very first byte; real HTML, JSON and
// XML carry neither. Only the head is examined, so one stray character deep
// inside an article cannot be mistaken for this.
export function looksUndecoded(text) {
  if (typeof text !== 'string' || text === '') return false;
  const head = text.slice(0, 2048);
  if (head.includes('\uFFFD') || head.includes('\u0000')) return true;
  const control = (head.match(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  return control / head.length > 0.02;
}

// ---- thresholds, each tied to a mechanism rather than a feeling -------------
export const THRESHOLDS = Object.freeze({
  // CACHE_SECONDS is 3600 and the Worker cron dispatches a rebuild once the
  // payload goes stale, so a build older than 3h means that whole chain is
  // broken, not merely late.
  modelAgeWarnHours: 1.75,
  // ledger-cache.mjs reuses each learning aggregate for 6h and refuses past 48h.
  // Well past 6h means its rescans keep failing, most likely because the ledger
  // has outgrown D1's 30 s query limit. Alarm while the build still has data.
  ledgerCacheFailHours: 30,
  modelAgeFailHours: 3,
  // The Worker refreshes the price layer on its own 5-minute cron, and the page
  // itself calls anything over 15 minutes not-fresh.
  priceAgeWarnMinutes: 15,
  priceAgeFailMinutes: 30,
  // About one displayed coin in ten is listed on no venue the Worker can reach.
  priceFeedLiveShare: 0.8,
  // The watch runs every 10 minutes and the row is read once per build.
  dataWatchMinutes: 45,
  // A time further ahead than this is a wrong clock, not fresh data.
  clockSlackMinutes: 5,
  // Switched on 2026-12-20; until this hour a missing row is a first run to come.
  dataWatchFrom: '2026-12-21T06:00:00Z',
  // asOf is yesterday's close, stamped at its start, and the run can land late.
  tournamentInputDays: 3.5,
  hourlyInputHours: 2.5,
  // Of 9 always-tracked coins and 14 coins.
  dayZoneCoins: 7,
  expectedMoveCoins: 12,
  setupCoins: 12,
  // Measured live 2026-09-15: crypto 211, stocks 290. The pre-widening crypto
  // universe was 146, so dropping under 100 means the archive read is failing,
  // which is exactly how the D1 ceiling would show up here.
  cryptoUniverseWarn: 150,
  cryptoUniverseFail: 100,
  stockUniverseWarn: 260,
  stockUniverseFail: 200,
  // Discovery runs daily. Rows frozen for more than 3 days is the signature of
  // the 5-day outage; 36h catches it on the second missed run instead.
  registryAgeWarnHours: 36,
  registryAgeFailHours: 72,
  // The dashboard's own feed warning uses the same 80% equity coverage bar.
  equityCoverageFail: 0.8,
  // Intelligence lands daily, so this absorbs one missed run. Past 60h a deploy
  // has failed rather than slipped. Sized from the 2026-09-14 token outage,
  // which sat at ~48h before anyone looked.
  //
  // 40, not 36. <lastmod> is date-only, so yesterday's article reads as
  // midnight, and the daily run lands around 12:00-12:05 UTC. At 36h the probe
  // that fires on the hour before that deploy finishes saw exactly 36.0h and
  // warned, every day (2026-09-25 12:00 and 12:13, 2026-09-26 12:00), with
  // nothing wrong. Four hours of slack covers GitHub's usual scheduling delay;
  // a run that genuinely never happens still warns by mid-afternoon UTC.
  // (Since 2026-12-09 the Worker dispatches generation at 07:00 UTC, so a
  // normal day lands around 07:30 and 40 h leaves the whole day for retries.)
  deployAgeWarnHours: 40,
  // Generous, because deploy-reached-production below is the precise detector
  // and this is only its backstop. One missed generation run should read as a
  // warning, not a page.
  deployAgeFailHours: 72,
  // Repo-ahead-of-production is the exact signature. It needs one tolerance:
  // sitemap <lastmod> is date-only, so between the daily commit and the deploy
  // landing, the repo is legitimately a whole quantised day ahead. Fail only
  // once content dated today is STILL undeployed this far into the day.
  deployLagGraceHours: 12,
  // ...and an hour from when that content was COMMITTED. Its date says which
  // day it belongs to, not when it landed: on 10-13 the 07:00 bot started at
  // 14:39, pushed at 14:48:31, and a probe at 14:48:36 counted "14.8h
  // undeployed" while deploy.yml (done 14:52) was still running.
  deployLandGraceHours: 1
});

const hours = (ms) => ms / 3_600_000;
const minutes = (ms) => ms / 60_000;

function result(id, level, ok, detail) { return { id, level, ok, detail }; }

// ---- payload invariants (pure, so they are unit-tested) ---------------------
export function checkPayload(payload, now = Date.now()) {
  const out = [];
  const push = (id, level, ok, detail) => out.push(result(id, level, ok, detail));

  if (!payload || typeof payload !== 'object') {
    push('payload-shape', 'fail', false, 'the signals API returned no usable JSON');
    return out;
  }

  // --- the two clocks ---
  const built = Date.parse(payload.generated_at);
  if (!Number.isFinite(built)) push('model-clock', 'fail', false, 'payload carries no usable generated_at');
  else {
    const age = hours(now - built);
    push('model-freshness',
      age >= THRESHOLDS.modelAgeFailHours ? 'fail' : 'warn',
      age < THRESHOLDS.modelAgeWarnHours,
      `model build is ${age.toFixed(1)}h old (${payload.generated_at}); the refresh dispatch chain should keep this under ${THRESHOLDS.modelAgeWarnHours}h`);
  }
  const priced = Date.parse(payload.prices_generated_at);
  if (!Number.isFinite(priced)) push('price-clock', 'fail', false, 'payload carries no usable prices_generated_at');
  else {
    const age = minutes(now - priced);
    push('price-freshness',
      age >= THRESHOLDS.priceAgeFailMinutes ? 'fail' : 'warn',
      age < THRESHOLDS.priceAgeWarnMinutes,
      `price tick is ${age.toFixed(0)} min old; the Worker cron refreshes it every 5 min`);
  }

  // Every age test above reads a time in the future as very fresh.
  const ahead = [['build', built], ['live prices', priced]].filter(([, t]) => minutes(t - now) > THRESHOLDS.clockSlackMinutes).map(([n]) => n);
  push('times-not-in-future', 'fail', !ahead.length, `the ${ahead.join(' and ')} carry a time in the future, so nothing can tell how old they are`);

  // Copies of the build's prices are marked since 2026-12-20; before that a dead
  // feed still read as fresh and the check above could not see it.
  const feed = payload.prices_feed;
  if (feed) {
    push('price-feed-live', 'warn', feed.total > 0 && feed.live / feed.total >= THRESHOLDS.priceFeedLiveShare,
      `only ${feed.live} of ${feed.total} crypto prices are live, the rest are copies from the hourly build: ${(feed.copied || []).slice(0, 6).join(', ')}`);
  }

  // The trading host's data watch (scripts/data-watch.mjs) reports its own
  // findings to the phone. Check both the heartbeat and sustained problems
  // in case the host cannot deliver its own alerts.
  // From dataWatchFrom on, a row that never arrived is a failure too: an installed
  // timer that nobody enabled looks exactly like a first run still to come.
  const dh = payload.dataHealth, expected = Number.isFinite(built) && built >= Date.parse(THRESHOLDS.dataWatchFrom);
  if (dh?.checkedAt || expected) {
    const age = minutes(built - Date.parse(dh?.checkedAt));
    push('data-watch-alive', 'fail', age <= THRESHOLDS.dataWatchMinutes && age >= -THRESHOLDS.clockSlackMinutes,
      !dh?.checkedAt ? `the last build found no data watch row (${dh?.status || 'missing'}); fcs-data-watch.timer may never have been enabled on the trading host, or D1 refused the read`
        : `the data watch last looked ${Number.isFinite(age) ? `${age.toFixed(0)} minutes` : 'an unknown time'} before the last build; the trading host or fcs-data-watch.timer may be down, and with it every phone alert it sends`);
  }

  const since = hostProblemSince(dh);
  if (since) {
    const duration = hours(Date.parse(dh.checkedAt) - Date.parse(since));
    push('data-watch-unhealthy', 'fail', duration <= 2,
      `the trading host has reported data problems since ${since} (${duration.toFixed(1)}h); check fcs-data-watch`);
  }

  // --- are the models reading current data? A job can succeed on old inputs,
  // and a block that failed to build is left out, so absence is checked too ---
  if (Number.isFinite(built)) {
    const days = (d) => hours(built - Date.parse(`${d}T00:00:00Z`)) / 24;
    const t = payload.modelTournament;
    push('tournament-inputs', 'warn', !!t?.asOf && days(t.asOf) < THRESHOLDS.tournamentInputDays && days(t.asOf) >= 0,
      t?.asOf ? `the model tournament last forecast from prices of ${t.asOf}; daily history or signals-model-tournament.yml is behind`
        : `the last build has no model tournament forecast (${t?.status || 'missing'})`);
    const dz = payload.dayZones, zones = Object.keys(dz?.bySymbol || {}).length;
    push('day-zones-today', 'warn', dz?.date === new Date(built).toISOString().slice(0, 10) && zones >= THRESHOLDS.dayZoneCoins,
      dz?.date ? `the day zones cover ${zones} coins for ${dz.date}, against at least ${THRESHOLDS.dayZoneCoins} for the day of this build` : 'the last build has no day zones; near-low and near-high pushes have no levels');
    const em = payload.expectedMove, coins = Object.keys(em?.bySymbol || {});
    const since = (s) => hours(built - Date.parse(em.bySymbol[s]?.asOf));
    const late = coins.filter((s) => !(since(s) < THRESHOLDS.hourlyInputHours && since(s) * 60 >= -THRESHOLDS.clockSlackMinutes));
    push('expected-move-inputs', 'warn', coins.length - late.length >= THRESHOLDS.expectedMoveCoins,
      coins.length ? `hourly price levels are current for ${coins.length - late.length} coins of at least ${THRESHOLDS.expectedMoveCoins}; old or missing: ${[...late, ...(em.missing || [])].join(', ')}` : 'the last build has no hourly price levels');
    const su = payload.setups, lastClose = new Date(built - 864e5).toISOString().slice(0, 10);
    push('setups-today', 'warn', su?.asOf === lastClose && (su.coins || []).length >= THRESHOLDS.setupCoins,
      su?.asOf ? `the setups cover ${(su.coins || []).length} coins at the close of ${su.asOf}, against at least ${THRESHOLDS.setupCoins} at the close of ${lastClose}; missing: ${(su.missing || []).join(', ') || 'none'}` : 'the last build has no setups; the map on the Overview shows prices only');
  }

  // --- coverage: the shape a silently-failing archive read takes ---
  const cryptoUniverse = payload.crypto?.universe ?? 0;
  const stockUniverse = payload.stocks?.universe ?? 0;
  push('crypto-universe',
    cryptoUniverse < THRESHOLDS.cryptoUniverseFail ? 'fail' : 'warn',
    cryptoUniverse >= THRESHOLDS.cryptoUniverseWarn,
    `${cryptoUniverse} crypto assets screened (expected >= ${THRESHOLDS.cryptoUniverseWarn})`);
  push('stock-universe',
    stockUniverse < THRESHOLDS.stockUniverseFail ? 'fail' : 'warn',
    stockUniverse >= THRESHOLDS.stockUniverseWarn,
    `${stockUniverse} equities screened (expected >= ${THRESHOLDS.stockUniverseWarn})`);

  // A class served from an earlier build because this build's feed for it
  // collapsed (carryForwardCollapsedClasses in worker.js). The page is still
  // useful, so this warns rather than fails; the build stops carrying after
  // its own age limit, at which point the universe checks above fail instead.
  for (const c of payload.health?.carried_forward || []) {
    const age = hours(now - Date.parse(c.from));
    push(`carried-forward-${c.class}`, 'warn', false,
      `${c.class} boards are carried forward from ${c.from} (${Number.isFinite(age) ? age.toFixed(1) : '?'}h old): this build's feed returned ${c.fresh_universe} against ${c.carried_universe} before`);
  }

  // The two views added 2026-09-26. Each loader reports its own staleness; a
  // job that stops running shows up here rather than as a quietly frozen page.
  const ex = payload.exhaustion;
  if (ex && ex.status && ex.status !== 'awaiting-first-run') {
    push('exhaustion-fresh', 'warn', ex.status === 'live',
      `the sell-pressure reading is ${ex.status}${Number.isFinite(ex.ageHours) ? ` (${ex.ageHours.toFixed(1)}h old)` : ''}; check signals-live-scan.yml`);
  }
  const pg = payload.profitGrowth;
  if (pg && pg.status && pg.status !== 'awaiting-first-run') {
    push('profit-growers-fresh', 'warn', pg.status === 'live',
      `the profit-grower lists are ${pg.status}${pg.asOf ? ` (as of ${pg.asOf})` : ''}; check signals-profit-growth.yml`);
  }
  // The coin rotation on paper (2026-09-28) also runs inside the hourly live scan.
  const cr = payload.coinRotation;
  if (cr && cr.status && cr.status !== 'awaiting-first-run') {
    const age = cr.lastRunAt ? hours(now - Date.parse(cr.lastRunAt)) : NaN;
    push('coin-rotation-fresh', 'warn', cr.status === 'live',
      `the paper coin rotation is ${cr.status}${Number.isFinite(age) ? ` (last run ${age.toFixed(1)}h ago)` : ''}; check signals-live-scan.yml`);
  }
  // The decoupling watch (2026-09-28) runs inside the same hourly live scan.
  const dw = payload.decouplingWatch;
  if (dw && dw.status && dw.status !== 'awaiting-first-run') {
    const age = dw.lastRunAt ? hours(now - Date.parse(dw.lastRunAt)) : NaN;
    push('decoupling-watch-fresh', 'warn', dw.status === 'live',
      `the pulling-away-from-the-market watch is ${dw.status}${Number.isFinite(age) ? ` (last run ${age.toFixed(1)}h ago)` : ''}; check signals-live-scan.yml`);
  }
  // The low-cap watch (2026-10-13) runs once a day in its own workflow and reads
  // Binance's www API for the monitoring tags and delisting notices behind its
  // avoid list; a runner that cannot reach it still publishes, so say so here.
  const lw = payload.lowcapWatch;
  if (lw && lw.status && lw.status !== 'awaiting-first-run') {
    const age = lw.lastRunAt ? hours(now - Date.parse(lw.lastRunAt)) : NaN;
    push('lowcap-watch-fresh', 'warn', lw.status === 'live',
      `the low-cap watch is ${lw.status}${Number.isFinite(age) ? ` (last run ${age.toFixed(1)}h ago)` : ''}; check signals-lowcap-watch.yml`);
    if (lw.sources) {
      const missing = ['binanceTags', 'binanceDelistings', 'upbit'].filter((k) => lw.sources[k] === false);
      push('lowcap-avoid-sources', 'warn', missing.length === 0,
        `the low-cap avoid list is incomplete: ${missing.join(', ')} unavailable on the last run`);
    }
  }

  const boards = ['crypto', 'stocks'].flatMap((cls) => ['breakout', 'breakdown'].map((side) => (payload[cls]?.[side] || []).length));
  push('boards-populated', 'fail', boards.some((n) => n > 0),
    `board row counts: ${boards.join('/')} — every board empty means the build produced nothing`);

  if (payload.ledgerCache && Number.isFinite(payload.ledgerCache.oldestHours)) {
    push('ledger-cache', 'fail', payload.ledgerCache.oldestHours < THRESHOLDS.ledgerCacheFailHours,
      `oldest learning aggregate is ${payload.ledgerCache.oldestHours}h old${payload.ledgerCache.failed?.length ? `; failed rescans: ${payload.ledgerCache.failed.join(', ')}` : ''}; learning stops feeding the model at 48h`);
  }

  // --- feed health ---
  const health = payload.health || {};
  push('coingecko-feed', 'fail', health.coingecko === true, 'CoinGecko is reported down by the build');
  if (health.stocks_total) {
    const coverage = health.stocks_ok / health.stocks_total;
    push('equity-feed', 'warn', coverage >= THRESHOLDS.equityCoverageFail,
      `equity coverage ${health.stocks_ok}/${health.stocks_total} (${Math.round(coverage * 100)}%)`);
  }

  // Collector clocks are measured against the build time: the public payload is
  // hourly, while the underlying OI sampler is continuous. Wall-clock payload
  // age is checked separately above, so healthy hourly builds are not penalized.
  if (payload.marketExplanations) {
    const assets = payload.marketExplanations.assets || {};
    const clock = Date.parse(payload.marketExplanations.asOf || payload.generated_at);
    for (const symbol of ['BTC','ETH','SOL','XLM','XRP','HYPE','HBAR','ARB']) {
      const last = Date.parse(assets[symbol]?.lastOiAt);
      const age = minutes(clock-last);
      push('oi-collector-'+symbol, 'fail', Number.isFinite(age) && age>=-1 && age<=15,
        symbol+' OI collector is missing or '+(Number.isFinite(age)?age.toFixed(0):'unknown')+' minutes behind the build; inspect fcs-oi-sampler.service and D1 authentication');
    }
  }
  if (payload.sessionResearch) {
    for (const [name,report] of [['sessions',payload.sessionResearch],['calendar',payload.sessionResearch.calendar],['stable-basket',payload.sessionResearch.stableBasket]]) {
      const age = hours(now-Date.parse(report?.asOf+'T00:00:00Z'))/24;
      push('research-fresh-'+name, 'warn', Number.isFinite(age) && age>=0 && age<=10,
        name+' research is missing or older than 10 days; inspect the weekly research workflow');
    }
  }

  // --- THE GATE. Nothing here may publish a direction its class has not earned.
  for (const [cls, key] of [['crypto', 'crypto'], ['stock', 'stocks']]) {
    const skill = payload.classSkill?.[cls];
    const proven = skill?.proven === true;
    if (proven) continue;
    const rows = ['breakout', 'breakdown', 'favorites', 'longTermPotential']
      .flatMap((side) => payload[key]?.[side] || []);
    const leaked = rows.filter((r) => r && (r.dir === 1 || r.dir === -1));
    push(`gate-${cls}`, 'fail', leaked.length === 0,
      `${leaked.length} ${cls} row(s) carry a direction while the class is unproven`
      + (leaked.length ? `: ${leaked.slice(0, 5).map((r) => `${r.symbol}=${r.dir}`).join(', ')}` : ''));
    const withHorizon = rows.filter((r) => r && r.horizon);
    push(`gate-${cls}-horizon`, 'fail', withHorizon.length === 0,
      `${withHorizon.length} unproven ${cls} row(s) publish a trade timeframe`);
    const withRange = rows.filter((r) => r && r.range);
    push(`gate-${cls}-range`, 'fail', withRange.length === 0,
      `${withRange.length} unproven ${cls} row(s) publish a projected range`);
  }

  // --- the learning loop is actually learning ---
  // This is the check that would have caught the 5-day Discovery outage on its
  // second day: the registry simply stops moving while everything else looks
  // perfectly healthy.
  const registry = payload.quantResearch?.rows || [];
  if (!registry.length) {
    push('research-registry', 'warn', false, 'the research registry is empty');
  } else {
    const newest = Math.max(...registry.map((r) => Date.parse(r.updatedAt) || 0));
    const age = hours(now - newest);
    push('research-registry-fresh',
      age >= THRESHOLDS.registryAgeFailHours ? 'fail' : 'warn',
      age < THRESHOLDS.registryAgeWarnHours,
      `research registry last moved ${age.toFixed(0)}h ago (${new Date(newest).toISOString()}) — Signals Discovery writes this daily, so a frozen registry means it is failing`);
  }

  return out;
}

// ---- page invariants -------------------------------------------------------
export function checkPageResponse(status, contentType, headers, html) {
  const out = [];
  out.push(result('page-status', 'fail', status === 200, `GET /signals/ returned ${status}`));
  out.push(result('page-content-type', 'fail', String(contentType || '').includes('text/html'), `content-type was ${contentType}`));
  // Establish that the body is READABLE before anything reads it. Every
  // assertion below asks whether some string is present, and a body that was
  // never decoded answers "no" to all of them — which is how one hijacked
  // dispatcher impersonated four separate content faults on 2026-09-22.
  const undecoded = looksUndecoded(html);
  out.push(result('page-body-decoded', 'fail', !undecoded,
    'the page body is not decodable text, so it was never content-decoded: a TRANSPORT fault, '
    + 'not missing content. Check what owns the global fetch dispatcher in this process '
    + '(see reclaimFetchDispatcher) before looking at the page itself'));
  out.push(result('page-security-headers', 'warn',
    !!headers['content-security-policy'] && headers['x-content-type-options'] === 'nosniff' && headers['x-frame-options'] === 'DENY',
    'CSP / nosniff / frame-options missing from the live response'));
  // A body nobody can read cannot be interrogated for content. Reporting the
  // derived checks anyway is what turned one fault into six alerts.
  if (!html || undecoded) return out;

  // The whole dashboard is one inline script. A parse error there takes the
  // entire page down and every other layer stays silent about it — the reason
  // this check exists at all.
  const blocks = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .map((m) => ({ attrs: m[1], body: m[2] })).filter((s) => s.body.trim());
  const data = blocks.filter((s) => /application\/(ld\+)?json/i.test(s.attrs));
  let scriptError = null;
  for (const block of blocks.filter((b) => !data.includes(b))) {
    try { new Function(block.body); } catch (e) { scriptError = e.message; break; }
  }
  out.push(result('page-scripts-parse', 'fail', scriptError === null, `inline script does not parse: ${scriptError}`));
  let jsonError = null;
  for (const block of data) { try { JSON.parse(block.body); } catch (e) { jsonError = e.message; break; } }
  out.push(result('page-structured-data', 'warn', jsonError === null, `JSON-LD invalid: ${jsonError}`));
  out.push(result('page-canonical', 'warn', html.includes('rel="canonical"'), 'canonical link missing'));
  out.push(result('page-disclaimer', 'fail',
    html.includes('not a recommendation') || html.includes('not investment advice'),
    'the risk disclaimer is missing from the live page'));
  return out;
}

// ---- the page, actually rendered, against the live payload ------------------
export async function checkRender(html, payload, prices) {
  const errors = [];
  const virtualConsole = new VirtualConsole().on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: SIGNALS, pretendToBeVisual: true, virtualConsole,
    beforeParse(win) {
      win.fetch = (input) => {
        const url = String(input);
        const body = url.endsWith('/api/signals') ? payload
          : url.endsWith('/api/prices') ? prices
            : url.endsWith('/api/scalp') ? { unavailable: true } : { requiresConsent: false };
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
      };
      win.addEventListener('error', (e) => errors.push(String(e.message)));
      win.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const doc = dom.window.document;
  const rows = doc.querySelectorAll('#boards tr[data-symbol]');
  const out = [
    result('render-no-errors', 'fail', errors.length === 0, `the live page threw while rendering: ${errors.slice(0, 3).join(' | ')}`),
    result('render-rows', 'fail', rows.length > 0, 'the live payload rendered zero board rows'),
    result('render-chain-complete', 'fail',
      !doc.getElementById('stateBox').textContent.includes('failed to render'),
      'a renderer failed part-way through the chain'),
    result('render-controls', 'warn',
      !!doc.getElementById('assetSearch') && !!doc.getElementById('sortKey') && doc.querySelectorAll('[data-class-filter]').length === 3,
      'the screen controls (search / class filter / sort) are not on the live page'),
    result('render-freshness-strip', 'warn',
      /ago/.test(doc.getElementById('frModel')?.textContent || ''),
      'the freshness strip is not reporting a model build age')
  ];
  // The rendered mirror of the payload gate: whatever the payload said, the
  // page itself must not draw an arrow for an unproven class.
  const anyUnproven = ['crypto', 'stock'].some((c) => payload?.classSkill?.[c]?.proven !== true);
  if (anyUnproven) {
    const arrows = doc.querySelectorAll('.dir-arrow.dir-up, .dir-arrow.dir-down').length;
    const provenCount = ['crypto', 'stock'].filter((c) => payload?.classSkill?.[c]?.proven === true).length;
    out.push(result('render-gate', 'fail', provenCount > 0 || arrows === 0,
      `${arrows} direction arrow(s) rendered while no asset class has cleared its gate`));
  }
  dom.window.close();
  return out;
}

// ---- the rest of the site --------------------------------------------------
// ---- did the build actually REACH production? ------------------------------
//
// The 2026-09-14 Cloudflare token outage, reduced to one check. Every existing
// probe in this file passed throughout it: /signals/ was current because the
// Worker cron owns that payload and reaches D1 through bindings, not a token;
// every page returned 200; the repo kept committing daily. The only observable
// was that DEPLOYED content stopped moving, and nothing compared those two.
//
// So compare them. `newestRepoISO` comes from the checkout the workflow already
// has, which makes this exact rather than a guess about cadence: if the repo
// holds an article production does not, a deploy failed, full stop. The
// absolute age check is the backstop for running outside a checkout.
// Where to look when deployed content is old. Until 2026-12-09 the message
// always blamed deploy.yml's Cloudflare token, but every warning from 11-03 to
// 12-09 was the other cause: GitHub started the 07:00 generation cron 7-20 h
// late (or not at all), so there was nothing newer to deploy. The checkout says
// which it is: newer content in the repo means the deploy is stuck; none means
// the generator has not produced it.
export function freshnessCause(live, repo) {
  if (!Number.isFinite(repo)) {
    return 'intelligence lands daily; either Daily Intelligence Generation has not run or deploy.yml failed (no checkout to tell which)';
  }
  if (repo > live) {
    return "the repo already holds newer content, so the deploy is stuck: check deploy.yml's CLOUDFLARE_API_TOKEN first (a dead token fails the deploy while leaving every other check green)";
  }
  return 'the repo has nothing newer either, so Daily Intelligence Generation has not produced today\'s briefs: check that the Worker dispatched it after 07:00 UTC (CADENCE_DISPATCHES) and that the run committed posts';
}

export function checkDeployFreshness(newestLiveISO, newestRepoISO, now = Date.now(), landedISO = null) {
  const out = [];
  const push = (id, level, ok, detail) => out.push(result(id, level, ok, detail));

  const live = Date.parse(newestLiveISO ?? '');
  if (!Number.isFinite(live)) {
    push('deploy-sitemap', 'fail', false, 'could not read a single <lastmod> from /sitemap.xml');
    return out;
  }

  const age = hours(now - live);
  const repo = Date.parse(newestRepoISO ?? '');
  push('deploy-freshness',
    age >= THRESHOLDS.deployAgeFailHours ? 'fail' : 'warn',
    age < THRESHOLDS.deployAgeWarnHours,
    `newest deployed content is ${age.toFixed(1)}h old (${newestLiveISO}); ${freshnessCause(live, repo)}`);

  if (Number.isFinite(repo)) {
    const undeployedFor = hours(now - repo);
    const behind = repo > live;
    // Unknown (outside a git checkout) means no second grace: as before.
    const landed = Date.parse(landedISO ?? '');
    const sinceLanded = Number.isFinite(landed) ? hours(now - landed) : Infinity;
    push('deploy-reached-production', 'fail',
      !(behind && undeployedFor >= THRESHOLDS.deployLagGraceHours && sinceLanded >= THRESHOLDS.deployLandGraceHours),
      `the repo holds content dated ${newestRepoISO} and production's newest is ${newestLiveISO}, still undeployed ${undeployedFor.toFixed(1)}h on — a deploy has failed, not merely slipped`);
  }
  return out;
}

// Newest <lastmod> in the live sitemap: what production actually believes it
// has. Read from the sitemap rather than the rendered page because it is a
// build artifact, so it cannot be kept warm by the Worker's cron.
export async function readNewestLiveContentDate(fetchImpl = fetch) {
  const res = await probeFetch(`${ORIGIN}/sitemap.xml`, { redirect: 'follow' }, fetchImpl);
  if (!res.ok) return null;
  const stamps = [...(await res.text()).matchAll(/<lastmod>([^<]+)<\/lastmod>/g)]
    .map((m) => Date.parse(m[1])).filter(Number.isFinite);
  return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
}

// Newest article in the checkout. Returns null outside a checkout, which
// downgrades this to the absolute age check rather than inventing a failure.
export async function readNewestRepoContentDate(dir = new URL('../../content/intelligence/', import.meta.url)) {
  try {
    const { readdir } = await import('node:fs/promises');
    const stamps = (await readdir(dir))
      .map((f) => /^(\d{4}-\d{2}-\d{2})/.exec(f)?.[1])
      .filter(Boolean).map((d) => Date.parse(`${d}T00:00:00Z`)).filter(Number.isFinite);
    return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
  } catch { return null; }
}

// When content last reached main: the commit time of the newest change under
// content/intelligence/. signals-health.yml checks out full history for this;
// in a shallow clone git reports HEAD's time instead, which is later and so
// only ever delays a failure, never invents one. Null outside a checkout.
export async function readRepoContentLandedAt(dir = new URL('../../content/intelligence/', import.meta.url)) {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { fileURLToPath } = await import('node:url');
    const { stdout } = await promisify(execFile)('git', ['log', '-1', '--format=%cI', '--', '.'],
      { cwd: fileURLToPath(dir) });
    const t = Date.parse(stdout.trim());
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  } catch { return null; }
}

export async function checkSitePages(fetchImpl = fetch) {
  const paths = ['/', '/intelligence', '/signals/api/feed'];
  const out = [];
  for (const path of paths) {
    try {
      const res = await probeFetch(ORIGIN + path, { redirect: 'follow' }, fetchImpl);
      out.push(result(`site${path}`, 'fail', res.ok, `GET ${path} returned ${res.status}`));
    } catch (e) {
      out.push(result(`site${path}`, 'fail', false, `GET ${path} failed: ${e.message}`));
    }
  }
  return out;
}

// ---- alerting policy: on CHANGE, not on persistence -----------------------
//
// The first version paged on every failing run. A real, correctly-detected
// problem therefore produced one alert every 30 minutes for as long as it took
// to fix — 6 pages in the first three hours, and ~20 by the next morning, all
// identical. That is how a monitor teaches people to ignore it, which costs
// more than the outage it was reporting.
//
// So: alert when the set of failing checks CHANGES, and stay quiet while it is
// merely unchanged. The run still exits non-zero and the workflow still shows
// red for as long as the problem lasts — going green while something is broken
// would be the actual lie. It is only the notification that is deduplicated.
//
// State lives nowhere new. The failing set is emitted as a GitHub annotation,
// which on a public repo is readable back with no credentials at all (the
// workflow-run logs are NOT, which is what makes this the available surface).
// Outside Actions there is no previous run to compare against, so a local or
// manual run always reports.
export function fingerprintOf(checks) {
  return checks.filter((c) => !c.ok).map((c) => `${c.level}:${c.id}`).sort().join(',');
}

// Purely a fingerprint comparison, deliberately not also keyed on the previous
// run's conclusion. A warnings-only state exits 0 but still has a fingerprint,
// and keying on conclusion would re-announce that same warning on every run
// forever — the exact noise this function exists to stop.
export function shouldNotify(current, previous, { alwaysNotify = false } = {}) {
  if (!current) return false;                       // nothing wrong; nothing to say
  if (alwaysNotify) return true;
  if (!previous) return true;                       // no history to compare against
  return previous.fingerprint !== current;          // something DIFFERENT is wrong now
}

// Old markers were published even on failed sends.
const FINGERPRINT_TITLE = 'fcs-health-fingerprint-told';
const HOST_SINCE_TITLE = 'fcs-health-host-since';

// Older public payloads carry only status and checkedAt. Carry the first
// observed bad heartbeat across probes, independently of phone delivery.
export function hostProblemSince(dh, previousSince) {
  const checked = Date.parse(dh?.checkedAt);
  if (!dh?.status || dh.status === 'ok' || !Number.isFinite(checked)) return null;
  const since = Date.parse(dh.unhealthySince ?? previousSince);
  return new Date(since <= checked ? since : checked).toISOString();
}

// Which earlier run to compare against: the newest completed run of this
// workflow that actually got as far as probing. GitHub also records runs that
// never started a job (startup_failure, as on 2026-12-07 19:20) or that the
// concurrency group cancelled; neither published a fingerprint, so comparing
// against one read as "nothing was wrong last time" and re-sent an unchanged
// warning. Pure so the test suite can hold it to that.
export function pickPreviousRuns(runs, currentRunId, limit = 3) {
  return (runs || [])
    .filter((r) => String(r.id) !== String(currentRunId) && r.status === 'completed'
      && (r.conclusion === 'success' || r.conclusion === 'failure'))
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// The workflow's file name from GITHUB_WORKFLOW_REF, which looks like
// "owner/repo/.github/workflows/signals-health.yml@refs/heads/main". The ref
// after '@' has slashes of its own, so it must be cut off BEFORE taking the last
// path part. Until 2026-12-09 the order was reversed: every run asked GitHub for
// the runs of a workflow called "main", got 404, concluded there was no
// previous run, and re-sent an unchanged warning every half hour.
export function workflowFileFromRef(ref) {
  const path = String(ref || '').split('@')[0];
  const file = path.split('/').pop();
  return /\.ya?ml$/.test(file) ? file : null;
}

// Reads the previous run of THIS workflow and the fingerprint it published.
//
// With the job's own GITHUB_TOKEN when the workflow passes one (read-only:
// actions + checks). Until 2026-12-07 these reads were anonymous, and an
// anonymous GitHub API budget is 60 requests an hour per IP, shared with
// everyone else on that runner's address. When it ran out, the reply was an
// error object with no workflow_runs, the code took that as "no previous run",
// and one unchanged deploy-freshness warning paged every half hour. The token
// gives this repo its own budget; any reply that is not a list now says so in
// the log instead of passing for an empty history.
async function readPreviousRun() {
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  const workflow = process.env.GITHUB_WORKFLOW_REF; // owner/repo/.github/workflows/x.yml@ref
  if (!repo || !runId || !workflow) return null;    // not running in Actions
  const file = workflowFileFromRef(workflow);
  if (!file) throw new Error(`cannot read a workflow file name from GITHUB_WORKFLOW_REF ${workflow}`);
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const getJson = async (url) => {
    // Through probeFetch like everything else. On 2026-09-22 these reads were
    // hijacked along with the rest, so every JSON.parse here threw, the dedup
    // silently concluded "no previous run", and one unchanged failing set
    // paged four times in two hours.
    const res = await probeFetch(url, { headers });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`HTTP ${res.status}${body && body.message ? ` (${body.message})` : ''} from ${url.replace('https://api.github.com', '')}`);
    return body;
  };
  try {
    const list = await getJson(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=20`);
    if (!Array.isArray(list && list.workflow_runs)) throw new Error('the runs list came back without workflow_runs');
    // Read the marker whatever the conclusion was: a run can end green and
    // still have had warnings worth not repeating. A probing run that found
    // nothing wrong publishes no marker, and that empty fingerprint is real.
    for (const previous of pickPreviousRuns(list.workflow_runs, runId)) {
      const jobs = await getJson(`https://api.github.com/repos/${repo}/actions/runs/${previous.id}/jobs`);
      const probe = (jobs.jobs || []).find((j) => j.name === 'probe') || (jobs.jobs || [])[0];
      if (!probe) continue;
      const annotations = await getJson(`${probe.check_run_url}/annotations`);
      const marker = (Array.isArray(annotations) ? annotations : []).find((a) => a.title === FINGERPRINT_TITLE);
      const hostSince = (Array.isArray(annotations) ? annotations : []).find((a) => a.title === HOST_SINCE_TITLE)?.message;
      return { conclusion: previous.conclusion, hostSince, fingerprint: marker ? marker.message : '', runId: previous.id };
    }
    return null;
  } catch (e) {
    console.log(`(could not read the previous run for alert dedup: ${e.message}; reporting anyway)`);
    return null;
  }
}

async function notify(topic, title, body, priority, fetchImpl) {
  if (!topic) return false;
  try {
    const res = await probeFetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST', headers: { Title: title, Priority: priority, Tags: 'rotating_light' }, body
    }, fetchImpl);
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
    return true;
  } catch (e) { console.error('health alert could not be sent:', e.message); return false; }
}

// --scope=page  what a DEPLOY can break: the page renders, its contract holds,
//               the site answers. Used as a post-deploy smoke test, where
//               failing on data age would be blaming the deploy for a stale
//               upstream it cannot fix.
// --scope=data  what TIME can break: freshness, coverage, the learning loop.
// --scope=all   both (default), for the scheduled monitor.
function requestedScope() {
  const arg = process.argv.find((a2) => a2.startsWith('--scope='));
  const scope = arg ? arg.slice('--scope='.length) : 'all';
  if (!['page', 'data', 'all'].includes(scope)) {
    console.error(`unknown --scope=${scope}; expected page, data or all`);
    process.exit(2);
  }
  return scope;
}

// Reads JSON and, when the answer is not JSON, says what actually arrived.
// The old message was "the signals API is unreachable", which on 2026-09-22 was
// wrong in both halves: it was reachable, and it answered 200. Working out what
// had really happened took byte archaeology against the raw text of an ntfy
// alert, so the facts that separate transport from content are reported here.
async function readJson(url) {
  const res = await probeFetch(url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const body = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(body);
  } catch (e) {
    if (looksUndecoded(body)) {
      const hex = [...bytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
      throw new Error(`HTTP ${res.status}, content-type=${res.headers.get('content-type') ?? 'none'}, `
        + `${[...res.headers].length} response header(s), body begins ${hex} — that is not text, so the `
        + 'response was never content-decoded. This is a transport fault in THIS process, not a site fault');
    }
    throw new Error(`HTTP ${res.status}: ${e.message}`);
  }
}

async function main() {
  const now = Date.now();
  const scope = requestedScope();
  const wantPage = scope === 'page' || scope === 'all';
  const wantData = scope === 'data' || scope === 'all';
  console.log(`health check scope=${scope} origin=${ORIGIN}\n`);
  const checks = [];

  let html = null;
  try {
    const res = await probeFetch(SIGNALS);
    html = res.ok ? await res.text() : null;
    const headers = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
    if (wantPage) checks.push(...checkPageResponse(res.status, res.headers.get('content-type'), headers, html));
  } catch (e) {
    checks.push(result('page-status', 'fail', false, `GET /signals/ failed outright: ${e.message}`));
  }

  let payload = null;
  let prices = null;
  try { payload = await readJson(`${ORIGIN}/signals/api/signals`); } catch (e) {
    checks.push(result('payload-fetch', 'fail', false, `the signals API did not return usable JSON: ${e.message}`));
  }
  try { prices = await readJson(`${ORIGIN}/signals/api/prices`); } catch { prices = null; }
  if (wantData) checks.push(result('prices-endpoint', 'fail', !!prices && (!!prices.crypto || !!prices.stocks), 'the live price endpoint returned nothing usable'));

  const previous = await readPreviousRun();
  if (wantData && payload) {
    const unhealthySince = hostProblemSince(payload.dataHealth, previous?.hostSince);
    if (unhealthySince) console.log(`::notice title=${HOST_SINCE_TITLE}::${unhealthySince}`);
    checks.push(...checkPayload(unhealthySince
      ? { ...payload, dataHealth: { ...payload.dataHealth, unhealthySince } } : payload, now));
    try {
      const { checkTiming, checkFavorites } = await import('./timing-health.mjs');
      checks.push(...checkTiming(payload, now), ...await checkFavorites(payload, now));
    } catch (e) {
      checks.push(result('timing-probe', 'fail', false, 'Could not verify the Timing panels. ' + e.message));
    }
  }
  if (wantPage && html && payload) checks.push(...await checkRender(html, payload, prices || { generated_at: new Date().toISOString(), crypto: {}, stocks: {} }));
  if (wantPage) checks.push(...await checkSitePages());
  if (wantPage) {
    try {
      checks.push(...checkDeployFreshness(
        await readNewestLiveContentDate(), await readNewestRepoContentDate(), now, await readRepoContentLandedAt()));
    } catch (e) {
      checks.push(result('deploy-sitemap', 'fail', false, `could not read /sitemap.xml: ${e.message}`));
    }
  }

  if (await reportHealth(checks, previous, { scope })) process.exit(1);
  console.log('HEALTH OK');
}

export async function reportHealth(checks, previous, {
  scope = 'all', topic = NTFY_TOPIC, fetchImpl = fetch, log = console.log,
  alwaysNotify = process.env.FCS_HEALTH_ALWAYS_NOTIFY === '1'
} = {}) {
  const failures = checks.filter((c) => !c.ok && c.level === 'fail');
  const warnings = checks.filter((c) => !c.ok && c.level === 'warn');

  for (const c of checks) {
    if (c.ok) log(`  ok    ${c.id}`);
    else log(`  ${c.level === 'fail' ? 'FAIL' : 'warn'}  ${c.id}: ${c.detail}`);
  }
  log(`\n${checks.filter((c) => c.ok).length} ok, ${warnings.length} warning(s), ${failures.length} failure(s)`);

  const fingerprint = fingerprintOf(checks);
  const announce = shouldNotify(fingerprint, previous, { alwaysNotify });
  if (previous) log(`(compared with run ${previous.runId}: ${previous.fingerprint || 'nothing wrong'})`);
  let told = fingerprint && !announce;
  if (told) {
    log('(unchanged since the previous run — alert suppressed)');
  } else if (announce && failures.length) {
    told = await notify(topic, `FCS health (${scope}): ${failures.length} failing`,
      failures.map((f) => `• ${f.id}: ${f.detail}`).join('\n')
      + (warnings.length ? `\n\nAlso warning:\n${warnings.map((w) => `• ${w.id}`).join('\n')}` : '')
      + '\n\nThis alert repeats only if the failing set CHANGES.',
      'high', fetchImpl);
  } else if (announce) {
    told = await notify(topic, `FCS health: ${warnings.length} warning(s)`, warnings.map((w) => `• ${w.id}: ${w.detail}`).join('\n'), 'default', fetchImpl);
  }
  // Carry an accepted fingerprint through unchanged runs. No marker means
  // the next probe must try again if the problem persists.
  if (told) log(`::${failures.length ? 'error' : 'warning'} title=${FINGERPRINT_TITLE}::${fingerprint}`);
  return failures.length > 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) main().catch((e) => { console.error(e); process.exit(1); });
