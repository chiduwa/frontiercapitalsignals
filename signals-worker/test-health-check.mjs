import './test-timing-health.mjs';
// Tests the health checker itself.
//
// A monitor nobody has tried to fool is not a monitor. Each case below is a
// real failure this project has actually had, replayed as a payload, with the
// checker asked whether it notices. The registry-staleness case is the
// 2026-09-11..15 Discovery outage reproduced exactly: a payload that is healthy
// in every other respect while the learning loop has been dead for five days.
import assert from 'node:assert/strict';
import { checkPayload, checkPageResponse, THRESHOLDS, shouldNotify, fingerprintOf, checkDeployFreshness,
  looksUndecoded, probeFetch, reclaimFetchDispatcher, pickPreviousRuns, workflowFileFromRef } from './scripts/health-check.mjs';

const NOW = Date.parse('2026-09-15T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const H = 3_600_000;

function healthy(overrides = {}) {
  return {
    generated_at: ago(20 * 60_000),
    prices_generated_at: ago(30_000),
    health: { coingecko: true, stocks_ok: 280, stocks_total: 290 },
    classSkill: {
      crypto: { proven: false, accuracy: 0.42, baseline: 0.4213 },
      stock: { proven: false, accuracy: 0.38, baseline: 0.3828 }
    },
    crypto: { universe: 211, breakout: [{ symbol: 'BTC', dir: 0 }, { symbol: 'SOL', dir: 0 }], breakdown: [{ symbol: 'DOGE', dir: 0 }], favorites: [], longTermPotential: [] },
    stocks: { universe: 290, breakout: [{ symbol: 'NVDA', dir: 0 }], breakdown: [{ symbol: 'INTC', dir: 0 }], favorites: [], longTermPotential: [] },
    quantResearch: { rows: [{ hypothesis: 'x', updatedAt: ago(6 * H) }] },
    modelTournament: { asOf: '2026-09-13' },
    dayZones: { date: '2026-09-15', bySymbol: Object.fromEntries('ABCDEFGHI'.split('').map((s) => [s, {}])) },
    expectedMove: { missing: [], bySymbol: Object.fromEntries('ABCDEFGHIJKLMN'.split('').map((s) => [s, { asOf: ago(H) }])) },
    setups: { asOf: new Date(Date.parse(ago(0.5 * H)) - 24 * H).toISOString().slice(0, 10), coins: 'ABCDEFGHIJKLMN'.split(''), missing: [], rows: [] },
    ...overrides
  };
}

const failing = (payload) => checkPayload(payload, NOW).filter((c) => !c.ok && c.level === 'fail').map((c) => c.id);
const notOk = (payload) => checkPayload(payload, NOW).filter((c) => !c.ok).map((c) => c.id);

// ---- the baseline must be silent, or every other assertion is meaningless ---
assert.deepEqual(notOk(healthy()), [], 'a healthy payload must raise nothing at all');

// ---- THE DISCOVERY OUTAGE ---------------------------------------------------
// Everything green except a registry that has not moved in five days. This is
// precisely what the live payload looked like from 2026-09-11 to 2026-09-15,
// and precisely what nothing was watching for.
const frozenRegistry = healthy({ quantResearch: { rows: [{ hypothesis: 'x', updatedAt: ago(5 * 24 * H) }] } });
assert.ok(failing(frozenRegistry).includes('research-registry-fresh'),
  'a registry frozen for five days must FAIL — this is the outage that ran unnoticed');
const slippingRegistry = healthy({ quantResearch: { rows: [{ hypothesis: 'x', updatedAt: ago(40 * H) }] } });
assert.ok(notOk(slippingRegistry).includes('research-registry-fresh'),
  'a registry that missed one daily run must already warn, on day two rather than day five');
assert.ok(!failing(slippingRegistry).includes('research-registry-fresh'),
  'but one missed run is a warning, not a page — the alert has to stay worth reading');

// ---- the archive read failing silently --------------------------------------
// The D1 size ceiling inside daily-refresh's try/catch shows up here as
// collapsed coverage, not as an error.
assert.ok(failing(healthy({ crypto: { ...healthy().crypto, universe: 40 } })).includes('crypto-universe'),
  'a collapsed crypto universe must fail');
assert.ok(failing(healthy({ stocks: { ...healthy().stocks, universe: 12 } })).includes('stock-universe'),
  'a collapsed equity universe must fail');
assert.ok(notOk(healthy({ crypto: { ...healthy().crypto, universe: 140 } })).includes('crypto-universe'),
  'a universe below the pre-widening size must at least warn');
assert.ok(failing(healthy({
  crypto: { universe: 211, breakout: [], breakdown: [], favorites: [], longTermPotential: [] },
  stocks: { universe: 290, breakout: [], breakdown: [], favorites: [], longTermPotential: [] }
})).includes('boards-populated'), 'every board empty must fail');

// ---- the refresh chain stalling ---------------------------------------------
assert.ok(failing(healthy({ generated_at: ago(4 * H) })).includes('model-freshness'),
  'a 4h-old model build means the dispatch chain is broken and must fail');
assert.ok(notOk(healthy({ generated_at: ago(2 * H) })).includes('model-freshness'),
  'a 2h-old model build must warn');
assert.deepEqual(notOk(healthy({ generated_at: ago(60 * 60_000) })), [],
  'an hour-old build is normal for an hourly rebuild and must stay silent');
assert.ok(failing(healthy({ prices_generated_at: ago(45 * 60_000) })).includes('price-freshness'),
  'a 45-minute-old price tick must fail — the Worker cron refreshes it every 5 minutes');

// ---- THE GATE ----------------------------------------------------------------
// The one thing this site must never do.
const leakedDirection = healthy({
  crypto: { ...healthy().crypto, breakout: [{ symbol: 'BTC', dir: 1 }] }
});
assert.ok(failing(leakedDirection).includes('gate-crypto'),
  'a direction published by an unproven class must fail');
assert.ok(checkPayload(leakedDirection, NOW).find((c) => c.id === 'gate-crypto').detail.includes('BTC=1'),
  'and the alert must name the offending row, not just the count');
assert.ok(failing(healthy({ crypto: { ...healthy().crypto, breakout: [{ symbol: 'BTC', dir: 0, horizon: { label: '24h' } }] } })).includes('gate-crypto-horizon'),
  'a trade timeframe published without a proven class must fail');
assert.ok(failing(healthy({ crypto: { ...healthy().crypto, breakout: [{ symbol: 'BTC', dir: 0, range: { low: 1, high: 2 } }] } })).includes('gate-crypto-range'),
  'a projected range published without a proven class must fail');
// The mirror: once a class IS proven, the same rows are legitimate and must not
// be flagged, or the monitor would fire forever the day the model starts working.
const provenClass = healthy({
  classSkill: { crypto: { proven: true }, stock: { proven: false } },
  crypto: { ...healthy().crypto, breakout: [{ symbol: 'BTC', dir: 1, horizon: { label: '24h' }, range: { low: 1, high: 2 } }] }
});
assert.deepEqual(notOk(provenClass), [], 'a proven class publishing a direction is correct, not an incident');
// ...and the still-unproven class is judged independently in the same payload.
assert.ok(failing({ ...provenClass, stocks: { ...healthy().stocks, breakout: [{ symbol: 'NVDA', dir: -1 }] } }).includes('gate-stock'),
  'one class clearing its gate must not launder the other');

// ---- learning aggregates stuck -------------------------------------------------
assert.ok(!failing(healthy({ ledgerCache: { oldestHours: 7.5, rescans: 2, served: 11, failed: [] } })).includes('ledger-cache'),
  'an aggregate a little past its 6h is the normal staggered rescan, not a fault');
assert.ok(failing(healthy({ ledgerCache: { oldestHours: 31, rescans: 2, served: 11, failed: ['reliability'] } })).includes('ledger-cache'),
  'rescans failing for over a day must alarm before the 48h refusal');

// ---- feeds -------------------------------------------------------------------
assert.ok(failing(healthy({ health: { coingecko: false, stocks_ok: 280, stocks_total: 290 } })).includes('coingecko-feed'),
  'CoinGecko being down must fail');
assert.ok(notOk(healthy({ health: { coingecko: true, stocks_ok: 100, stocks_total: 290 } })).includes('equity-feed'),
  'thin equity coverage must warn');

// ---- a payload that is simply absent ------------------------------------------
assert.deepEqual(failing(null), ['payload-shape'], 'no payload at all must fail, and fail once, not fifteen times');
assert.ok(failing(healthy({ generated_at: undefined })).includes('model-clock'), 'a missing build clock must fail');

// ---- the page response ---------------------------------------------------------
const okHeaders = { 'content-security-policy': "default-src 'self'", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' };
const goodHtml = '<html><head><link rel="canonical" href="x"><script type="application/ld+json">{"a":1}</script></head>'
  + '<body>not a recommendation<script>var a = 1;</script></body></html>';
const pageFail = (...args) => checkPageResponse(...args).filter((c) => !c.ok && c.level === 'fail').map((c) => c.id);
assert.deepEqual(checkPageResponse(200, 'text/html; charset=utf-8', okHeaders, goodHtml).filter((c) => !c.ok), [],
  'a healthy page response must raise nothing');
assert.ok(pageFail(503, 'text/html', okHeaders, null).includes('page-status'), 'a 503 must fail');
// THE 2026-08-22 INCIDENT: one bad apostrophe, whole dashboard dead, every other
// layer silent. The live page is the only place this is visible.
assert.ok(pageFail(200, 'text/html', okHeaders, goodHtml.replace('var a = 1;', "var a = 'it's broken';")).includes('page-scripts-parse'),
  'an inline script that does not parse must fail — it takes the entire dashboard down silently');
assert.ok(pageFail(200, 'text/html', okHeaders, goodHtml.replace('not a recommendation', '')).includes('page-disclaimer'),
  'losing the risk disclaimer must fail');

// ---- thresholds stay internally coherent ---------------------------------------
assert.ok(THRESHOLDS.modelAgeWarnHours < THRESHOLDS.modelAgeFailHours);
assert.ok(THRESHOLDS.priceAgeWarnMinutes < THRESHOLDS.priceAgeFailMinutes);
assert.ok(THRESHOLDS.cryptoUniverseFail < THRESHOLDS.cryptoUniverseWarn);
assert.ok(THRESHOLDS.stockUniverseFail < THRESHOLDS.stockUniverseWarn);
assert.ok(THRESHOLDS.registryAgeWarnHours < THRESHOLDS.registryAgeFailHours);

// ---- alerting policy ---------------------------------------------------------
// The monitor paged 6 identical times in its first three hours over one real,
// correctly-detected problem. Alerting on persistence is how a monitor trains
// people to ignore it, so it now alerts on CHANGE. What must never happen is
// that a NEW problem gets swallowed by that dedup.
const fp = (ids) => ids.map((i) => `fail:${i}`).sort().join(',');

// Which run the dedup compares against (2026-12-07). GitHub lists runs that
// never started a job (startup_failure) or that the concurrency group
// cancelled; neither published a fingerprint, and treating one as "the
// previous run" re-sent an unchanged warning.
{
  const run = (id, created, conclusion, status = 'completed') => ({ id, created_at: created, status, conclusion });
  const runs = [
    run(10, '2026-12-07T19:50:00Z', null, 'in_progress'),        // this run
    run(9, '2026-12-07T19:20:57Z', 'startup_failure'),
    run(8, '2026-12-07T19:05:00Z', 'cancelled'),
    run(7, '2026-12-07T18:50:57Z', 'success'),
    run(6, '2026-12-07T18:20:57Z', 'failure'),
    run(5, '2026-12-07T17:50:57Z', 'success')
  ];
  assert.deepEqual(pickPreviousRuns(runs, 10).map((r) => r.id), [7, 6, 5],
    'only completed runs that probed (success or failure) count as the previous run, newest first, this run excluded');
  assert.deepEqual(pickPreviousRuns(runs, '7', 1).map((r) => r.id), [6], 'the current run id may arrive as a string');
  assert.deepEqual(pickPreviousRuns(undefined, 10), [], 'an error reply with no runs list yields no previous run');
}

assert.equal(shouldNotify('', null), false, 'nothing failing must never alert');
assert.equal(shouldNotify('', { conclusion: 'failure', fingerprint: fp(['a']) }), false,
  'recovering to healthy must not fire the failure alert');
assert.equal(shouldNotify(fp(['a']), null), true, 'with no history to compare, report');
assert.equal(shouldNotify(fp(['a']), { conclusion: 'success', fingerprint: '' }), true,
  'the transition from healthy into broken must always alert');
// A warnings-only run ends GREEN but still carries a fingerprint. Keying dedup
// on the conclusion instead of the fingerprint would re-announce that same
// warning on every single run, forever.
assert.equal(shouldNotify('warn:x', { conclusion: 'success', fingerprint: 'warn:x' }), false,
  'an unchanged warning on a green run must not re-announce every run');
assert.equal(shouldNotify('fail:x', { conclusion: 'success', fingerprint: 'warn:x' }), true,
  'a warning escalating into a failure must alert even though both runs differ only in level');
assert.equal(shouldNotify(fp(['a']), { conclusion: 'failure', fingerprint: fp(['a']) }), false,
  'the SAME failure repeating must stay quiet');
assert.equal(shouldNotify(fp(['a', 'b']), { conclusion: 'failure', fingerprint: fp(['a']) }), true,
  'a NEW failure joining an existing one must alert — this is the case dedup must never swallow');
assert.equal(shouldNotify(fp(['b']), { conclusion: 'failure', fingerprint: fp(['a']) }), true,
  'a different failure replacing the old one must alert');
assert.equal(shouldNotify(fp(['a']), { conclusion: 'failure', fingerprint: fp(['a', 'b']) }), true,
  'a partial recovery changes the set, so it alerts rather than going quiet mid-incident');
assert.equal(shouldNotify(fp(['a']), { conclusion: 'failure', fingerprint: fp(['a']) }, { alwaysNotify: true }), true,
  'FCS_HEALTH_ALWAYS_NOTIFY overrides the dedup');

// The fingerprint must be order-independent, or check reordering would look
// like a new incident every run.
const shuffled = [
  { id: 'z', level: 'fail', ok: false }, { id: 'a', level: 'warn', ok: false },
  { id: 'm', level: 'fail', ok: true }
];
assert.equal(fingerprintOf(shuffled), fingerprintOf([...shuffled].reverse()),
  'fingerprint must not depend on check order');
assert.equal(fingerprintOf(shuffled), 'fail:z,warn:a'.split(',').sort().join(','),
  'fingerprint covers level and id, and excludes passing checks');
assert.equal(fingerprintOf([{ id: 'a', level: 'fail', ok: true }]), '',
  'an all-clear fingerprints as empty');
// A warning and a failure with the same id are different states.
assert.notEqual(fingerprintOf([{ id: 'x', level: 'fail', ok: false }]),
  fingerprintOf([{ id: 'x', level: 'warn', ok: false }]),
  'the same check escalating from warn to fail must count as a change');

// ---- THE CLOUDFLARE TOKEN OUTAGE (2026-09-14 .. 09-18) ---------------------
// Replayed exactly. For four days the deploy step failed on a dead
// CLOUDFLARE_API_TOKEN while the repo committed daily, /signals/ stayed current
// off the Worker cron, and every page returned 200. Nothing in this file
// noticed, because nothing compared the repo against production.
const DNOW = Date.parse('2026-09-18T20:00:00Z');
const dFailing = (live, repo, now = DNOW) =>
  checkDeployFreshness(live, repo, now).filter((c) => !c.ok && c.level === 'fail').map((c) => c.id);
const dNotOk = (live, repo, now = DNOW) =>
  checkDeployFreshness(live, repo, now).filter((c) => !c.ok).map((c) => c.id);

// Baseline: production carries what the repo carries, today.
assert.deepEqual(dNotOk('2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z'), [],
  'a deployed, current site must raise nothing');

// The outage itself.
assert.ok(dFailing('2026-09-14T00:00:00.000Z', '2026-09-18T00:00:00.000Z').includes('deploy-reached-production'),
  'four days of undeployed commits must FAIL — this is the outage that ran unnoticed');

// The false positive that would have made this monitor untrustworthy: sitemap
// <lastmod> is date-only, so every morning between the commit and the deploy
// the repo is a quantised day ahead. That window must stay silent.
assert.deepEqual(
  dFailing('2026-09-17T00:00:00.000Z', '2026-09-18T00:00:00.000Z', Date.parse('2026-09-18T06:43:00Z')),
  [], 'the normal commit-then-deploy window must not fail');
// But the same lag must fail once it has clearly stopped being a window.
assert.ok(
  dFailing('2026-09-17T00:00:00.000Z', '2026-09-18T00:00:00.000Z', Date.parse('2026-09-18T18:00:00Z'))
    .includes('deploy-reached-production'),
  'content still undeployed 18h into its own day is a failure, not a window');

// Outside a checkout there is no repo date; that must degrade to the absolute
// age check rather than inventing a pass or a crash.
assert.deepEqual(dNotOk('2026-09-18T00:00:00.000Z', null), [],
  'a fresh site with no repo to compare against must stay silent');
assert.ok(dNotOk('2026-09-16T00:00:00.000Z', null).includes('deploy-freshness'),
  'without a repo date, staleness alone must still register');
assert.ok(dFailing('2026-09-14T00:00:00.000Z', null).includes('deploy-freshness'),
  `content older than ${THRESHOLDS.deployAgeFailHours}h must fail on age alone`);

// An unreadable sitemap is a failure, not a silent skip — the check going
// blind is the one outcome that would recreate the original blind spot.
assert.ok(dFailing(null, '2026-09-18T00:00:00.000Z').includes('deploy-sitemap'),
  'an unreadable sitemap must fail rather than pass quietly');

// THE DAILY 12:00 FALSE ALARM (2026-09-25, 2026-09-26). The probe on the hour
// ran a few minutes before the daily deploy finished, saw yesterday's
// date-only <lastmod> at exactly 36.0h, and warned every single day.
assert.deepEqual(dNotOk('2026-09-25T00:00:00.000Z', null, Date.parse('2026-09-26T12:00:37Z')), [],
  'yesterday\'s content minutes before the daily deploy lands must stay silent');
assert.deepEqual(dNotOk('2026-09-25T00:00:00.000Z', null, Date.parse('2026-09-26T14:30:00Z')), [],
  'a deploy running a couple of hours late is still a normal day');
// A day whose run genuinely never happened still warns the same afternoon.
assert.ok(dNotOk('2026-09-25T00:00:00.000Z', null, Date.parse('2026-09-26T16:30:00Z')).includes('deploy-freshness'),
  'a missed daily run must still warn by mid-afternoon UTC');

// THE DEDUP THAT NEVER FOUND ITS OWN WORKFLOW (until 2026-12-09). GitHub's
// ref carries a branch with slashes after the '@'; taking the last path part
// first produced "main", the runs lookup 404'd, and every run re-sent the
// same warning. This is the exact string Actions sets.
assert.equal(workflowFileFromRef('chiduwa/frontiercapitalsignals/.github/workflows/signals-health.yml@refs/heads/main'),
  'signals-health.yml', 'a branch ref with slashes must not replace the workflow file name');
assert.equal(workflowFileFromRef('o/r/.github/workflows/x.yaml@refs/pull/12/merge'), 'x.yaml');
assert.equal(workflowFileFromRef('o/r/.github/workflows/signals-health.yml@v1'), 'signals-health.yml');
assert.equal(workflowFileFromRef(undefined), null, 'no ref must give no file, not a guess');

// THE WRONG SUSPECT (2026-11-03 to 2026-12-09). Every afternoon warning in that
// stretch told the owner to check the Cloudflare token; every one was really
// GitHub starting the 07:00 generation cron 7-20 h late, with nothing newer in
// the repo to deploy. The message must name the cause the checkout shows.
{
  const detail = (live, repo, now) => checkDeployFreshness(live, repo, now)
    .find((c) => c.id === 'deploy-freshness').detail;
  const late = Date.parse('2026-12-09T18:00:00Z');
  const noNewer = detail('2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z', late);
  assert.match(noNewer, /Daily Intelligence Generation has not produced/,
    'no newer content in the repo must point at the generator, not the deploy');
  assert.doesNotMatch(noNewer, /CLOUDFLARE_API_TOKEN/, 'the token is not the suspect when there is nothing to deploy');
  assert.match(detail('2026-12-07T00:00:00.000Z', '2026-12-09T00:00:00.000Z', late), /deploy is stuck.*CLOUDFLARE_API_TOKEN/,
    'newer content in the repo must still point at the deploy and its token');
  assert.match(detail('2026-12-08T00:00:00.000Z', null, late), /no checkout to tell which/,
    'outside a checkout the message must admit it cannot tell');
}

// THE LATE BOT (2026-10-13). The 07:00 content cron started at 14:39 and
// pushed at 14:48:31; a probe at 14:48:36 failed "undeployed 14.8h" while
// deploy.yml was still running (it finished at 14:52). The article's date is
// not when it was committed.
const lateNow = Date.parse('2026-10-13T14:48:36Z');
const lateFailing = (landed, now = lateNow) => checkDeployFreshness(
  '2026-10-12T00:00:00.000Z', '2026-10-13T00:00:00.000Z', now, landed)
  .filter((c) => !c.ok && c.level === 'fail').map((c) => c.id);
assert.deepEqual(lateFailing('2026-10-13T14:48:31Z'), [],
  'content committed five seconds ago cannot already be a failed deploy');
assert.ok(lateFailing('2026-10-13T14:48:31Z', Date.parse('2026-10-13T16:00:00Z')).includes('deploy-reached-production'),
  'the same content still undeployed over an hour after its commit IS a failed deploy');
assert.ok(lateFailing('2026-10-13T08:00:00Z').includes('deploy-reached-production'),
  'content committed in the morning and missing by afternoon must still fail');
assert.ok(lateFailing(null).includes('deploy-reached-production'),
  'an unknown commit time must fall back to the date-only rule, not to silence');

// ---- one blip is not an outage (10-10, 10-15) -------------------------------
// /signals/api/feed answered "fetch failed" once and 503 once; both were fine
// on the next request. A GET is asked again; a POST (the ntfy page) never is.
{
  const replies = (...script) => { let n = 0; const fn = async () => { const r = script[n++]; if (r instanceof Error) throw r; return r; }; fn.calls = () => n; return fn; };
  const quiet = console.log; console.log = () => {};
  try {
    let f = replies({ ok: false, status: 503 }, { ok: true, status: 200 });
    assert.equal((await probeFetch('https://x.invalid/feed', {}, f, [0, 0])).status, 200, 'a single 503 must not fail the run');
    f = replies(new TypeError('fetch failed'), { ok: true, status: 200 });
    assert.equal((await probeFetch('https://x.invalid/feed', {}, f, [0, 0])).status, 200, 'a single dropped connection must not fail the run');
    f = replies({ ok: false, status: 503 }, { ok: false, status: 503 }, { ok: false, status: 503 });
    assert.equal((await probeFetch('https://x.invalid/feed', {}, f, [0, 0])).status, 503, 'a 503 that persists must still be reported');
    assert.equal(f.calls(), 3);
    f = replies(new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed'));
    await assert.rejects(probeFetch('https://x.invalid/feed', {}, f, [0, 0]), /fetch failed/, 'an outage must still throw');
    f = replies({ ok: false, status: 404 }, { ok: true, status: 200 });
    assert.equal((await probeFetch('https://x.invalid/feed', {}, f, [0, 0])).status, 404, 'a 4xx is an answer, not a blip');
    f = replies({ ok: false, status: 503 }, { ok: true, status: 200 });
    assert.equal((await probeFetch('https://ntfy.sh/t', { method: 'POST' }, f, [0, 0])).status, 503, 'an alert must never be sent twice');
    assert.equal(f.calls(), 1);
  } finally { console.log = quiet; }
}

// ---- THE ZERO-EQUITY BUILD (2026-09-25 22:35 UTC) ---------------------------
// Yahoo timed out for all 290 equities and that build published an empty stock
// board. The build now carries the last good section forward and says so in
// health; the monitor must still report the outage, as a warning, because the
// page itself remains usable.
const carried = healthy({
  health: { coingecko: true, stocks_ok: 0, stocks_total: 290,
    carried_forward: [{ class: 'stock', from: ago(65 * 60_000), fresh_universe: 0, carried_universe: 290 }] }
});
assert.ok(notOk(carried).includes('carried-forward-stock'), 'a carried-forward class must be reported');
assert.ok(notOk(carried).includes('equity-feed'), 'the feed failure behind it must still be reported');
assert.deepEqual(failing(carried), [], 'a carried class keeps the page usable, so it warns rather than fails');
// The views added 2026-09-26 report their own staleness; the monitor warns.
assert.deepEqual(notOk(healthy({ exhaustion: { status: 'live', ageHours: 0.3 }, profitGrowth: { status: 'live', asOf: '2026-09-15' } })), [],
  'fresh sell-pressure and profit views raise nothing');
assert.deepEqual(notOk(healthy({ exhaustion: { status: 'awaiting-first-run' }, profitGrowth: { status: 'awaiting-first-run' } })), [],
  'a view that has not run yet is not an outage');
assert.ok(notOk(healthy({ exhaustion: { status: 'stale', ageHours: 5 } })).includes('exhaustion-fresh'), 'a stale sell-pressure reading warns');
assert.ok(notOk(healthy({ decouplingWatch: { status: 'stale', lastRunAt: new Date(Date.now() - 5 * 3600000).toISOString() } })).includes('decoupling-watch-fresh'), 'a stale decoupling watch warns');
assert.ok(!notOk(healthy({ decouplingWatch: { status: 'live', lastRunAt: new Date().toISOString() } })).includes('decoupling-watch-fresh'), 'a live decoupling watch passes');
assert.ok(!notOk(healthy({ decouplingWatch: { status: 'awaiting-first-run' } })).includes('decoupling-watch-fresh'), 'a watch that has not run yet is not flagged');
assert.ok(notOk(healthy({ coinRotation: { status: 'stale', lastRunAt: new Date(Date.now() - 6 * 3600000).toISOString() } })).includes('coin-rotation-fresh'), 'a stale paper rotation warns');
assert.ok(!notOk(healthy({ coinRotation: { status: 'live', lastRunAt: new Date().toISOString() } })).includes('coin-rotation-fresh'), 'a live paper rotation passes');
assert.ok(notOk(healthy({ lowcapWatch: { status: 'stale', lastRunAt: new Date(Date.now() - 40 * 3600000).toISOString() } })).includes('lowcap-watch-fresh'), 'a stale low-cap watch warns');
assert.ok(!notOk(healthy({ lowcapWatch: { status: 'live', lastRunAt: new Date().toISOString(), sources: { binanceTags: true, binanceDelistings: true, upbit: true } } })).some((id) => id.startsWith('lowcap')), 'a live, fully sourced low-cap watch passes');
assert.ok(notOk(healthy({ lowcapWatch: { status: 'live', lastRunAt: new Date().toISOString(), sources: { binanceTags: false, binanceDelistings: true, upbit: true } } })).includes('lowcap-avoid-sources'), 'an avoid list missing the Binance tags warns');
assert.ok(!notOk(healthy({ lowcapWatch: { status: 'awaiting-first-run' } })).some((id) => id.startsWith('lowcap')), 'a low-cap watch that has not run yet is not flagged');
assert.ok(notOk(healthy({ profitGrowth: { status: 'unavailable' } })).includes('profit-growers-fresh'), 'an unavailable profit view warns');
assert.deepEqual(failing(healthy({ exhaustion: { status: 'stale' }, profitGrowth: { status: 'stale' } })), [], 'these warn, they never fail the page');

// Without the carry, the same outage is the hard failure it was on the night.
assert.ok(failing(healthy({ health: { coingecko: true, stocks_ok: 0, stocks_total: 290 }, stocks: { universe: 0, breakout: [], breakdown: [] } }))
  .includes('stock-universe'), 'an empty stock universe with nothing carried must fail');

console.log('health-check tests passed');

// Reproduce the Oracle token failure despite an otherwise fresh dashboard.
const symbols=['BTC','ETH','SOL','XLM','XRP','HYPE','HBAR','ARB'];
const freshOi={asOf:ago(20*60000),assets:Object.fromEntries(symbols.map(s=>[s,{lastOiAt:ago(21*60000)}]))};
assert.deepEqual(failing(healthy({marketExplanations:freshOi})),[]);
const staleOi={...freshOi,assets:{...freshOi.assets,BTC:{lastOiAt:ago(5*24*H)}}};
assert.ok(failing(healthy({marketExplanations:staleOi})).includes('oi-collector-BTC'));
assert.equal(failing(healthy({marketExplanations:{assets:{}}})).filter(s=>s.startsWith('oi-collector-')).length,8);
assert.ok(notOk(healthy({sessionResearch:{status:'unavailable'}})).includes('research-fresh-stable-basket'));
console.log('COLLECTOR / RESEARCH HEALTH OK');


// ---- THE HIJACKED-DISPATCHER INCIDENT (2026-09-22) --------------------------
//
// Runs #319-#322 failed with exactly this set:
//   fail: deploy-sitemap, page-content-type, page-disclaimer, payload-fetch,
//         prices-endpoint   warn: page-canonical, page-security-headers
// Five failures, every one of them false. The site was serving correctly to
// every other client the whole time. What had changed was undici 8.11.0,
// published at 06:57 UTC that morning and pulled in fresh by `npm install` as
// a transitive dependency of jsdom: importing jsdom registers ITS undici as the
// process-wide dispatcher on a global symbol that Node's own fetch also reads,
// so every response arrived with no headers and no content-decoding.
//
// These assertions are the tripwire. They run in CI BEFORE the live probe, so
// the next dependency that does this fails a test with a named cause instead of
// paging at 07:20 with six wrong answers.
const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

// Importing the module above imports jsdom. By the time we get here the module
// must already have taken the dispatcher back.
const holder = globalThis[UNDICI_GLOBAL_DISPATCHER];
assert.ok(!holder || holder.constructor?.name === 'Agent',
  `importing health-check.mjs must leave Node's own fetch dispatcher in place, `
  + `but found ${holder?.constructor?.name} — global fetch is hijacked and every live check will lie`);

// And the reclaim itself must actually bite when something takes it again.
class Dispatcher1Wrapper { }                       // what undici 8.11.0 installs
globalThis[UNDICI_GLOBAL_DISPATCHER] = new Dispatcher1Wrapper();
assert.equal(reclaimFetchDispatcher(), true, 'a foreign dispatcher must be detected and cleared');
assert.equal(globalThis[UNDICI_GLOBAL_DISPATCHER], undefined,
  'clearing it is what makes Node re-install its own Agent on the next fetch');
assert.equal(reclaimFetchDispatcher(), false, 'with nothing to reclaim it must report no change');

// It must not throw away a dispatcher that is already Node's own.
class Agent { }
const nodesOwn = new Agent();
globalThis[UNDICI_GLOBAL_DISPATCHER] = nodesOwn;
assert.equal(reclaimFetchDispatcher(), false, "Node's own Agent must be left alone");
assert.equal(globalThis[UNDICI_GLOBAL_DISPATCHER], nodesOwn, 'reclaiming must not disturb a healthy dispatcher');
globalThis[UNDICI_GLOBAL_DISPATCHER] = undefined;

// probeFetch re-asserts it on every request, so a later import cannot take it
// back between two checks in the same run.
globalThis[UNDICI_GLOBAL_DISPATCHER] = new Dispatcher1Wrapper();
let sent = null;
await probeFetch('https://example.invalid/x', { redirect: 'follow' }, async (_u, o) => { sent = o; return { ok: true, status: 200 }; });
assert.equal(globalThis[UNDICI_GLOBAL_DISPATCHER], undefined,
  'probeFetch must reclaim the dispatcher before it issues the request');
assert.equal(sent.headers['User-Agent'], 'fcs-health-check', 'the probe must stay identifiable in logs');
assert.equal(sent.redirect, 'follow', 'probeFetch must not swallow caller options');

// ---- one transport fault must report as ONE transport fault -----------------
// Real bytes: the live brotli stream of /signals/ begins 8b ff 0f 00 e4 cf 96 d6.
const undecodedBody = new TextDecoder().decode(
  new Uint8Array([0x8b, 0xff, 0x0f, 0x00, 0xe4, 0xcf, 0x96, 0xd6, 0x1b, 0x24, 0x0b, 0x00, 0xe4, 0xd2, 0x66, 0x15]));

assert.ok(looksUndecoded(undecodedBody), 'the real undecoded stream must be recognised');
assert.ok(!looksUndecoded(goodHtml), 'real HTML must never be mistaken for an undecoded body');
assert.ok(!looksUndecoded(JSON.stringify({ crypto: { BTC: { price: 1 } } })), 'real JSON must not trip the detector');
assert.ok(!looksUndecoded('<?xml version="1.0"?><urlset><url><loc>x</loc></url></urlset>'), 'real XML must not trip it');
assert.ok(!looksUndecoded(''), 'an empty body is a different failure and must not be reported as this one');
assert.ok(!looksUndecoded('<html><body>' + 'x'.repeat(4000) + '�</body></html>'),
  'a stray replacement character past the head must not be read as an undecoded body');

// The incident, replayed through the page checks exactly as it arrived:
// status 200, no headers at all, a body of raw compressed bytes.
const incident = checkPageResponse(200, null, {}, undecodedBody);
const incidentFail = incident.filter((c) => !c.ok && c.level === 'fail').map((c) => c.id);
assert.ok(incidentFail.includes('page-body-decoded'),
  'an undecoded body must be named as such — the check the incident had no way to produce');
for (const derived of ['page-disclaimer', 'page-canonical', 'page-scripts-parse', 'page-structured-data']) {
  assert.ok(!incident.some((c) => c.id === derived),
    `${derived} must not be reported when the body never decoded — asserting on unreadable bytes manufactured the false alarms`);
}
assert.ok(incidentFail.includes('page-content-type'), 'a genuinely absent content-type must still fail');
assert.ok(fingerprintOf(incident).split(',').filter((f) => f.startsWith('fail:')).length < 5,
  'the incident must no longer produce five separate failures');

// ---- and a healthy page must be entirely undisturbed ------------------------
const healthyPage = checkPageResponse(200, 'text/html; charset=utf-8', okHeaders, goodHtml);
assert.deepEqual(healthyPage.filter((c) => !c.ok), [], 'adding the transport check must not disturb a page that is fine');
assert.ok(healthyPage.some((c) => c.id === 'page-body-decoded' && c.ok),
  'the healthy page must actively PASS the transport check, not skip it');

console.log('TRANSPORT / DISPATCHER HEALTH OK');

// ---- data accuracy and timing (2026-12-20) ----------------------------------
// At 17:52 UTC that day every live price was an hour-old copy stamped "now" and
// this checker passed. Copies are now marked, and a feed that is mostly copies
// must be named here.
const feed = (live, total) => ({ prices_feed: { live, total, binance: live, copied: ['AAA', 'BBB'] } });
assert.deepEqual(notOk(healthy(feed(36, 37))), [], 'one copied price is normal');
assert.deepEqual(notOk(healthy(feed(0, 37))), ['price-feed-live'], 'the 17:52 outage must be seen');
assert.deepEqual(notOk(healthy(feed(0, 0))), ['price-feed-live'], 'nor is an empty answer with a fresh time healthy');
assert.deepEqual(failing(healthy({ prices_generated_at: ago(-24 * H) })), ['times-not-in-future'], "tomorrow's time is not a fresh one");

// The watcher on the trading host is itself watched, by the age of its last look
// at the moment of the build (not now: a build is up to an hour old).
const watch = (over) => healthy({ dataHealth: { status: 'ok', checkedAt: ago(25 * 60_000), problems: [], ...over } });
assert.deepEqual(notOk(watch()), [], 'a look five minutes before the build is alive');
assert.deepEqual(notOk(watch({ status: 'problems' })), [], 'its findings go to the phone from the host, not twice from here');
assert.deepEqual(failing(watch({ checkedAt: ago(3 * H) })), ['data-watch-alive'], 'a silent host must page');
assert.deepEqual(failing(watch({ checkedAt: ago(-3 * H) })), ['data-watch-alive'], 'nor may it answer from the future');
assert.deepEqual(notOk(healthy({ dataHealth: { status: 'awaiting-first-run' } })), [], 'not before it is switched on');
// ...but the wait has an end: a timer nobody enabled must not stay silent for ever.
const LATER = Date.parse('2026-12-22T12:00:00Z'), shift = (p) => ({ ...p, generated_at: new Date(LATER - 20 * 60_000).toISOString() });
const watchLater = (dataHealth) => checkPayload(shift(healthy(dataHealth ? { dataHealth } : {})), LATER).find((c) => c.id === 'data-watch-alive');
for (const dh of [{ status: 'awaiting-first-run' }, { status: 'unavailable' }, null]) assert.equal(watchLater(dh).ok, false);
assert.equal(watchLater({ status: 'awaiting-first-run' }).level, 'fail');
assert.equal(watchLater({ status: 'ok', checkedAt: new Date(LATER - 25 * 60_000).toISOString() }).ok, true);

// A job can finish on time and still have read old data, or have left nothing.
assert.deepEqual(notOk(healthy({ modelTournament: { asOf: '2026-09-10' } })), ['tournament-inputs']);
assert.deepEqual(notOk(healthy({ modelTournament: { status: 'unavailable' } })), ['tournament-inputs']);
assert.deepEqual(notOk(healthy({ dayZones: { ...healthy().dayZones, date: '2026-09-14' } })), ['day-zones-today']);
assert.deepEqual(notOk(healthy({ dayZones: { date: '2026-09-15', bySymbol: {} } })), ['day-zones-today'], "today's date on an empty table is not a table");
assert.deepEqual(notOk(healthy({ dayZones: undefined, expectedMove: undefined, setups: undefined })), ['day-zones-today', 'expected-move-inputs', 'setups-today'], 'a block that failed to build is named');
assert.deepEqual(notOk(healthy({ setups: { ...healthy().setups, asOf: '2020-01-01' } })), ['setups-today'], 'setups from an older close');
assert.deepEqual(notOk(healthy({ setups: { ...healthy().setups, coins: ['A'], missing: ['B'] } })), ['setups-today'], 'setups for too few coins');
const old = healthy().expectedMove; for (const c of 'ABC') old.bySymbol[c] = { asOf: ago(9 * H) };
assert.deepEqual(notOk(healthy({ expectedMove: old })), ['expected-move-inputs']);
assert.match(checkPayload(healthy({ expectedMove: old }), NOW).find((c) => c.id === 'expected-move-inputs').detail, /current for 11 coins.*A, B, C/);
console.log('DATA ACCURACY AND TIMING OK');

// A fresh heartbeat can still describe a persistent outage.
{
  const checkedAt = ago(25 * 60_000);
  const problem = (age) => watch({ status: 'problems', unhealthySince: new Date(Date.parse(checkedAt) - age).toISOString() });
  assert.deepEqual(failing(problem(2 * H)), []);
  assert.deepEqual(failing(problem(2 * H + 1)), ['data-watch-unhealthy']);
  assert.deepEqual(failing(watch({ unhealthySince: ago(5 * H) })), []);
}

{
  const { reportHealth } = await import('./scripts/health-check.mjs');
  for (const level of ['fail', 'warn']) {
    const checks = [{ id: 'outage', level, ok: false, detail: 'unavailable' }];
    const lines = [];
    let attempts = 0;
    const run = (previous, response, topic = 'test') => reportHealth(checks, previous, {
      topic, log: line => lines.push(line), alwaysNotify: false,
      fetchImpl: async () => { attempts++; if (!response) throw Error('offline'); return response; }
    });
    const good = { ok: true, status: 200 };
    for (const response of [{ ok: false, status: 503 }, null]) {
      await run(null, response);
      assert.ok(!lines.some(s => s.includes('title=fcs-health-fingerprint')));
    }
    await run(null, good, '');
    assert.equal(attempts, 2);
    assert.ok(!lines.some(s => s.includes('title=fcs-health-fingerprint')));
    await run(null, good);
    await run({ fingerprint: fingerprintOf(checks) }, good);
    assert.equal(attempts, 3);
    assert.equal(lines.filter(s => s.includes('title=fcs-health-fingerprint') && s.endsWith(fingerprintOf(checks))).length, 2);
  }
}
