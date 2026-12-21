// Behavioural tests for the /signals dashboard: the page is actually RENDERED
// in a DOM, with a payload, and then interrogated.
//
// WHY THIS EXISTS SEPARATELY FROM test-worker.mjs
//
// test-worker checks the dashboard by string-matching the HTML
// (`pageText.includes('dir-arrow')`). That catches markup being deleted, and it
// caught a real incident once (an unescaped apostrophe that broke the whole
// inline script). What it cannot see is everything between "the string is
// present" and "the page works":
//
//   - the script parses but throws on the first real payload
//   - a renderer silently no-ops and the boards come out empty
//   - a filter hides rows it should not, or fails to hide rows it should
//   - the withholding gate is present in the source but not reached at runtime
//
// That last one is the one that matters. This page's entire claim is that it
// does NOT publish a direction it has not earned. Asserting that against a
// string is asserting nothing; it has to be asserted against rendered rows.
//
// Two fixtures, deliberately: one where every class is unproven (today's live
// state) and one where a class HAS cleared its gate. Without the second, "no
// direction is ever shown" would pass on a page that renders nothing at all.
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { trendFor } from './scripts/market-trend.mjs';
import { evidence, reachChance } from './scripts/expected-move.mjs';
const MOVE = evidence();

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  PASS  ${label}`); }
  else { failed++; console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`); }
}

// ---- the page under test ---------------------------------------------------
// PAGE_HTML is a template literal in worker.js and is not exported. It contains
// no ${} and no escaped backticks (test-worker asserts the script parses, and
// this slice would break loudly here if either changed), so the literal's source
// text IS its value.
const workerSource = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
const TICK = String.fromCharCode(96);
const OPEN = `const PAGE_HTML = ${TICK}`;
const CLOSE = `\n${TICK};\n`;
const start = workerSource.indexOf(OPEN);
const end = workerSource.indexOf(CLOSE, start);
if (start < 0 || end < 0) throw new Error('could not locate PAGE_HTML in worker.js');
const PAGE_HTML = workerSource.slice(start + OPEN.length, end);
check('PAGE_HTML extracted from worker.js', PAGE_HTML.length > 10000 && PAGE_HTML.includes('</html>'), `${PAGE_HTML.length} chars`);

// ---- fixtures --------------------------------------------------------------
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

function row(symbol, name, price, chg24h, chg7d, rsi, score, overrides = {}) {
  return {
    symbol, name, price, chg24h, chg7d, rsi, score,
    dir: 0,
    conf: { agree: 3, total: 9 },
    drivers: ['rsi regime', 'macd histogram'],
    abstained: { reason: 'no-demonstrated-edge', measured: { accuracy: 42.1, baseline: 42.3, samples: 92763 } },
    analysis: { reference_price: price, analyzed_at: iso(18 * 60000) },
    ...overrides
  };
}

// A row whose class HAS cleared its gate: a real published call, with the
// horizon and range that only a validated setup is allowed to carry.
const provenRow = row('BTC', 'Bitcoin', 64210.5, 1.2, 3.4, 58, 71, {
  dir: 1,
  abstained: null,
  confidence: { conservative_win_rate: 0.58, conservative_edge: 0.09 },
  horizon: { label: '24h' },
  range: { low: 63000, high: 66000, basis: 'historical' }
});

function payload({ cryptoProven = false, stockProven = false, cryptoRows = null } = {}) {
  return {
    generated_at: iso(18 * 60000),
    prices_generated_at: iso(25 * 1000),
    model: 'confluence-v9',
    health: { stocks_ok: 280, stocks_total: 290, coingecko: true, valuation_ok: 120, crypto_daily_ok: 211, crypto_daily_total: 231 },
    classSkill: {
      crypto: { accuracy: 0.42, baseline: 0.4213, edge: -0.0013, samples: 92763, effectiveSamples: 1305, proven: cryptoProven },
      stock: { accuracy: 0.3819, baseline: 0.3828, edge: -0.0009, samples: 133521, effectiveSamples: 794, proven: stockProven }
    },
    crypto: {
      universe: 211,
      breakout: cryptoRows || [row('BTC', 'Bitcoin', 64210.5, 1.2, 3.4, 58, 31), row('SOL', 'Solana', 142.33, -2.1, 8.9, 71, 28), row('JUP', 'Jupiter', 0.8123, 0.4, -1.2, 44, 22, { utility: [{ id: 'dex', label: 'DEX trading', title: 'Decentralized trading (DEX)' }, { id: 'governance', label: 'Governance', title: 'Governance <voting>' }] })],
      breakdown: [row('DOGE', 'Dogecoin', 0.1234, -3.3, -9.1, 29, 26)],
      favorites: [row('ETH', 'Ethereum', 3120.44, 0.8, 2.2, 55, 24)],
      longTermPotential: []
    },
    stocks: {
      universe: 290,
      breakout: [row('NVDA', 'NVIDIA Corporation', 121.4, 2.4, 5.5, 64, 30), row('SOFI', 'SoFi Technologies', 8.12, -0.4, 1.1, 48, 19, { utility: [{ id: 'banking', label: 'Banking', title: 'Banking' }, { id: 'lending', label: 'Consumer lending', title: 'Consumer lending' }] })],
      breakdown: [row('INTC', 'Intel Corporation', 22.11, -1.9, -4.2, 33, 25)],
      favorites: [], longTermPotential: []
    },
    overview: {
      global: { mcap: 2.4e12, mcap_chg24h: 1.1, vol24h: 9e10, btc_dom: 54.2 },
      fear_greed: 48,
      btc: { price: 64210.5, chg24h: 1.2 }, eth: { price: 3120.44, chg24h: 0.8 }, spy: { price: 552.1, chg24h: 0.3 }
    },
    highAccuracy: [], bestHours: {}, dayRange: {}
  };
}

const LIVE_TICK = { generated_at: iso(5000), crypto: { BTC: { price: 64999.99, chg24h: 2.5, at: NOW - 5000 } }, stocks: {} };

// ---- harness ---------------------------------------------------------------
// Renders the real page against a payload and hands back the window plus
// anything the page threw. A thrown error here is a page-down bug: the inline
// script is one block, so an exception in it stops every renderer after it.
async function render(data, { tick = LIVE_TICK, settleMs = 2600, hash = '' } = {}) {
  const pageErrors = [];
  const scrollTargets = [];
  const dom = new JSDOM(PAGE_HTML, {
    runScripts: 'dangerously',
    url: 'https://frontiercapitalsignals.com/signals/' + hash,
    pretendToBeVisual: true,
    virtualConsole: new (await import('jsdom')).VirtualConsole().on('jsdomError', (e) => pageErrors.push(e.message)),
    beforeParse(win) {
      win.HTMLElement.prototype.scrollIntoView = function () { scrollTargets.push(this.id); };
      win.fetch = (input) => {
        const url = String(input);
        const body = url.endsWith('/api/signals') ? data
          : url.endsWith('/api/prices') ? tick
            : url.endsWith('/api/scalp') ? { unavailable: true }
              : { requiresConsent: false };
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
      };
      win.addEventListener('error', (e) => pageErrors.push(String(e.message)));
      win.addEventListener('unhandledrejection', (e) => pageErrors.push(String(e.reason)));
    }
  });
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  const doc = dom.window.document;
  return {
    dom, win: dom.window, doc, pageErrors, scrollTargets,
    rows: () => [...doc.querySelectorAll('#boards tr[data-symbol]')],
    visibleRows: () => [...doc.querySelectorAll('#boards tr[data-symbol]')]
      .filter((tr) => !tr.hidden && !tr.closest('.board-slot').hidden),
    type: (value) => {
      const input = doc.getElementById('assetSearch');
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    click: (selector) => doc.querySelector(selector).dispatchEvent(new dom.window.Event('click', { bubbles: true })),
    sortBy: (key) => {
      const select = doc.getElementById('sortKey');
      select.value = key;
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    }
  };
}

// ============================ the page renders =============================
console.log('\n== the page renders at all ==');
const withheld = await render(payload());
check('the inline script ran without throwing', withheld.pageErrors.length === 0, withheld.pageErrors.join(' | '));
check('boards rendered from the payload', withheld.rows().length === 8, String(withheld.rows().length));
check('every board is wrapped in a class-tagged slot', withheld.doc.querySelectorAll('#boards .board-slot').length === 5);
check('the overview tiles rendered', withheld.doc.querySelectorAll('#overview .tile').length > 0);
check('no renderer left its loading placeholder behind', !withheld.doc.querySelector('.dashboard-loading'));

// A copied price is an earlier build's, so the board and the BTC tile keep theirs (2026-12-20).
const copiedTick = await render(payload(), { tick: { ...LIVE_TICK, crypto: { BTC: { price: 59999.99, chg24h: 9.9, copied_from: iso(60 * 60000) } } } });
check('a copied price never replaces the one on the page', !copiedTick.doc.body.textContent.includes('59,999.99') && copiedTick.pageErrors.length === 0, copiedTick.pageErrors.join(' | '));
copiedTick.dom.window.close();
const pricedBoard=payload();
pricedBoard.crypto.breakout.find(r=>r.symbol==='BTC').price_at=iso(3600000);
const aged=await render(pricedBoard,{tick:{...LIVE_TICK,crypto:{BTC:{price:10,copied_from:iso(7200000)}}}});
check('a fallback keeps the displayed observation time on its own row', aged.doc.querySelector('tr[data-symbol="BTC"] .quote-time.delayed')?.textContent.includes('Last · '));
const verified=await render(pricedBoard,{tick:{...LIVE_TICK,feed:{live:1},crypto:{BTC:{price:64999.99,at:NOW-45000}}}});
check('a live tick shows the provider time, independently of the feed time',verified.doc.querySelector('tr[data-symbol="BTC"] .quote-time')?.getAttribute('data-at')===String(NOW-45000));
aged.dom.window.close(); verified.dom.window.close();
const currentBoard=payload();
currentBoard.crypto.breakout[0].price_at=iso(30000);
currentBoard.stocks.breakout[0].price_at=iso(30000);
const delayedBoard=await render(currentBoard,{tick:{generated_at:iso(1000),crypto:{
  BTC:{price:59999.99,at:NOW-60000},ETH:{price:2999.99,at:NOW+3600000}
},stocks:{NVDA:{price:9999.99,traded_at:NOW-60000}}}});
check('a fresh envelope cannot roll back a row or overview or insert a future price',
  !/59,999.99|2,999.99|9,999.99/.test(delayedBoard.doc.body.textContent) && !delayedBoard.pageErrors.length, delayedBoard.pageErrors.join(' | '));
delayedBoard.sortBy('score');
check('a sort replay cannot revive a tick older than the board', delayedBoard.doc.querySelector('tr[data-symbol="BTC"] .live-price').textContent==='64,210.50');
delayedBoard.dom.window.close();
check('while a live one does', withheld.doc.body.textContent.includes('64,999.99') || withheld.doc.body.textContent.includes('65,000'));

// ===================== the withholding gate, at runtime ====================
// This is the page's core claim. Asserted against rendered rows, not source.
console.log('\n== an unproven class publishes NOTHING directional ==');
check('every row shows the withheld marker instead of an arrow',
  withheld.rows().every((r) => r.querySelector('.dir-arrow').textContent.includes('WITHHELD')));
check('no row renders an up or down arrow',
  withheld.doc.querySelectorAll('.dir-arrow.dir-up, .dir-arrow.dir-down').length === 0);
check('no trade timeframe is published', withheld.doc.querySelectorAll('.horizon.hz-hist').length === 0
  && withheld.doc.querySelectorAll('.horizon.hz-meth').length === 8);
check('no projected range is published', withheld.doc.querySelectorAll('.range.hz-hist').length === 0);
check('the withheld reason carries its measured numbers, not just a label',
  withheld.doc.body.innerHTML.includes('42.1% measured vs 42.3% baseline'));
check('both asset classes surface a class-level withheld banner',
  withheld.doc.querySelectorAll('[data-withheld-class]').length === 2);

// THE SECOND FAIL-CLOSED LAYER.
// worker.js's own comment says this UI gate exists to protect "clients viewing
// a payload written by an older build that did not strip the row directions".
// Nothing tested that, because every fixture above sends dir=0 -- so the gate
// was never actually asked to refuse anything. Here the class is unproven but
// the rows arrive carrying a direction, a horizon and a range anyway, exactly
// as a stale or regressed build would serve them. The page must refuse all
// three on its own authority.
console.log('\n== an unproven class refuses rows that arrive WITH a direction ==');
const leaked = await render(payload({
  cryptoProven: false,
  cryptoRows: [{ ...provenRow }, { ...provenRow, symbol: 'SOL', name: 'Solana', dir: -1 }]
}));
check('a leaked direction is still rendered as withheld',
  leaked.rows().filter((r2) => r2.getAttribute('data-class') === 'crypto')
    .every((r2) => r2.querySelector('.dir-arrow').textContent.includes('WITHHELD')));
check('no up or down arrow reaches the page from a leaked payload',
  leaked.doc.querySelectorAll('.dir-arrow.dir-up, .dir-arrow.dir-down').length === 0);
check('a leaked timeframe is refused', leaked.doc.querySelectorAll('.horizon.hz-hist').length === 0);
check('a leaked expected-move band is refused', leaked.doc.querySelectorAll('.range.hz-hist').length === 0);
check('the class-level banner still says the calls are withheld',
  leaked.doc.querySelectorAll('[data-withheld-class="crypto"]').length === 1);
leaked.dom.window.close();

// The mirror test. Without this, the assertions above would also pass on a
// page that had simply stopped rendering directions at all.
console.log('\n== a PROVEN class does publish its call (the gate is a gate, not a wall) ==');
const proven = await render(payload({ cryptoProven: true, cryptoRows: [provenRow] }));
check('the proven class renders a real direction arrow',
  proven.doc.querySelectorAll('[data-board-id="crypto-long"] .dir-arrow.dir-up').length === 1);
check('the proven row publishes its validated timeframe',
  proven.doc.querySelector('[data-board-id="crypto-long"] .horizon.hz-hist') !== null);
check('the proven row publishes its expected-move band',
  proven.doc.querySelector('[data-board-id="crypto-long"] .range.hz-hist') !== null);
check('the proven class drops its withheld banner',
  proven.doc.querySelectorAll('[data-withheld-class="crypto"]').length === 0);
check('the still-unproven equity class keeps withholding alongside it',
  proven.doc.querySelectorAll('[data-withheld-class="stock"]').length === 1
  && [...proven.doc.querySelectorAll('[data-board-id="stock-long"] tr[data-symbol]')]
    .every((r) => r.querySelector('.dir-arrow').textContent.includes('WITHHELD')));

// ========================= the screen controls =============================
console.log('\n== search, filter and sort ==');
const ui = await render(payload());
ui.type('sol');
check('search matches on ticker', ui.visibleRows().map((r) => r.getAttribute('data-symbol')).join(',') === 'SOL');
ui.type('technolog');
check('search matches on asset name too', ui.visibleRows().map((r) => r.getAttribute('data-symbol')).join(',') === 'SOFI');
ui.type('dex');
check('search matches on what an asset is used for', ui.visibleRows().map((r) => r.getAttribute('data-symbol')).join(',') === 'JUP');
ui.type('lend');
check('a use matches from the start of any of its words', ui.visibleRows().map((r) => r.getAttribute('data-symbol')).join(',') === 'SOFI');
ui.type('ading');
check('but not from the middle of a word (so "ai" cannot hit "trading")', ui.visibleRows().length === 0);
ui.type('zzzz');
check('a search with no hits says so rather than showing an empty page',
  ui.doc.getElementById('screenStatus').textContent.includes('Nothing listed matches'));
ui.type('<img src=x onerror=alert(1)>');
check('typed input is escaped into the status line', !ui.doc.getElementById('screenStatus').querySelector('img'));
ui.type('');
check('clearing the search restores every row', ui.visibleRows().length === 8);
const jupTags = [...ui.doc.querySelectorAll('#boards tr[data-symbol="JUP"] .utag')];
check('each use renders as a chip under the asset name, with its longer description on hover',
  jupTags.map((t) => t.textContent).join(',') === 'DEX trading,Governance' && jupTags[0].getAttribute('title') === 'Decentralized trading (DEX)');
check('tag text is escaped', jupTags[1].getAttribute('title') === 'Governance <voting>' && !ui.doc.querySelector('#boards .utag voting'));
check('an asset with no known use renders no empty chip row', !ui.doc.querySelector('#boards tr[data-symbol="BTC"] .utags'));

ui.click('[data-class-filter="crypto"]');
check('the crypto filter leaves only crypto rows',
  ui.visibleRows().length === 5 && ui.visibleRows().every((r) => r.getAttribute('data-class') === 'crypto'));
check('it hides the equity withheld banner along with its boards',
  [...ui.doc.querySelectorAll('[data-withheld-class="stock"]')].every((b) => b.hidden));
ui.click('[data-class-filter="stock"]');
check('the equities filter leaves only equity rows',
  ui.visibleRows().length === 3 && ui.visibleRows().every((r) => r.getAttribute('data-class') === 'stock'));
ui.click('[data-class-filter="all"]');
check('All restores both classes', ui.visibleRows().length === 8);

const cryptoLong = () => [...ui.doc.querySelectorAll('[data-board-id="crypto-long"] tr[data-symbol]')]
  .map((r) => r.getAttribute('data-symbol'));
ui.sortBy('price');
check('sorting by price orders high-first by default', cryptoLong().join(',') === 'BTC,SOL,JUP', cryptoLong().join(','));
ui.click('#sortDir');
check('the direction toggle reverses it', cryptoLong().join(',') === 'JUP,SOL,BTC', cryptoLong().join(','));
ui.sortBy('symbol');
check('a ticker column sorts alphabetically', cryptoLong().join(',') === 'BTC,JUP,SOL', cryptoLong().join(','));
check('the sort applies to every board, which is the only sort control below 760px',
  [...ui.doc.querySelectorAll('[data-board-id="stock-long"] tr[data-symbol]')]
    .map((r) => r.getAttribute('data-symbol')).join(',') === 'NVDA,SOFI');
check('a sort re-render replays the live tick instead of reverting the price',
  ui.doc.querySelector('tr[data-symbol="BTC"] .live-price').textContent === '64,999.99',
  ui.doc.querySelector('tr[data-symbol="BTC"] .live-price').textContent);
ui.type('sol');
ui.sortBy('');
check('an active search survives a sort re-render', ui.visibleRows().length === 1);
ui.type('');

// Sorting and filtering must not become a side door around the gate.
check('no amount of sorting or filtering reveals a withheld direction',
  ui.rows().every((r) => r.querySelector('.dir-arrow').textContent.includes('WITHHELD')));

// ========================== the two clocks =================================
console.log('\n== data timestamps ==');
const clocks = await render(payload());
check('the model build reports a relative age', /min ago|s ago/.test(clocks.doc.getElementById('frModel').textContent));
check('the model build reports an absolute UTC stamp', /UTC/.test(clocks.doc.getElementById('frModelSub').textContent));
check('the price tick is reported separately from the model build',
  clocks.doc.getElementById('frPrice').textContent !== clocks.doc.getElementById('frModel').textContent);
check('every board states which of its columns follow which clock',
  clocks.doc.querySelectorAll('.board-stamp').length === 5
  && clocks.doc.querySelector('.board-stamp').textContent.includes('tick live'));

// A stale model layer has to be visible, not just internally known.
const stale = await render({ ...payload(), generated_at: iso(5 * 3600 * 1000) });
check('a hours-old model layer raises a visible notice',
  stale.doc.getElementById('stateBox').textContent.includes('model layer is'),
  stale.doc.getElementById('stateBox').textContent.slice(0, 80));
check('and the freshness strip flags it rather than reading as current',
  stale.doc.getElementById('frModelItem').className.includes('fr-warn'));

// ============== the per-asset learning card states a measurement ============
// This card reports a SHRINKAGE weight, not an accuracy. The failure mode worth
// testing is it reading as a call or a skill claim when the number is really
// "how much of each asset model is its own rather than its class's".
console.log('\n== per-asset learning is reported as a measurement, never as a call ==');
const hierarchical = (shrinkage) => ({
  ...payload(),
  hierarchicalResearch: {
    status: 'shadow', actionable: false,
    dataQuality: { asOf: '2026-09-19', needsAttention: 1, assets: [{symbol:'BTC',issues:['Settlement-rate collection missing or stale']}] },
    prediction: { 'crypto|1': { assets: 272, shrinkage } }
  }
});

const learned = await render(hierarchical({ atFinalRefit: 0.0425, overScoredForecasts: 0.0052, learnedFeatures: [] }), { settleMs: 1200 });
const learnedCard = learned.doc.getElementById('dashboardInsights').textContent;
check('the card reports the share of each asset model that is its own',
  learnedCard.includes('Own coefficients earned') && learnedCard.includes('4%'), learnedCard.slice(0, 40));
check('and states the remainder is pooled with the class, with the reason',
  /9[5-6]% of the average asset model is pooled/.test(learnedCard)
  && learnedCard.includes('sampling noise'));
check('the per-asset lane never presents itself as a live vote',
  learnedCard.includes('no live vote') && !/\bBUY\b|\bSELL\b/.test(learnedCard));
check('per-asset data quality is visible without implying accuracy', learnedCard.includes('Tracked data checks') && learnedCard.includes('BTC') && learnedCard.includes('Settlement-rate collection missing or stale') && learnedCard.includes('Coverage does not establish prediction accuracy'));
learned.dom.window.close();

// Fully pooled is the EXPECTED result on this data, so it must render as a
// real zero rather than falling through to the unavailable branch.
const pooled = await render(hierarchical({ atFinalRefit: 0, overScoredForecasts: 0, learnedFeatures: [] }), { settleMs: 1200 });
const pooledCard = pooled.doc.getElementById('dashboardInsights').textContent;
check('zero shrinkage renders as a measured 0%, not as missing data',
  pooledCard.includes('Own coefficients earned') && pooledCard.includes('0%')
  && pooledCard.includes('100% of the average asset model is pooled'), pooledCard.slice(0, 60));
pooled.dom.window.close();

// And an absent or not-yet-run lane must infer nothing at all.
const awaiting = await render({ ...payload(),
  hierarchicalResearch: { status: 'awaiting-first-run', actionable: false } }, { settleMs: 1200 });
check('a lane awaiting its first run infers no value',
  awaiting.doc.getElementById('dashboardInsights').textContent.includes('awaiting its first run'));
awaiting.dom.window.close();
// Reuses the plain-payload render above rather than paying for another one:
// rendering this 500KB+ page in jsdom is the single most expensive thing in
// this suite, and the deploy job has a wall-clock budget.
check('and an absent lane adds nothing to the card rather than rendering a zero',
  !ui.doc.getElementById('dashboardInsights').textContent.includes('Own coefficients earned'));

// ===================== moving averages: BTC and the total market =====================
// docs/MARKET_TREND.md. Exact projections, measured evidence for both periods,
// and a source that is down renders as down, never as a number.
console.log('\n== the moving-average card renders both series, the projections and the evidence ==');
const mtDay = (i) => new Date(Date.parse('2021-01-01T00:00:00Z') + i * 86400000).toISOString().slice(0, 10);
const mtSeries = (scale) => Array.from({ length: 2000 }, (_, i) => ({ date: mtDay(i), close: scale * Math.exp(0.0008 * i + 0.25 * Math.sin(i / 37)) }));
const mtVolume = Array.from({ length: 60 }, (_, i) => ({ date: mtDay(1940 + i), volume: i === 59 ? 4e10 : 9e10 + (i % 7) * 1e9 }));
const mtBtc = { ...trendFor(mtSeries(20000), { kind: 'btc' }), stale: true };
const mtTotal = { ...trendFor(mtSeries(1e12), { kind: 'total', volume: mtVolume }), btcDominance: 59.9, btcDominanceChange30: 1.1 };
const mtUi = await render({ ...payload(), marketTrend: { version: 'market-trend-v1', generatedAt: '2026-10-15T00:17:00.000Z', btc: mtBtc, total: mtTotal } }, { settleMs: 1200 });
const mtCard = mtUi.doc.getElementById('trend');
const mtText = mtCard ? mtCard.textContent : '';
// Explanations live in hover/tap popups (data-tip); honesty statements must
// still be there, one interaction away.
const mtTips = mtCard ? [...mtCard.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip')).join(' | ') : '';
check('the card is on the overview', !!mtCard && mtText.includes('Moving averages') && mtText.includes('Bitcoin') && mtText.includes('Total crypto market cap'));
check('each series lists all five averages',
  mtCard && [...mtCard.querySelectorAll('.mt-col')].every((col) => col.querySelectorAll('table.mt-table')[0].querySelectorAll('tbody tr').length === 5));
check('each series draws a chart with its projections',
  mtCard && mtCard.querySelectorAll('svg.mt-chart').length === 2 && mtCard.querySelectorAll('polyline.mt-proj').length === 4 && mtCard.querySelectorAll('polygon.mt-cone').length === 2);
check('where each average is heading is stated against the price holding', mtText.includes('if price holds') && mtText.includes('if the cap holds') && mtText.includes('Rises tomorrow if above'));
check('the trend signals carry both periods and say they stopped predicting', mtText.includes('2011-18') && mtText.includes('2013-18') && mtText.includes('2019-26') && mtText.includes('since 2019 they have not'));
check('ranges are presented as size, not direction', mtText.includes('Likely range, next 7 days') && mtText.includes('not a direction'));
check('a quiet-volume day says calmer, and that direction is a coin flip', mtText.includes('QUIET') && mtTips.includes('Quiet:') && mtTips.includes('coin flip') && mtTips.includes('4.4% vs 8.2%'));
check('each chart has a value axis with several gridlines and labelled ticks',
  mtCard && [...mtCard.querySelectorAll('.mt-plot')].every((pl) => pl.querySelectorAll('line.mt-gridline').length >= 3 && pl.querySelectorAll('.mt-tick').length >= 2));
check('each chart tags where the 50-day, the 200-day and the likely range end',
  mtCard && [...mtCard.querySelectorAll('.mt-plot')].every((pl) => pl.querySelector('.mt-pill.p-50') && pl.querySelector('.mt-pill.p-200') && pl.querySelectorAll('.mt-pill.p-fan').length === 2 && pl.querySelector('polygon.mt-fan')));
check('the range explanation, 95% figures and its source sit behind the term', mtTips.includes('nineteen in twenty') && mtTips.includes('2019-26') && mtTips.includes('not which way'));
check('every popup term is reachable by keyboard', mtCard && [...mtCard.querySelectorAll('.tip')].every((el) => el.getAttribute('tabindex') === '0' && el.getAttribute('data-tip')));
check('a series carried from the last hour is labelled as such', mtText.includes('LAST HOUR · SOURCE DOWN'));
check('the card never issues a call', !/\bBUY\b|\bSELL\b/.test(mtText));
mtUi.dom.window.close();
const mtDown = await render({ ...payload(), marketTrend: { version: 'market-trend-v1', generatedAt: '2026-10-15T00:17:00.000Z', btc: mtBtc, total: { status: 'unavailable', reason: 'CMC history unavailable' } } }, { settleMs: 1200 });
const mtDownText = mtDown.doc.getElementById('trend')?.textContent || '';
check('a source that is down renders as unavailable, with no inferred value', mtDownText.includes('Unavailable this hour. No value is inferred.') && mtDown.doc.querySelectorAll('#trend svg.mt-chart').length === 1);
mtDown.dom.window.close();

// ===================== degraded payloads must not crash ====================
// Every renderer runs inside ONE inline script. A throw in any of them stops
// all the ones after it, so a thin or partial payload has to degrade, not
// explode. Each of these has been a real shape at some point in this project.
console.log('\n== partial and degraded payloads degrade, they do not crash ==');
const degraded = [
  ['no rows on any board', { ...payload(), crypto: { universe: 211, breakout: [], breakdown: [], favorites: [], longTermPotential: [] }, stocks: { universe: 290, breakout: [], breakdown: [], favorites: [], longTermPotential: [] } }],
  ['classSkill absent entirely (cold start)', { ...payload(), classSkill: {} }],
  ['no overview block', { ...payload(), overview: {} }],
  ['rows missing rsi, drivers and analysis', { ...payload(), crypto: { universe: 211, breakout: [{ symbol: 'BTC', name: 'Bitcoin', price: 1, chg24h: null, chg7d: null, rsi: null, score: 0, dir: 0 }], breakdown: [], favorites: [], longTermPotential: [] } }],
  ['no price tick at all', payload()]
];
for (const [label, data] of degraded) {
  const result = await render(data, { tick: label === 'no price tick at all' ? null : LIVE_TICK, settleMs: 1200 });
  check(`renders without throwing: ${label}`, result.pageErrors.length === 0, result.pageErrors.join(' | '));
  // Not throwing is only half of it. The renderers run as one chain, so a
  // silent stop halfway leaves the page looking fine while the sections after
  // the break never drew. Assert the LAST thing the chain does actually ran.
  check(`the render chain ran to completion: ${label}`,
    result.doc.querySelector('[data-dashboard-view="overview"]')?.hidden === false
    && result.doc.getElementById('boards').innerHTML.length > 0
    && !result.doc.getElementById('stateBox').textContent.includes('failed to render'),
    result.doc.getElementById('stateBox').textContent.slice(0, 90));
  result.dom.window.close();
}

// ============================ page contract ================================
console.log('\n== page contract ==');
const meta = withheld.doc;
check('the page keeps its canonical URL', meta.querySelector('link[rel="canonical"]')?.getAttribute('href') === 'https://frontiercapitalsignals.com/signals/');
check('the page keeps a title and description', (meta.title || '').length > 10 && (meta.querySelector('meta[name="description"]')?.content || '').length > 40);
check('the page keeps its social preview image', !!meta.querySelector('meta[property="og:image"]'));
check('the structured-data block is valid JSON', (() => {
  const node = meta.querySelector('script[type="application/ld+json"]');
  try { JSON.parse(node.textContent); return true; } catch { return false; }
})());
check('the risk disclaimer is present and not hidden behind a view',
  meta.body.textContent.includes('not a recommendation or financial advice')
  || meta.body.textContent.includes('not investment advice'));
check('the model version in the footer matches the payload it rendered',
  meta.body.textContent.includes('confluence-v9'));

for (const view of ['screens', 'watchlists', 'research', 'timing', 'overview']) {
  check(`the ${view} view has content to show`, meta.querySelectorAll(`[data-dashboard-view="${view}"]`).length > 0);
}

const sessionView = await render({ ...payload(), sessionResearch:{asOf:'2026-09-19',status:'research-only',actionable:false,
  assets:{BTC:{instrument:'spot',profiles:{weekday:{hoursET:[10,9,11],replicated:true,testDays:186},all:{directions:[]}},
    morning:[{if:'up',n:117,closeProbability:.709,forwardProbability:.573,supported:false}]}},
  stablecoin:{snapshotDays:18,proxy:'USDC/USDT turnover proxy',assets:{BTC:[{horizonDays:1,features:'ratio',directionEvidence:{adjustedP:1,low:-.1},magnitudeEvidence:{adjustedP:1,low:-.1}}]}}}}, {settleMs:1200});
const sessionText=sessionView.doc.getElementById('panel-sessionResearch')?.textContent||'';
check('session research renders without disrupting the page',sessionView.pageErrors.length===0 && sessionText.includes('BTC'));
check('conditional close association is distinct from subsequent return',sessionText.includes('70.9% close higher') && sessionText.includes('57.3% continue after 10') && sessionText.includes('descriptive only'));
check('timing and stablecoin evidence never become a directional call',sessionText.includes('no cost-clearing evidence') && sessionText.includes('direction unconfirmed') && sessionText.includes('do not create trade calls'));
check('weekday time is local and missing weekend history stays missing',sessionText.includes('10:00, 09:00, 11:00 ET') && sessionText.includes('Insufficient history'));
sessionView.dom.window.close();

const {researchSupplement}=await import('./scripts/session-health.mjs');
const {explainAssetMove}=await import('./scripts/market-explanations.mjs');
const calendarFixture=JSON.parse(readFileSync(new URL('./docs/research-2026-09-19/calendar-report.json',import.meta.url),'utf8'));
const basketFixture=researchSupplement(JSON.parse(readFileSync(new URL('./docs/research-2026-09-19/stable-basket-report.json',import.meta.url),'utf8')));
const newResearch=await render({...payload(),sessionResearch:{calendar:calendarFixture,stableBasket:basketFixture},marketExplanations:{asOf:new Date(NOW).toISOString(),liquidationProviderStatus:'not-configured',assets:{BTC:explainAssetMove({symbol:'BTC',nowMs:NOW})}}},{settleMs:1200});
const calendarText=newResearch.doc.getElementById('panel-calendarResearch')?.textContent||'';
const basketText=newResearch.doc.getElementById('panel-stableBasketResearch')?.textContent||'';
const insightText=newResearch.doc.getElementById('panel-marketExplanations')?.textContent||'';
check('real calendar, stablecoin and insight payloads render without errors',newResearch.pageErrors.length===0,JSON.stringify(newResearch.pageErrors));
check('calendar exposes weekdays with counts and avoids majority peak claims',calendarText.includes('Monday')&&calendarText.includes('Sunday')&&calendarText.includes('20% fraction does not mean')&&calendarText.includes('Large dumps:'));
check('HYPE weekday insufficiency is visible',calendarText.includes('HYPE')&&calendarText.includes('insufficient development history'));
check('exact named basket and market benchmarks appear',basketText.includes('USDG')&&basketText.includes('RLUSD')&&basketText.includes('CMC100')&&basketText.includes('TRACKED_MEDIAN'));
check('unproven flow rules stay descriptive',basketText.includes('Direction: unconfirmed')&&basketText.includes('Corrected comparisons passing: 0')&&basketText.includes('Conditional percentages are descriptive'));
check('missing OI and liquidations cannot render fabricated causal explanations',insightText.includes('insufficient-live-data')&&insightText.includes('Missing reports are not zero')&&insightText.includes('cannot be confirmed'));
newResearch.dom.window.close();

// ============ time-series panel: a size forecast, never a direction ==========
// The section is built by the real builder on synthetic series, so what is
// asserted is what the daily job would actually publish: a planted weekend
// effect is found, a stale series says so, a missing one is reported rather
// than skipped, and the panel never renders anything that reads as a call.
console.log('\n== the time-series panel publishes a volatility band and nothing directional ==');
{
  const { buildTimeSeriesSection } = await import('./scripts/time-series-research.mjs');
  const tsDay = i => new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10);
  const seeded = seed => { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return (x + 0.5) / 4294967296; }; };
  const series = (seed, n, weekend) => {
    const r = seeded(seed); let price = 100, s2 = 4e-4; const bars = [{ date: tsDay(0), close: price }];
    for (let t = 1; t <= n; t++) {
      const wd = new Date(Date.parse(tsDay(t) + 'T00:00:00Z')).getUTCDay();
      const e = Math.sqrt(s2) * Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r());
      price *= Math.exp(e * (weekend && (wd === 0 || wd === 6) ? 0.5 : 1));
      s2 = 4e-4 * 0.02 + 0.08 * e * e + 0.9 * s2;
      bars.push({ date: tsDay(t), close: price });
    }
    return bars;
  };
  const tracked = ['BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB'];
  const assets = tracked.map((symbol, i) => ({ symbol, assetClass: 'crypto', bars: series(60 + i, symbol === 'HYPE' ? 700 : 720, i < 2) }));
  assets.push({ symbol: 'MCAP:BROAD', assetClass: 'market', bars: series(99, 720, true) });
  const asOf = tsDay(721);
  const lane = (qlikeT, bandCoverage = 0.794) => ({ zoo: {
    byCohort: { established: { field: {
      arima: { direction: { hitRate: 0.4997, netPct: -0.179, netT: -1.72, forecasts: 209346 } },
      structural: { direction: { hitRate: 0.5031, netPct: -0.074, netT: -0.70, forecasts: 209116 } } } } },
    timeSeries: {
      headToHead: { garchWeekdayVol_vs_trailingVol: { byCohort: { established: {
        forecasts: 209346, qlikeT, firstHalf: { qlikeT: qlikeT + 0.2 }, secondHalf: { qlikeT: qlikeT + 0.4 },
        spearmanCandidate: 0.308, spearmanIncumbent: 0.273 } } } },
      intervals: { established: { models: {
        trailingVol: { coverage: 0.791, meanWidthPct: 11.0, weekdayCoverageSpread: 0.103 },
        garchWeekdayVol: { coverage: bandCoverage, meanWidthPct: 10.59, weekdayCoverageSpread: 0.057 } } } } } } });
  const section = buildTimeSeriesSection({ asOf, assets }, { asOf,
    prediction: { 'crypto|1': lane(-5.36), 'crypto|7': lane(-2.81, 0.773), 'stock|1': lane(-7.64), 'stock|5': lane(1.01) } });
  const tsView = await render({ ...payload(), hierarchicalResearch: { status: 'shadow', actionable: false, timeSeries: section } }, { settleMs: 1200 });
  const panelEl = tsView.doc.getElementById('panel-timeSeriesResearch');
  const text = panelEl?.textContent || '';
  check('the time-series panel renders without disrupting the page', tsView.pageErrors.length === 0 && Boolean(panelEl), JSON.stringify(tsView.pageErrors));
  check('it sits in the timing view, not on a board', Boolean(panelEl?.closest('[data-dashboard-view="timing"]')));
  check('every tracked asset and both markets get a row',
    [...tracked, 'Crypto market', 'US stock market'].every(label => text.includes(label)), text.slice(0, 200));
  check('ARB, the newest always-tracked asset, is measured like the rest',
    Boolean(panelEl?.querySelector('[data-ts="ARB"]')) && /80% band for/.test(panelEl.querySelector('[data-ts="ARB"]').textContent));
  check('the panel states that only the band is a forecast, and of size only',
    text.includes('Only the 80% band is a forecast') && text.includes('never which way') && text.includes('no trade call'));
  check('no direction arrow or trade verb is rendered inside the panel',
    panelEl.querySelectorAll('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b/.test(text));
  check('a planted weekend effect is reported with its corrected p-value',
    /BTC[\s\S]*Move size varies by weekday: (Sat|Sun)/.test(text) && text.includes('adj. p'));
  check('series without the effect say so instead of inventing one', text.includes('No confirmed weekday effect on move size'));
  check('cycles are only claimed when they survive correction', text.includes('No cycle detected') && !text.includes('Candidate ~'));
  check('a missing series is reported, not silently dropped', text.includes('No archived daily bars for this series.'));
  const hypeRow = panelEl.querySelector('[data-ts="HYPE"]')?.textContent || '';
  check('an old archive is marked stale next to its last close', /stale · last close/.test(hypeRow), hypeRow.slice(0, 120));
  check('and a stale series gets no band: a k-step forecast dated to a closed session is not current',
    hypeRow.includes('80% band withheld') && !/80% band for/.test(hypeRow));
  check('the evidence line carries the measured verdicts, not adjectives',
    text.includes('beat the production volatility scale (QLIKE t=-5.36') && text.includes('no clear difference from the production scale (QLIKE t=1.01')
    && text.includes('no skill after costs (ARIMA net t=-1.72, structural net t=-0.70)'));
  check('a lower loss with an under-covering band is not reported as a plain win',
    /Crypto, 7 days: move size — GARCH with a weekday factor beat the production volatility scale \(QLIKE t=-2\.81[^)]*\), but its band under-covers/.test(text)
    && !/Crypto, 1 day: [^.]*under-covers/.test(text));
  check('percentiles read as English ordinals', !/\d(1|2|3)th percentile/.test(text.replace(/1[123]th/g, '')) && /\d+(st|nd|rd|th) percentile/.test(text));
  check('phones get labelled cells rather than a four-column grid',
    panelEl.querySelectorAll('.bh-cell[data-l="Trend"]').length >= 8);
  tsView.dom.window.close();

  const failedView = await render({ ...payload(), hierarchicalResearch: { status: 'shadow', actionable: false,
    timeSeries: { status: 'failed', actionable: false, error: 'boom' } } }, { settleMs: 1200 });
  const failedText = failedView.doc.getElementById('panel-timeSeriesResearch')?.textContent || '';
  check('a failed run renders as unavailable, inferring nothing', failedView.pageErrors.length === 0
    && failedText.includes('unavailable this run (failed)') && !failedText.includes('80% band'));
  failedView.dom.window.close();
}

// ============ per-asset model tournament: forward-tested, never a call ========
// The summary is the real output of scripts/model-tournament.py on the tracked
// panel (2026-09-23 seeding run), passed through the real payload loader.
console.log('\n== the model-tournament panel shows who is in force and what is being tested ==');
{
  const { loadTournamentHealth } = await import('./scripts/model-tournament-io.mjs');
  const summary = JSON.parse(readFileSync(new URL('./test-fixtures/model-tournament-summary.json', import.meta.url), 'utf8'));
  // One slot promoted, to see the promoted rendering; the rest as seeded.
  summary.assets.BTC['magnitude:1'] = { ...summary.assets.BTC['magnitude:1'], promoted: true,
    incumbentLabel: 'GARCH + weekday, calibrated', championSince: '2026-11-02T15:20:00Z' };
  const created = '2026-09-23T15:30:00Z';
  const query = async () => [{ created_at: created, summary_json: JSON.stringify(summary) }];
  const tournament = await loadTournamentHealth({}, Date.parse('2026-09-23T18:00:00Z'), query);
  const mtView = await render({ ...payload(), modelTournament: tournament }, { settleMs: 1200 });
  const el = mtView.doc.getElementById('panel-modelTournament');
  const text = el?.textContent || '';
  check('the tournament panel renders without disrupting the page', mtView.pageErrors.length === 0 && Boolean(el), JSON.stringify(mtView.pageErrors));
  check('it sits in the timing view', Boolean(el?.closest('[data-dashboard-view="timing"]')));
  check('every always-tracked asset and the pooled slot get a row',
    ['*', 'BTC', 'ETH', 'SOL', 'XLM', 'XRP', 'HYPE', 'HBAR', 'ARB'].every(sym => el.querySelector(`[data-mt="${sym}"]`)));
  check('the rule is stated: promotion only on forecasts logged before their outcomes, research only',
    text.includes('only on forecasts it logged before their outcomes existed') && text.includes('Research only; nothing here places a trade'));
  check('a promoted slot says so, with its date', /GARCH \+ weekday, calibrated promoted on forward evidence 2026-11-02/.test(el.querySelector('[data-mt="BTC"]').textContent));
  check('an unpromoted slot shows the current method and its challengers\' progress',
    /base rate \(no skill\) current method/.test(text) && /challengers? logging forecasts; leader .*% of the way to promotion/.test(text));
  check('forecasts render in plain units', /P\(up\) \d+%/.test(text) && /typical move ±\d/.test(text) && /likeliest cheapest firing \d\d:00 UTC/.test(text));
  check('each asset shows how its models weigh the inputs, and whether the weights held',
    /direction .*%/.test(el.querySelector('[data-mt="ETH"]').textContent) && /sign held across \d+ refits|no top weight held its sign/.test(text));
  check('no direction arrow or trade verb inside the panel',
    el.querySelectorAll('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b/.test(text));
  check('only the promoted slot is actionable', tournament.assets.BTC['magnitude:1'].actionable === true
    && tournament.assets.ETH['direction:1'].actionable === false && tournament.actionable === true);
  check('a summary from before the call readout renders none (no empty line, no NaN)',
    !el.querySelector('[data-mt-calls]') && !/NaN|undefined/.test(text));
  mtView.dom.window.close();

  // The forward-call readout (2026-10-06): shown for a direction leader, next
  // to the up-rate, and stated as a readout that never decides a promotion.
  const withCalls = JSON.parse(JSON.stringify(tournament));
  const eth1 = withCalls.assets.ETH['direction:1'];
  eth1.challengers = (eth1.challengers && eth1.challengers.length ? eth1.challengers : [{ model: 'm', label: 'boosted trees', eValue: 1.1, threshold: 33, forwardN: 12 }]);
  eth1.challengers[0] = { ...eth1.challengers[0], calls: { n: 12, upRate: 0.4167, callsUp: 0.5, precision: 0.5, npv: 0.6667, sensitivity: 0.6, specificity: 0.5714, informedness: 0.1714 } };
  withCalls.assets.ETH['magnitude:1'].challengers = (withCalls.assets.ETH['magnitude:1'].challengers || []).map(c => ({ ...c, calls: { n: 5, precision: 1 } }));
  const cView = await render({ ...payload(), modelTournament: withCalls }, { settleMs: 1200 });
  const cEl = cView.doc.getElementById('panel-modelTournament');
  const ethText = cEl?.querySelector('[data-mt="ETH"]')?.textContent || '';
  check('a direction leader\'s forward calls read as precision vs up days, NPV, sensitivity, specificity, informedness',
    cView.pageErrors.length === 0 && ethText.includes('leader’s forward calls (12): precision 50% vs 42% up days · NPV 67% · sensitivity 60% · specificity 57% · informedness +0.17'), ethText.slice(0, 400));
  check('only direction slots carry it', cEl.querySelector('[data-mt="ETH"]').querySelectorAll('[data-mt-calls]').length === 1);
  check('the panel says the readout never decides a promotion', /They never decide a promotion/.test(cEl.textContent));
  cView.dom.window.close();

  // Widened to 40 coins and 40 stocks: a promoted stock shows in sessions,
  // with no buying-time slot, under a line naming what else was promoted.
  const base = summary.assets.BTC;
  const stockSlot = k => ({ ...base[k.replace(':5', ':7')], incumbentLabel: 'base rate (no skill)', promoted: false });
  const wide = { ...tournament, universe: { crypto: 40, stock: 40 }, promotedElsewhere: ['NVDA'],
    classes: { NVDA: 'stock', '*stock': 'stock' },
    assets: { ...tournament.assets,
      NVDA: { 'direction:1': { ...stockSlot('direction:1'), promoted: true, actionable: true, incumbentLabel: 'logistic on momentum (light shrinkage)' },
              'direction:5': stockSlot('direction:5'), 'magnitude:1': stockSlot('magnitude:1'), 'magnitude:5': stockSlot('magnitude:5') },
      '*stock': { 'direction:1': stockSlot('direction:1'), 'direction:5': stockSlot('direction:5'), 'magnitude:1': stockSlot('magnitude:1'), 'magnitude:5': stockSlot('magnitude:5') } } };
  const wideView = await render({ ...payload(), modelTournament: wide }, { settleMs: 1200 });
  const wEl = wideView.doc.getElementById('panel-modelTournament');
  const nv = wEl?.querySelector('[data-mt="NVDA"]')?.textContent || '';
  check('a promoted stock renders in trading sessions, with no buying-time slot', wideView.pageErrors.length === 0
    && /1 session: logistic on momentum \(light shrinkage\) promoted/.test(nv) && /5 sessions:/.test(nv) && nv.includes('not applicable'), nv.slice(0, 300));
  check('pools are labelled by class and come first', /All crypto/.test(wEl.querySelector('[data-mt="*"]')?.textContent || '')
    && /All stocks/.test(wEl.querySelector('[data-mt="*stock"]')?.textContent || '')
    && wEl.querySelectorAll('[data-mt]')[0].getAttribute('data-mt') === '*');
  check('the panel says how wide the tournament is and names what else was promoted',
    /40 coins and 40 stocks/.test(wEl.textContent) && /promoted model \(NVDA\)/.test(wEl.textContent));
  wideView.dom.window.close();

  const firstView = await render({ ...payload(), modelTournament: { status: 'awaiting-first-run', actionable: false } }, { settleMs: 1200 });
  const firstText = firstView.doc.getElementById('panel-modelTournament')?.textContent || '';
  check('before the first run the panel says the current methods stand', firstView.pageErrors.length === 0
    && firstText.includes('has not published a run yet (awaiting-first-run)') && firstText.includes('current methods stand'));
  firstView.dom.window.close();
}

// ============ big-move watch: size, never direction ============================
// The summary is the real output of scripts/big-move-watch.py on the archive
// (2026-09-23), as the payload loader returns it.
console.log('\n== the big-move watch lists the likeliest movers and says direction is unknown ==');
{
  const summary = JSON.parse(readFileSync(new URL('./test-fixtures/big-move-watch-summary.json', import.meta.url), 'utf8'));
  const view = await render({ ...payload(), bigMoveWatch: { ...summary, status: 'live', ageHours: 3 } }, { settleMs: 1200 });
  const el = view.doc.getElementById('panel-bigMoveWatch');
  const text = el?.textContent || '';
  check('the watch renders without disrupting the page', view.pageErrors.length === 0 && Boolean(el), JSON.stringify(view.pageErrors));
  check('it sits with the watchlists, open', Boolean(el?.closest('[data-dashboard-view="watchlists"]')) && el.open === true);
  check('every watched coin gets a row with its chance of a 12%+ move',
    summary.watch.every(w => el.querySelector(`[data-bmw="${w.symbol}"]`)) && /\d+%/.test(el.querySelector('[data-bmw]').textContent));
  check('it states size, not direction, and that it is not advice',
    text.includes('either way') && text.includes('Size, not direction') && text.includes('not financial advice'));
  check('no direction arrow or trade verb inside the panel',
    el.querySelectorAll('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b/.test(text));
  check('a missing value renders as a dash, not NaN', !/NaN|undefined/.test(text));
  check('before any day is scored, the live record says it starts with this list', text.includes('starts with this list'));
  view.dom.window.close();
  const scored = await render({ ...payload(), bigMoveWatch: { ...summary, status: 'live', live: { days: 12, hitRate: 0.41, baseRate: 0.09, t: 4.2 }, recall: 0.22 } }, { settleMs: 1200 });
  const st = scored.doc.getElementById('panel-bigMoveWatch')?.textContent || '';
  check('once scored, it reports its hit rate against all coins and its recall',
    /41% of watched coins moved 12%\+ within two days, against 9% of all coins/.test(st) && /22% of all 12%\+ movers/.test(st));
  scored.dom.window.close();
  const first = await render({ ...payload(), bigMoveWatch: { status: 'awaiting-first-run' } }, { settleMs: 1200 });
  check('before the first run it says so', (first.doc.getElementById('panel-bigMoveWatch')?.textContent || '').includes('has not published a list yet'));
  first.dom.window.close();
}

// ============ decoupling watch: a coin pulling away from the market ==========
// Shaped as scripts/decoupling-watch-io.mjs's loader returns it. HBAR's row
// carries its real 2026-09-28 setup, read at the 08:00 UTC close (the 07:00
// bar), as the production rule computes it from Binance spot bars.
console.log('\n== the decoupling watch lists coins breaking away from the market and says direction is unknown ==');
{
  const hourIso = (h) => new Date(Math.floor((NOW - h * 3600000) / 3600000) * 3600000).toISOString();
  const recent = [
    { symbol: 'HBAR', cast_at: hourIso(3), side: 1, close: 0.09684, volume_ratio: 3.48, rel_volume: 2.22, excess_z: 3.31, excess_pct: 5.12, market_pct: -4.88,
      oi_change_pct: 10.3, notified: 1, outcome_excess_pct: null, big: null, base_rate: null },
    { symbol: 'FIL', cast_at: hourIso(30), side: -1, close: 1.62, volume_ratio: 4.1, rel_volume: 3.6, excess_z: -2.3, excess_pct: -6.2, market_pct: 0.4,
      oi_change_pct: null, notified: 0, outcome_excess_pct: -7.9, big: 1, base_rate: 0.03 },
    { symbol: 'ALGO', cast_at: hourIso(50), side: 1, close: 0.21, volume_ratio: 3.2, rel_volume: 2.4, excess_z: 2.1, excess_pct: 4.4, market_pct: -1.1,
      oi_change_pct: 2.5, notified: 0, outcome_excess_pct: 1.2, big: 0, base_rate: 0.02 }
  ];
  const { DW_EVIDENCE } = await import('./scripts/decoupling-watch.mjs');
  const none = { scored: 0, days: 0, hitRate: null, baseRate: null, t: null };
  const live = { status: 'live', lastRunAt: iso(20 * 60000), evaluated: 40, universe: 40, recent,
    live: { ahead: none, behind: none }, evidence: JSON.parse(JSON.stringify(DW_EVIDENCE)), notifying: true,
    statusNote: 'held in both years at discovery; no live setups scored yet' };
  const view = await render({ ...payload(), decouplingWatch: live }, { settleMs: 1200 });
  const el = view.doc.getElementById('panel-decouplingWatch');
  const text = el?.textContent || '';
  check('the decoupling watch renders without disrupting the page', view.pageErrors.length === 0 && Boolean(el), JSON.stringify(view.pageErrors));
  check('it sits with the watchlists, open when there are rows',
    Boolean(el?.closest('[data-dashboard-view="watchlists"]')) && el.open === true);
  check('the last run and each setup say how long ago they happened, from the bar close',
    /last run within the hour/.test(text) && /^[23]h ago$/.test(el.querySelector('[data-dcw="HBAR"] [data-l="Seen"]')?.textContent || ''),
    el?.querySelector('[data-dcw="HBAR"] [data-l="Seen"]')?.textContent);
  check('every recent setup gets a row with its side, move against the market and volume',
    recent.every(r => el.querySelector(`[data-dcw="${r.symbol}"]`))
    && /pulling ahead/.test(el.querySelector('[data-dcw="HBAR"]').textContent)
    && /falling behind/.test(el.querySelector('[data-dcw="FIL"]').textContent)
    && /\+5\.1%/.test(el.querySelector('[data-dcw="HBAR"]').textContent) && /3\.5\u00d7 \(2\.2\u00d7 typical coin\)/.test(el.querySelector('[data-dcw="HBAR"]').textContent),
    el?.querySelector('[data-dcw="HBAR"]')?.textContent);
  check('a scored row shows what happened, an unscored one says when it will be scored',
    /moved -7\.9% vs market/.test(el.querySelector('[data-dcw="FIL"]').textContent)
    && /no big move \(\+1\.2%\)/.test(el.querySelector('[data-dcw="ALGO"]').textContent)
    && /scored 24h after/.test(el.querySelector('[data-dcw="HBAR"]').textContent));
  check('a coin the open-interest sampler does not watch shows n/a, never NaN',
    /n\/a/.test(el.querySelector('[data-dcw="FIL"]').textContent) && !/NaN|undefined|null/.test(text));
  check('it states size, not direction, and that it is not advice',
    text.includes('not a direction') && text.includes('Which way the move goes is not predictable') && text.includes('not financial advice'));
  check('it quotes each side against the same hours, from the payload\'s evidence',
    /18-20% of coins pulling ahead then moved 5% or more further from the market within a day, against 4-6% of all of them over the same hours/.test(text)
    && /For coins falling behind it was 8-10% against 3-4%/.test(text) && /never sent to your phone/.test(text), text.slice(0, 900));
  check('no direction arrow or trade verb inside the panel',
    el.querySelectorAll('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b/.test(text));
  check('no em dash in the copy', !text.includes('\u2014'));
  check('before any setup is scored, one line says how setups will be scored, and another that alerts are on',
    /Live record: none scored yet\. Each setup is scored 24 hours after it appears, against every coin over the same hours\./.test(text)
    && /Phone alerts are on for coins pulling ahead\./.test(text) && !/held in both years at discovery/.test(text), text.slice(-400));
  view.dom.window.close();

  const scored = await render({ ...payload(), decouplingWatch: { ...live,
    live: { ahead: { scored: 34, days: 12, hitRate: 0.18, baseRate: 0.03, t: 3.1 }, behind: { scored: 1, days: 1, hitRate: 0, baseRate: 0.04, t: null } } } }, { settleMs: 1200 });
  const st = scored.doc.getElementById('panel-decouplingWatch')?.textContent || '';
  check('once scored, each side reports its hit rate against the same-hours base rate',
    /Pulling ahead, live: 18% moved 5% or more further from the market within a day, against 3% of all the coins over the same hours \(34 setups, t=3\.10\)/.test(st)
    && /Falling behind, live: 0% moved .* against 4% .* \(1 setup\)/.test(st), st.slice(-500));
  scored.dom.window.close();

  const paused = await render({ ...payload(), decouplingWatch: { ...live, notifying: false,
    statusNote: 'live record trails the same-window base rate (t = -2.31 over 34 setups)' } }, { settleMs: 1200 });
  check('a demoted watch says its phone alerts are paused, and why',
    /Phone alerts are paused: live record trails the same-window base rate \(t = -2\.31 over 34 setups\)\./.test(paused.doc.getElementById('panel-decouplingWatch')?.textContent || ''));
  paused.dom.window.close();

  const quiet = await render({ ...payload(), decouplingWatch: { ...live, recent: [] } }, { settleMs: 1200 });
  const qEl = quiet.doc.getElementById('panel-decouplingWatch');
  check('with no recent setups it says so and stays closed',
    Boolean(qEl) && qEl.open === false && (qEl.textContent || '').includes('No large coin has pulled away from the market in the last 72 hours'));
  quiet.dom.window.close();

  const stale = await render({ ...payload(), decouplingWatch: { ...live, status: 'stale', lastRunAt: iso(9 * 3600000) } }, { settleMs: 1200 });
  check('a stale watch is marked stale', /stale/.test(stale.doc.getElementById('panel-decouplingWatch')?.textContent || ''));
  stale.dom.window.close();

  const bmw = JSON.parse(readFileSync(new URL('./test-fixtures/big-move-watch-summary.json', import.meta.url), 'utf8'));
  const both = await render({ ...payload(), bigMoveWatch: { ...bmw, status: 'live', ageHours: 3 }, decouplingWatch: live }, { settleMs: 1200 });
  const bEl = both.doc.getElementById('panel-bigMoveWatch'), dEl = both.doc.getElementById('panel-decouplingWatch');
  check('it follows the big-move watch, the other size-not-direction list',
    Boolean(bEl && dEl) && Boolean(bEl.compareDocumentPosition(dEl) & 4));
  both.dom.window.close();

  for (const status of ['awaiting-first-run', 'unavailable']) {
    const none = await render({ ...payload(), decouplingWatch: { status } }, { settleMs: 1200 });
    check(`before the first run (${status}) the panel stays away and the page is fine`,
      none.pageErrors.length === 0 && !none.doc.getElementById('panel-decouplingWatch'));
    none.dom.window.close();
  }
}

// ============ coin rotation on paper (2026-09-28) =============================
console.log('\n== the paper coin rotation shows each horizon\'s live record against its replay, and what it holds ==');
{
  const { ROT_EVIDENCE } = await import('./scripts/coin-rotation-io.mjs');
  const ev = JSON.parse(JSON.stringify(ROT_EVIDENCE));
  ev[2]['2021-23'] = { netPerCohort: 0.0019, netPerYear: 0.35, t: 4.1 }; ev[2]['2024-26'] = { netPerCohort: -0.0005, netPerYear: -0.09, t: -0.8 };
  ev[40]['2021-23'] = { netPerCohort: 0.017, netPerYear: 0.15, t: 2.2 }; ev[40]['2024-26'] = { netPerCohort: 0.002, netPerYear: 0.016, t: 0.4 };
  const cur = (k) => ({ formedOn: '2026-09-28', maturesOn: k === 2 ? '2026-09-30' : '2026-11-07', universeN: 100, nLaggards: 51, nLeaders: 49,
    laggards: [['ONDO', -0.121], ['SEI', -0.08], ['AAVE', -0.05], ['TIA', -0.04], ['OP', -0.03]], leaders: [['HBAR', 0.28], ['ALGO', 0.1], ['XLM', 0.06], ['LINK', 0.05], ['SUI', 0.04]] });
  const live = { status: 'live', lastRunAt: iso(15 * 60000), evidence: ev, horizons: {
    2: { record: { horizon: 2, cohorts: 0, periods: 0, since: null, netPerCohort: null, netPerYear: null, t: null }, open: 1, current: cur(2), state: 'not' },
    40: { record: { horizon: 40, cohorts: 0, periods: 0, since: null, netPerCohort: null, netPerYear: null, t: null }, open: 1, current: cur(40), state: 'not' } } };
  const view = await render({ ...payload(), coinRotation: live }, { settleMs: 1200 });
  const el = view.doc.getElementById('panel-coinRotation');
  const text = el?.textContent || '';
  check('the rotation renders in the Research view without disrupting the page',
    view.pageErrors.length === 0 && Boolean(el?.closest('[data-dashboard-view="research"]')), JSON.stringify(view.pageErrors));
  check('one row per horizon with its replay record from the evidence',
    /\+35\.0% a year \(t 4\.10\)/.test(el.querySelector('[data-cr="2"]')?.textContent || '') && /-9\.0% a year/.test(el.querySelector('[data-cr="2"]')?.textContent || '')
    && /\+15\.0% a year/.test(el.querySelector('[data-cr="40"]')?.textContent || ''), el?.querySelector('[data-cr="2"]')?.textContent);
  check('before any round is scored it says so, with the open rounds', /none scored yet \(1 open\)/.test(el.querySelector('[data-cr="2"]')?.textContent || ''));
  check('it names what the latest round holds and sells, with their moves against the market',
    /ONDO -12\.1%/.test(text) && /HBAR \+28\.0%/.test(text) && /51 in all, to 2026-09-30/.test(text), text.slice(0, 300));
  check('it says paper, the costs, the history, and not advice; no em dash',
    /On paper only/.test(text) && /after 0\.2% costs/.test(text) && /only sees coins still listed today/.test(text) && /not financial advice/.test(text) && !text.includes('\u2014'));
  view.dom.window.close();
  const scored = await render({ ...payload(), coinRotation: { ...live, horizons: { ...live.horizons,
    2: { ...live.horizons[2], record: { horizon: 2, cohorts: 130, periods: 65, since: '2026-09-28', netPerCohort: 0.0021, netPerYear: 0.383, t: 2.4 }, state: 'paying' } } } }, { settleMs: 1200 });
  const st = scored.doc.getElementById('panel-coinRotation')?.querySelector('[data-cr="2"]')?.textContent || '';
  check('once scored: net a round, a year, the count, t, and whether it is clearing its costs',
    /\+0\.21% a round, about \+38\.3% a year \(130 rounds since 2026-09-28, t 2\.40\)/.test(st) && /clearing its costs/.test(st), st);
  scored.dom.window.close();
  const none = await render({ ...payload(), coinRotation: { status: 'awaiting-first-run' } }, { settleMs: 1200 });
  check('before the first run the panel stays away', none.pageErrors.length === 0 && !none.doc.getElementById('panel-coinRotation'));
  none.dom.window.close();
}

// ============ sell pressure and profit growers (2026-09-26) ==================
console.log('\n== sell pressure: per-coin exhaustion, your coins, and the market as context ==');
{
  const exhaustion = {
    status: 'live', at: iso(20 * 60000).slice(0, 13) + ':00:00.000Z', createdAt: iso(10 * 60000), ageHours: 0.2,
    gauge: { scanned: 479, indexCoins: 472, breadth: 0.044, prints24h: 40, aggVolumeZ: -0.24, marketRun72Z: 1.61, marketRet24Pct: 2.7,
      state: 'normal', headline: 'Ordinary conditions.', detail: '4.4% of 479 coins printed exhaustion in the last 24 hours (a typical day is 3.1%).' },
    reference: { median: 0.031, p90: 0.089, p97: 0.157 },
    prints: [
      { symbol: 'QNT', at: iso(60 * 60000), close: 110.7, barPct: 4.3, volZ: 3.07, tier: 'thin', configs: ['exhaustion_calibrated'], moveSincePct: -0.6 },
      { symbol: 'SPELL', at: iso(2 * 3600000), close: 0.0001164, barPct: 4.96, volZ: 4.03, tier: 'thin', configs: ['exhaustion20', 'exhaustion_calibrated'], moveSincePct: -1.6 }
    ],
    watch: [
      { symbol: 'BTC', price: 84034, barPct: 0.1, volZ: -0.97, tier: 'major', onVenue: true, lastPrint: null },
      { symbol: 'ARB', price: 0.2283, barPct: 1.3, volZ: -0.02, tier: 'major', onVenue: true, lastPrint: null },
      { symbol: 'HBAR', price: 0.094, barPct: 0.8, volZ: 0.04, tier: 'mid', onVenue: true, lastPrint: null },
      { symbol: 'WLFI', price: 0.059, barPct: 3.1, volZ: 3.4, tier: 'mid', onVenue: true, lastPrint: { at: iso(3 * 3600000) }, moveSinceLastPrintPct: -2.4 },
      { symbol: 'NEWC', price: 1.2, tier: null, volZ: null, onVenue: true, lastPrint: null },
      { symbol: 'HYPE', onVenue: false }
    ],
    configs: [
      { id: 'exhaustion20', label: 'Volume exhaustion', notifying: true, casts: 116, excessPct: 4.94, excessT: 2.64, days: 21 },
      { id: 'exhaustion_calibrated', label: 'Volume exhaustion (per-coin)', notifying: true, casts: 0, excessPct: null, days: 0 }
    ],
    evidence: { period: 'Jan 2024 to Sep 2026, 478 Binance pairs, hourly', byTier: { thin: { excess24: -5.32 }, mid: { excess24: -2.82 }, major: { excess24: -0.27 } },
      bothRules: { excess24: -4.62, fellShare24: 0.76 }, market: { surgeInRally72: 2.74, surgeInRally168: 4.83 } },
    stocks: { note: 'On US stocks, no version of this signal held up in both halves of ten years of daily data (the best was about -0.8% against the market over 10 days), so there are no stock sell warnings.' }
  };
  const view = await render({ ...payload(), exhaustion }, { settleMs: 1200 });
  const sec = view.doc.querySelector('[data-dashboard-view="sell"]');
  const text = sec?.textContent || '';
  const rowText = (sym) => view.doc.querySelector(`[data-exh="${sym}"]`)?.textContent || '';
  check('the sell-pressure view renders without disrupting the page', view.pageErrors.length === 0 && Boolean(sec), JSON.stringify(view.pageErrors));
  check('it has its own tab', Boolean(view.doc.querySelector('[data-view-link="sell"]')));
  check('a large coin never gets a sell warning, and says why', /Large coin: volume surges here have tended to continue/.test(rowText('BTC')));
  check('a smaller coin that printed shows when, and what happened since', /Exhaustion 3h ago/.test(rowText('WLFI')) && /-2\.4% since/.test(rowText('WLFI')));
  check('a quiet smaller coin reads quiet', /Quiet/.test(rowText('HBAR')));
  check('a reading that rounds to zero never shows as minus zero', /0\.0σ/.test(rowText('ARB')) && !/-0\.0σ/.test(rowText('ARB')), rowText('ARB'));
  check('breadth is shown to the same decimal as the sentence beside it', /4\.4%/.test(view.doc.getElementById('panel-exhMarket')?.textContent || ''));
  check('coins without history or off the venue say so', /Not enough trading history/.test(rowText('NEWC')) && /Not on Binance spot/.test(rowText('HYPE')));
  check('the market panel is context, never a sell signal', /never a sell signal/.test(text) && /more upside/.test(text));
  check('path-risk wording names mark price and modeled reference without claiming ordering',
    /mark price.*modeled entry/.test(text) && /five minutes after the signal hour closed/.test(text)
    && /any-time excursion frequencies/.test(text) && !/upside often comes first|above the alert price/.test(text));
  check('major-coin banner stays non-directional', /no reliable weakness signal was established/.test(text));
  check('recent prints say when both rules fired', /both rules/.test(view.doc.getElementById('panel-exhPrints')?.textContent || ''));
  check('the live record reads in plain words', /coins then trailed the market by 4\.94% over 24h, averaged by day with one coin counted at most 20%/.test(text) && /live record still collecting/.test(text));
  check('stocks are stated as tested and not signalled', /no stock sell warnings/.test(text));
  check('no NaN, undefined or em dash in the view', !/NaN|undefined|—/.test(text), (text.match(/.{0,30}(NaN|undefined|—).{0,30}/) || [])[0]);
  view.dom.window.close();
  const first = await render({ ...payload(), exhaustion: { status: 'awaiting-first-run', evidence: exhaustion.evidence } }, { settleMs: 1200 });
  check('before the first scan it says so', first.pageErrors.length === 0 && /first scan has not landed yet/.test(first.doc.querySelector('[data-dashboard-view="sell"]')?.textContent || ''));
  first.dom.window.close();
}

console.log('\n== profit growers: small and mid caps, from SEC filings ==');
{
  const pgRow = (list, rank, symbol, extra = {}) => ({ list, rank, symbol, name: `${symbol} Holdings Inc. Common Stock`, sector: 'Technology', price: 20,
    mcap: list === 'small' ? 9e8 : 4e9, ttm_ni: 5.5e7, ni_growth: 0.42, rev_growth: 0.31, oi_growth: 0.55, yoy_up: 4, profitable_quarters: 4, pe: 16.4,
    why: 'operating profit +55% on revenue +31%', ...extra });
  const profitGrowth = {
    status: 'live', asOf: '2026-09-26',
    lists: { small: [pgRow('small', 1, 'AAAA'), pgRow('small', 2, 'BBBB', { oi_growth: 327.8, ni_growth: null, pe: null })],
      mid: [pgRow('mid', 1, 'CCCC'), pgRow('mid', 2, 'TURN', { prev_ni: -4e6, ttm_ni: 5e7, ni_growth: 13.5, oi_prev: -1e6, oi_ttm: 3e7, oi_growth: 31 })] },
    live: {},
    evidence: { period: 'Apr 2017 to Jul 2026, 37 quarters', small: { perQuarterPct: 1.72, recentPerQuarterPct: 2.97 }, mid: { perQuarterPct: 1.99, recentPerQuarterPct: 2.66 },
      caveats: ['Only companies still listed today have prices.', 'Prices exclude dividends.', 'The ranking was picked from six candidates.'] }
  };
  const base = payload();
  base.stocks.breakout[0].profit = { ttmNi: 7.2e10, prevNi: 2.9e10, niGrowth: 1.45, revGrowth: 0.94, grower: true, latestQuarterEnd: '2026-07-27' };
  base.stocks.breakout[1].profit = { ttmNi: 3e8, prevNi: -1e8, niGrowth: 4, revGrowth: 0.3, grower: false, latestQuarterEnd: '2026-06-30' };
  const view = await render({ ...base, profitGrowth }, { settleMs: 1200 });
  const sec = view.doc.querySelector('[data-dashboard-view="profits"]');
  const text = sec?.textContent || '';
  check('the profit-grower view renders without disrupting the page', view.pageErrors.length === 0 && Boolean(sec), JSON.stringify(view.pageErrors));
  check('it has its own tab', Boolean(view.doc.querySelector('[data-view-link="profits"]')));
  check('both size lists render their companies', Boolean(view.doc.querySelector('#panel-profitSmall [data-pg="AAAA"]')) && Boolean(view.doc.querySelector('#panel-profitMid [data-pg="CCCC"]')));
  check('growth off a tiny base reads as a bound, not thousands of percent', /over \+500%/.test(view.doc.querySelector('[data-pg="BBBB"]')?.textContent || ''));
  const turn = view.doc.querySelector('[data-pg="TURN"]')?.textContent || '';
  check('growth off a loss reads as turned positive, never a percentage', /turned positive/.test(turn) && !/\+1350%|over \+500%/.test(turn), turn);
  check('names are shortened and the reason is shown', /AAAA Holdings Inc\./.test(text) && !/Common Stock/.test(text) && /operating profit \+55% on revenue \+31%/.test(text));
  check('the evidence and its caveats are on the page', /moderate evidence, not a guarantee/.test(text) && /Prices exclude dividends/.test(text));
  check('missing values read n/a, never NaN', !/NaN|undefined|—/.test(text));
  const nvda = view.doc.querySelector('tr[data-symbol="NVDA"] .profit-note');
  check('an equity row on the live screens carries its profit facts', Boolean(nvda) && /Profitable, \$72\.0B net over 4 quarters/.test(nvda?.textContent || '') && /profit grower/.test(nvda?.textContent || ''), nvda?.textContent);
  const sofi = view.doc.querySelector('tr[data-symbol="SOFI"] .profit-note')?.textContent || '';
  check('a company that just turned profitable says so instead of a growth rate', /turned profitable this year/.test(sofi) && !/on the year before/.test(sofi), sofi);
  view.dom.window.close();
}

[withheld, proven, ui, clocks, stale].forEach((r) => r.dom.window.close());

// ============ low-cap watch: volume, never direction; the spike list is gated ==
// The summary is the real output of scripts/lowcap-watch.py (2026-10-12 close),
// as lowcap-watch-io.mjs's loader returns it.
console.log('\n== the low-cap watch lists likely volume surges, the coins to avoid, and keeps the spike list gated ==');
{
  const summary = JSON.parse(readFileSync(new URL('./test-fixtures/lowcap-watch-summary.json', import.meta.url), 'utf8'));
  const live = { ...summary, status: 'live', ageHours: 4, lastRunAt: summary.runAt };
  const view = await render({ ...payload(), lowcapWatch: live }, { settleMs: 1200 });
  const el = view.doc.getElementById('panel-lowcapWatch');
  const text = el?.textContent || '';
  check('the low-cap watch renders without disrupting the page', view.pageErrors.length === 0 && Boolean(el), JSON.stringify(view.pageErrors));
  check('it sits with the watchlists, open', Boolean(el?.closest('[data-dashboard-view="watchlists"]')) && el.open === true);
  check('every listed coin gets a row, in rank order',
    summary.inflowWatch.list.every((w) => el.querySelector(`[data-lcw="${w.symbol}"]`))
    && [...el.querySelectorAll('[data-lcw]')].map((r) => r.getAttribute('data-lcw')).join() === summary.inflowWatch.list.map((w) => w.symbol).join());
  check('it states volume, not direction, and that it is not advice',
    text.includes('Volume, not direction') && text.includes('Whether the price follows is not forecast') && text.includes('not financial advice'));
  check('the quoted rates come from the evidence block',
    text.includes(`${Math.round(summary.evidence.inflow.top10Rate * 100)}% of the time against ${Math.round(summary.evidence.inflow.baseRate * 100)}% of all low caps`));
  check('no direction arrow or trade verb inside the panel',
    el.querySelectorAll('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b/.test(text));
  check('a missing value renders as n/a, not NaN', !/NaN|undefined|null/.test(text));
  check('every coin to avoid is listed with its reason',
    summary.avoid.every((a) => el.querySelector(`[data-lca="${a.symbol}"]`)) && text.includes('monitoring tag'));
  check('while the spike ranking is logged only, no spike row renders and the panel says why',
    !el.querySelector('[data-lcs]') && text.includes('Not shown: which low caps will double'));
  check('before any day is scored, the live record says it starts with this list', text.includes('starts with this list'));
  view.dom.window.close();

  const spikeList = summary.inflowWatch.list.slice(0, 3).map((r, i) => ({ ...r, rank: i + 1 }));
  const gated = await render({ ...payload(), lowcapWatch: { ...live, spike: { status: 'live', gate: summary.spike.gate, list: spikeList } } }, { settleMs: 1200 });
  const gEl = gated.doc.getElementById('panel-lowcapWatch');
  check('once its gate is live, the spike list IS published', gated.pageErrors.length === 0 && gEl.querySelectorAll('[data-lcs]').length === 3
    && !(gEl.textContent || '').includes('Not shown: which low caps will double'));
  gated.dom.window.close();

  const smuggled = await render({ ...payload(), lowcapWatch: { ...live, spike: { status: 'shadow', gate: summary.spike.gate, list: spikeList } } }, { settleMs: 1200 });
  check('a shadow spike list that arrives anyway is still refused',
    smuggled.pageErrors.length === 0 && !smuggled.doc.getElementById('panel-lowcapWatch').querySelector('[data-lcs]'));
  smuggled.dom.window.close();

  const scored = await render({ ...payload(), lowcapWatch: { ...live, live: { inflow: { cohorts: 45, top10: 0.21, base: 0.09, t: 3.1 }, spike: { cohorts: 12 } } } }, { settleMs: 1200 });
  const sText = scored.doc.getElementById('panel-lowcapWatch')?.textContent || '';
  check('once scored, it reports the live record against the same days',
    /the top 10 saw their volume triple 21% of the time, against 9% of all the low caps on the same days \(45 days, t=3\.10\)/.test(sText)
    && sText.includes('Scored so far: 12 days'));
  scored.dom.window.close();

  const demoted = await render({ ...payload(), lowcapWatch: { ...live, inflowWatch: { status: 'demoted', list: summary.inflowWatch.list } } }, { settleMs: 1200 });
  const dEl = demoted.doc.getElementById('panel-lowcapWatch');
  check('a demoted watch shows no list, even one that arrives anyway, and says it is paused', !dEl.querySelector('[data-lcw]') && (dEl.textContent || '').includes('paused'));
  demoted.dom.window.close();

  const stale = await render({ ...payload(), lowcapWatch: { ...live, status: 'stale' } }, { settleMs: 1200 });
  check('a stale watch is marked stale', /stale/.test(stale.doc.getElementById('panel-lowcapWatch')?.textContent || ''));
  stale.dom.window.close();

  const first = await render({ ...payload(), lowcapWatch: { status: 'awaiting-first-run' } }, { settleMs: 1200 });
  check('before the first run it says so', (first.doc.getElementById('panel-lowcapWatch')?.textContent || '').includes('has not published a list yet'));
  first.dom.window.close();

  const none = await render({ ...payload(), lowcapWatch: { status: 'unavailable' } }, { settleMs: 1200 });
  check('an unavailable watch adds nothing and breaks nothing', none.pageErrors.length === 0 && !none.doc.getElementById('panel-lowcapWatch'));
  none.dom.window.close();
}

{
  const periods=[1,3,7].map(days=>({history:{days,hour:19,n:620,utc:30,gain:0.91,events:100,ev:-.2,base:-.4,stress:-.4},
    live:{count:60,low:-2,high:3,n:90,both:20,stats:{through:'2026-12-17',events:50,separate:32,margin:1,baseN:365,ev:-.4,base:-.2,hit:40}}}));
  const closeStudy={version:1,day:'2026-12-20',assets:[
    {symbol:'BTC',market:'Binance spot',close:40000,position:15,periods},
    {symbol:'HYPE',market:'Binance perpetual',position:null,periods:periods.map(p=>({history:{days:p.history.days,hour:null}}))}
  ]};
  const v=await render({...payload(),closeStudy},{settleMs:1200,hash:'#panel-closeStudy'});
  const el=v.doc.getElementById('panel-closeStudy');
  check('close comparison opens in Timing', v.pageErrors.length===0 && el?.open && !!el.closest('[data-dashboard-view="timing"]'));
  check('ranges and delayed returns include joint hits, period and failed candidate',
    el?.querySelectorAll('article').length===3 && ['20 of 90','-0.40%','19:00 UTC · did not pass','32 non-overlapping'].every(s=>el.textContent.includes(s)));
  const select=v.doc.getElementById('close-coin');
  if(select){select.value='HYPE';select.dispatchEvent(new v.dom.window.Event('change',{bubbles:true}));}
  const detail=v.doc.getElementById('close-detail')?.textContent || '';
  check('short-history futures show neither a fabricated comparison nor spot returns', detail.includes('Not tested') && detail.includes('Price study only') && !detail.includes('-0.40%'));
  v.dom.window.close();
}

// ============ range context: a description of the week, never a call ========
// Values are the 2026-11-30 CoinMarketCap readout (Codex's cross-exchange
// report) with planted failure cases: an unavailable row carrying stray numbers,
// a stale row, a stale and an unavailable provider, a hostile source string.
console.log('\n== the range-context panel describes the week without calling a direction ==');
{
  const live = (o) => ({ asOf: '2026-11-30T13:51:28.873Z', historySource: 'coingecko-daily', nearCutoffs: [], vote: null, ...o });
  const asset = (symbol, state, closeVolPercentile, rangeRatio, volumeRatio, liveInput, extra = {}) => ({
    symbol, state, asOf: '2026-11-29', closeVolPercentile, rangeRatio, volumeRatio, status: 'available', live: liveInput, ...extra });
  const rangeContext = {
    version: 1, asOf: '2026-11-30T13:53:06.023Z',
    assets: [
      asset('BTC', 'Choppy', 17.7, 1.54, 0.97, live({ change7d: -2.91, obvSlope: 0.12 })),
      asset('ETH', 'Choppy', 6.7, 1.28, 0.89, live({ change7d: -3.74, obvSlope: -0.55, nearCutoffs: ['OBV slope'], vote: -1 })),
      asset('SOL', 'Choppy', 24.4, 1.375, 0.89, live({ change7d: -1.48, obvSlope: 1.2, vote: 1 })),
      asset('XRP', 'Choppy', 7.3, 1.45, 0.85, live({ change7d: 0.12, obvSlope: 0.04 })),
      asset('XLM', 'Wide', 32.6, 1.25, 0.78, live({ change7d: -4.2, obvSlope: -0.05 }), { status: 'stale', asOf: '2026-11-28' }),
      asset('HYPE', 'Wide', 36.2, 1.43, 0.84, live({ change7d: 1.75, obvSlope: 0.9, vote: 1, historySource: '<img src=x onerror=alert(1)>' })),
      asset('HBAR', 'Wide', 99.4, 9.87, 6.54, null, { status: 'unavailable' }),
      asset('ARB', 'Normal', 12.9, 1.146, 0.56, live({ change7d: -5.35, obvSlope: -3.1, nearCutoffs: ['7d change'] }))
    ],
    markets: [
      { provider: 'CoinMarketCap', asOf: '2026-11-30T13:50:59.999Z', volume24h: 56.16e9, volumeChangePct: 31.37, marketCap: 2.0355e12, btcDominance: 58.53, derivativesVolume24h: 595.07e9, status: 'available' },
      { provider: 'CoinGecko', asOf: '2026-11-30T13:54:19.000Z', volume24h: 57.31e9, volumeChangePct: 35.95, marketCap: 2.0625e12, btcDominance: 57.70, status: 'available' },
      { provider: 'CoinPaprika', asOf: '2026-11-30T09:52:54.000Z', volume24h: 73.57e9, volumeChangePct: 19.08, marketCap: 2.1258e12, btcDominance: 56.03, status: 'stale' },
      { provider: 'DefiLlama', asOf: '2026-11-29T23:59:59.999Z', dexVolume24h: 5.93e9, status: 'available' }
    ],
    weekday: { asOf: '2026-11-30T13:00:00.000Z', volume24h: 58.6e9, medianVolume: 59.8e9, samples: 4, ratio: 0.98 }
  };
  const view = await render({ ...payload(), rangeContext }, { settleMs: 1200, hash: '#panel-rangeContext' });
  const el = view.doc.getElementById('panel-rangeContext');
  // Null-safe lookups: a missing panel must fail these checks, not crash the run.
  const q = (sel) => (el ? el.querySelector(sel) : null);
  const qa = (sel) => (el ? [...el.querySelectorAll(sel)] : []);
  const text = el?.textContent || '';
  const rowText = (sym) => q(`[data-rc="${sym}"]`)?.textContent || '';
  check('the range-context panel renders without disrupting the page', view.pageErrors.length === 0 && Boolean(el), JSON.stringify(view.pageErrors));
  check('a deep link scrolls to the open panel once its data arrives', el?.open && view.scrollTargets.join(',') === 'panel-rangeContext');
  check('it sits in the timing view, right after the expected move, not on a board',
    Boolean(el?.closest('[data-dashboard-view="timing"]')) && [...(el.closest('.zone')?.querySelectorAll('details[data-panel]') || [])].indexOf(el) === 1);
  check('every always-tracked coin gets a row',
    Boolean(el) && ['BTC', 'ETH', 'SOL', 'XRP', 'XLM', 'HYPE', 'HBAR', 'ARB'].every((sym) => q(`[data-rc="${sym}"]`)));
  const summary = q('summary')?.textContent || '';
  check('the collapsed summary carries the headline counts and the readout date',
    /4 CHOPPY/.test(summary) && /2 WIDE/.test(summary) && /1 NORMAL/.test(summary) && /1 STALE/.test(summary)
    && /1 UNAVAILABLE/.test(summary) && summary.includes('READOUT 2026-11-29'), summary);
  check('each row carries its state', q('[data-rc="ETH"]')?.getAttribute('data-rc-state') === 'Choppy'
    && q('[data-rc="ARB"]')?.getAttribute('data-rc-state') === 'Normal');
  check('percentiles read as English ordinals, rounded', rowText('ETH').includes('7th percentile') && rowText('SOL').includes('24th percentile'));
  check('range and volume ratios are shown against typical', rowText('SOL').includes('1.38× typical') && rowText('ARB').includes('0.56×'));
  const hbar = rowText('HBAR');
  check('an unavailable row says so and shows none of its stray numbers',
    hbar.includes('Unavailable') && hbar.includes('no label inferred') && !/99th|9\.87|6\.54|Wide/.test(hbar), hbar);
  check('an unavailable row without live inputs says that too', hbar.includes('Live model inputs unavailable'));
  check('a stale row keeps its label, is marked stale and shows its own readout date',
    /Wide/.test(rowText('XLM')) && /stale/.test(rowText('XLM')) && rowText('XLM').includes('2026-11-28'));
  const eth = rowText('ETH');
  check('the readout date and the live build time are both shown, separately',
    eth.includes('2026-11-29') && eth.includes('built 2026-11-30 13:51 UTC') && eth.includes('coingecko-daily'), eth);
  check('the volume tilt is described by close direction, never as rising volume',
    eth.includes('volume tilted to down-close days') && rowText('SOL').includes('volume tilted to up-close days')
    && text.includes('volume favored up-close or down-close days') && !/volume (is )?(rising|growing|increasing)/i.test(text));
  check('near-cutoff markers name the input that is close',
    eth.includes('Near cut-off: volume tilt') && rowText('ARB').includes('Near cut-off: 7-day change')
    && Boolean(el) && !q('[data-rc="SOL"] [data-rc-near]'));
  check('raw live values sit beside their limits',
    rowText('ARB').includes('-5.35%') && rowText('ARB').includes('under 5% in either direction') && eth.includes('-0.55') && eth.includes('beyond ±0.5'));
  check('no flag is stated as no flag', rowText('ARB').includes('No consolidation flag') && rowText('BTC').includes('No consolidation flag'));
  check('the panel says it is a description, not a forecast, with no forecast weight',
    text.includes('describe the past week') && text.includes('carry no weight in any forecast'));
  check('no direction arrow or trade verb is rendered inside the panel',
    Boolean(el) && qa('.dir-arrow, .dir-up, .dir-down').length === 0 && !/\bBUY\b|\bSELL\b|\bLONG\b|\bSHORT\b|bullish|bearish|breakout/i.test(text));
  check('a hostile source string is rendered as text, not markup',
    Boolean(el) && qa('img').length === 0 && rowText('HYPE').includes('<img src=x onerror=alert(1)>'));
  const providers = qa('[data-rc-market]').map((r) => r.getAttribute('data-rc-market'));
  check('each provider gets its own row', ['CoinMarketCap', 'CoinGecko', 'CoinPaprika', 'DefiLlama'].every((p) => providers.includes(p)), providers.join(','));
  check('provider totals are never added together',
    text.includes('never added together') && !/\$18[67]\.\dB/.test(text) && !/\$19[0-3]\.\dB/.test(text));
  const cmc = q('[data-rc-market="CoinMarketCap"]')?.textContent || '';
  const llama = q('[data-rc-market="DefiLlama"]')?.textContent || '';
  check('derivatives and DEX volume are kept in their own coverage cells',
    cmc.includes('$56.2B') && cmc.includes('Derivatives turnover $595.1B') && llama.includes('DEX spot volume $5.9B, completed UTC day') && llama.includes('2026-11-29'));
  check('a stale provider is marked stale', /stale/.test(q('[data-rc-market="CoinPaprika"]')?.textContent || ''));
  const wk = q('[data-rc-weekday]')?.textContent || '';
  check('the weekday comparison names the hour, the weekday and its sample size',
    wk.includes('2026-11-30 13:00 UTC (Monday)') && wk.includes('0.98×') && wk.includes('previous 4 Mondays') && wk.includes('$59.8B'), wk);
  check('phones get labelled cells', qa('.rc-table tbody tr').every((r) => r.querySelectorAll('td[data-label]').length === 5));
  const quotes = qa('[data-rc-quote]');
  check('the overview compares overlapping spot estimates on one scale, with DEX and derivatives outside it',
    quotes.length === 3 && quotes.map((r) => r.querySelector('strong')?.textContent).join(',') === '$56.2B,$57.3B,$73.6B'
    && quotes[2].querySelector('small')?.textContent === 'stale'
    && quotes[2].querySelector('i')?.style.getPropertyValue('--rc-width') === '100.00%');
  check('the comparison states the magnitude and direction relative to the weekday median',
    q('[data-rc-weekday] .rc-change')?.textContent === '2.0% below median');
  check('the market summary comes before the coin table, and full provider coverage and model inputs can be opened',
    q('.rc-market-grid')?.nextElementSibling?.matches('details.rc-extra') && Boolean(q('details.rc-extra summary'))
    && Boolean(q('[data-rc="SOL"] details.rc-live summary')) && Boolean(q('.rc-method summary')));
  view.dom.window.close();

  const thin = await render({ ...payload(), rangeContext: { ...rangeContext,
    weekday: { asOf: '2026-11-30T13:00:00.000Z', volume24h: 58.6e9, medianVolume: 61.0e9, samples: 3, ratio: 0.96 },
    assets: [asset('ETH', 'Normal', 12, 1, 1, live({ change7d: 2, obvSlope: null }))],
    markets: [{ provider: 'CoinPaprika', asOf: null, status: 'unavailable', volume24h: 73.57e9 }] } }, { settleMs: 1200 });
  const tEl = thin.doc.getElementById('panel-rangeContext');
  const tWk = tEl?.querySelector('[data-rc-weekday]')?.textContent || '';
  const tPap = tEl?.querySelector('[data-rc-market="CoinPaprika"]')?.textContent || '';
  check('a weekday comparison short of four readings is unavailable, with its count, even if a ratio arrives',
    tWk.includes('needs 4 earlier readings at this hour and found 3') && !tWk.includes('×'), tWk);
  check('an unavailable provider says so and shows no stray total', tPap.includes('Unavailable this build') && !tPap.includes('$73.6B'), tPap);
  check('the overview hides stray volume from an unavailable feed', tEl?.querySelector('[data-rc-quote] strong')?.textContent === 'Unavailable'
    && !tEl?.querySelector('[data-rc-weekday] .rc-change'));
  check('missing volume input is distinct from a measured neutral model flag',
    tEl?.querySelector('.rc-live summary')?.textContent === 'Consolidation inputs incomplete');
  thin.dom.window.close();

  for (const [label, rc] of [['absent', undefined], ['failed build', { version: 1, asOf: '2026-11-30T13:53:06.023Z', assets: [], markets: [], weekday: null }]]) {
    const v = await render({ ...payload(), rangeContext: rc }, { settleMs: 1200 });
    const e = v.doc.getElementById('panel-rangeContext');
    const s = e?.querySelector('summary')?.textContent || '';
    check(`a range context that is ${label} renders as unavailable, inferring nothing`,
      v.pageErrors.length === 0 && Boolean(e?.querySelector('[data-rc-empty]')) && /UNAVAILABLE/.test(s)
      && Boolean(e?.querySelector('[data-rc-markets-empty]')) && !/CHOPPY|TIGHT|WIDE|NORMAL/.test(s), JSON.stringify(v.pageErrors));
    v.dom.window.close();
  }
}

// ---- expected move ------------------------------------------------------------
// The calculator uses the same completed hourly close as the table. A live
// quote must not move the forecast origin. It also
// refuses when the reading is old.
console.log('\n== the expected-move panel gives distances and chances, not a direction ==');
{
  const H = MOVE.horizons, hour = (ago) => new Date(Math.floor(NOW / 3.6e6) * 3.6e6 - ago * 3.6e6).toISOString();
  const coin = (ref, scale24, o = {}) => ({ asOf: hour(0), ref, scale24, scale4: scale24 * 1.1, day: { open: ref * 0.99, high: ref * 1.02, low: ref * 0.97 }, ...o });
  const expectedMove = { version: 'expected-move-v1', computedAt: iso(60000), source: 'Binance spot, hourly', coins: ['BTC', 'XLM', 'HYPE', 'TRX'], missing: ['ARB'],
    bySymbol: { BTC: coin(64000, 0.03), XLM: coin(0.12, 0.04), HYPE: coin(66, 0.05, { scale4: null, day: null }), TRX: coin(0.28, 0.01, { asOf: hour(9) }) }, hourFactors: {},
    curves: Object.fromEntries(['4', '24'].map((h) => [h, { low: H[h].low_cdf, high: H[h].high_cdf }])),
    evidence: { experiment: 'E064', test: H['24'].test, rates: { 4: H['4'].test_rates, 24: H['24'].test_rates }, min: { 4: H['4'].test_min, 24: H['24'].test_min }, max: { 4: H['4'].test_max, 24: H['24'].test_max } } };
  const daily={version:1,day:'2026-12-20',assets:['BTC','XLM','HYPE','TRX','DOT'].map(symbol=>({
    symbol,market:'Binance spot',close:1,position:30,periods:[1,3,7].map(days=>({history:{days,hour:null}}))
  }))};
  const view = await render({ ...payload(), closeStudy:daily, expectedMove }, { hash: '#panel-expectedMove' });
  const el = view.doc.getElementById('panel-expectedMove'), text = el?.textContent || '';
  const cell = (c, k) => el?.querySelector(`[data-em="${c}"] [data-em-cell="${k}"]`)?.textContent || '';
  check('the expected-move panel renders open, first in the timing view, without a page error', view.pageErrors.length === 0 && Boolean(el?.open)
    && el.closest('.zone')?.querySelector('details[data-panel]') === el, JSON.stringify(view.pageErrors));
  const lo = 64000 * Math.exp(-H['24'].low_cdf[79] * 0.03), hi = 64000 * Math.exp(H['24'].high_cdf[79] * 0.03);
  check('the 1 day in 5 pair is the price times the tested quantiles', cell('BTC', '24-20').startsWith(`${Math.round(lo).toLocaleString('en-US')} to ${Math.round(hi).toLocaleString('en-US')}`), cell('BTC', '24-20'));
  check('a small-price coin keeps four figures', /^0\.1\d{3} to 0\.1\d{3}/.test(cell('XLM', '24-20')), cell('XLM', '24-20'));
  check('a coin without an hour factor shows no 4-hour numbers, and no invented day range', cell('HYPE', '4-20') === '\u2014' && cell('HYPE', '24-20') !== '\u2014');
  check('an old reading is marked stale and a missing coin is named', /stale/.test(el?.querySelector('[data-em="TRX"] th')?.textContent || '') && /1 STALE/.test(text) && /NO DATA: ARB/.test(text));
  check('it never calls a side', !/\bBUY\b|\bSELL\b|bullish|bearish|safe leverage|guarantee/i.test(text) && el.querySelectorAll('.dir-arrow').length === 0);
  check('it says what it is not, with the record beside it', text.includes('It does not say which way price goes') && text.includes('0 of 20 simple direction rules') && /18% to 22%/.test(text), text.match(/coin by coin[^)]*/)?.[0]);
  const type = (c, v) => { const sel = view.doc.getElementById('emCoin'), inp = view.doc.getElementById('emPrice'), ev = (n) => new view.dom.window.Event(n, { bubbles: true });
    sel.value = c; sel.dispatchEvent(ev('change')); inp.value = v; inp.dispatchEvent(ev('input')); return view.doc.getElementById('emAnswer').textContent; };
  check('it opens on XLM and asks for a price', view.doc.getElementById('emCoin')?.value === 'XLM' && /Type a price/.test(view.doc.getElementById('emAnswer')?.textContent || ''));
  const up = type('XLM', String(0.12 * Math.exp(H['24'].high_cdf[79] * 0.04)));
  check('a price at the 1 in 5 level is answered as 20% in 24 hours', /last hourly close/.test(up) && /20% within 24 hours/.test(up) && /above/.test(up), up);
  check("very distant lower targets report the tail bin on both horizons", (type("XLM","0.10").match(/under 1%/g)||[]).length===2);
  const down = type('XLM', '$0.114'); check('a lower price uses the lower side, and the 4-hour chance is the smaller one', /below/.test(down)
    && parseInt(view.doc.querySelector('[data-em-c4]').textContent.replace('under ', ''), 10) <= parseInt(view.doc.querySelector('[data-em-c24]').textContent, 10), down);
  const wantClose = reachChance(Math.abs(Math.log(60000 / 64000)) / 0.03, H['24'].low_cdf), anchored = type('BTC', '60,000');
  check('the price box stays on the hourly close even with a newer price tick', /last hourly close/.test(anchored) && anchored.includes(Math.round(100 * wantClose)+'% within 24 hours') && anchored.includes('$64,000') && !anchored.includes('live price'), anchored);
  const due=h=>new Date(Date.parse(hour(0))+h*3600000).toISOString().slice(5,16).replace('T',' ')+' UTC';
  check('both windows show their actual expiry times',anchored.includes(due(4))&&anchored.includes(due(24)));
  check('matching and nearby prices do not assert a current quote',/matches/.test(type('BTC','64000'))&&/above/.test(type('BTC','64001')));
  check('suffix, grouping, exponents and infinite prices fail closed',['62k','60,50','1e999','Infinity','9'.repeat(500)].every(x=>type('BTC',x).includes('above zero')));
  check('far prices are never zero and junk is refused', /under 1%/.test(type('BTC', '1000000')) && /above zero/.test(type('BTC', 'abc')) && /above zero/.test(type('BTC', '-5')));
  check('a stale coin is refused, not answered', /too old/.test(type('TRX', '0.3')));
  check('partial numbers and invalid grouping are rejected', /above zero/.test(type('BTC','10junk')) && /above zero/.test(type('BTC','0,05')));
  check('hourly and daily selectors agree',view.doc.getElementById('close-coin').value==='BTC');
  const lower=view.doc.getElementById('close-coin');
  lower.value='DOT';lower.dispatchEvent(new view.dom.window.Event('change',{bubbles:true}));
  check('a daily-only coin clears another coin’s target and cannot show a borrowed chance',
    view.doc.getElementById('emCoin').value==='DOT' && view.doc.getElementById('emPrice').disabled &&
    !view.doc.getElementById('emPrice').value && !el.querySelector('[data-em-c24]') && !el.querySelector('[data-em-current]'));
  type('XLM', '<img src=x>'); check('typed text is never markup', el.querySelectorAll('img').length === 0);
  view.dom.window.close();
  for (const [label, em] of [
    ['future', {...expectedMove,coins:['BTC'],bySymbol:{BTC:coin(60000,.03,{asOf:hour(-2)})}}],
    ['invalid date',{...expectedMove,coins:['BTC'],bySymbol:{BTC:coin(60000,.03,{asOf:'bad'})}}],
    ['incomplete curve',{...expectedMove,curves:{24:{high:[1],low:[]}}}],
    ['absent', undefined], ['empty', { version: 'expected-move-v1', coins: [], bySymbol: {}, missing: ['BTC'] }]]) {
    const v = await render({ ...payload(), expectedMove: em }, { settleMs: 1200 }), e = v.doc.getElementById('panel-expectedMove');
    check(`an expected move that is ${label} renders as unavailable`, v.pageErrors.length === 0 && Boolean(e?.querySelector('[data-em-empty]')) && !e.querySelector('#emPrice'), JSON.stringify(v.pageErrors));
    v.dom.window.close();
  }
}

console.log("\n== today's map: one line per coin, setup stage and next step, nothing guessed ==");
{
  const { STAGES } = await import('./scripts/setups.mjs'), { reachChance, levelAt } = await import('./scripts/expected-move.mjs');
  const H = MOVE.horizons, hour = (ago) => new Date(Math.floor(NOW / 3.6e6) * 3.6e6 - ago * 3.6e6).toISOString(), closed = new Date(NOW - 864e5).toISOString().slice(0, 10);
  const coin = (ref, scale24, ago = 0) => ({ asOf: hour(ago), ref, scale24, scale4: null, day: null });
  const em = { version: 'expected-move-v1', source: 'Binance spot, hourly', coins: ['BTC', 'XLM', 'DOGE', 'TRX', 'LINK'], missing: [], hourFactors: {}, evidence: {},
    bySymbol: { BTC: coin(45075, 0.03), XLM: coin(0.111, 0.04), DOGE: coin(0.0479, 0.05), TRX: coin(0.28, 0.01), LINK: coin(12, 0.04, 9), BNB: coin(600, 0.02) },
    curves: { 24: { low: H['24'].low_cdf, high: H['24'].high_cdf } } };
  const su = { version: 'setups-block-v1', asOf: closed, coins: ['BTC', 'XLM', 'DOGE', 'HBAR', 'TRX'], missing: ['ARB'], rows: [
    { coin: 'DOGE', stage: 'complete', kind: 'double bottom', isNew: false, day: '2026-12-19', steps: [{ name: 'measured move', price: 0.0547 }], ends: null },
    { coin: 'BTC', stage: 'early', kind: 'double bottom', isNew: true, day: closed, steps: [{ name: 'low confirmed', price: 48442 }, { name: 'complete', price: 50433 }], ends: 43079 },
    { coin: 'BTC', stage: 'base', kind: 'tight base', isNew: false, day: null, steps: [{ name: 'complete', price: 45000 }], ends: null, turnover: 1e9 },
    { coin: 'TRX', stage: 'base', kind: 'tight base', isNew: false, day: null, steps: [{ name: 'complete', price: 0.28 }], ends: null, turnover: 1e8 }, null, { coin: 'XRP', stage: 'early' },
    { coin: 'HBAR', stage: 'ended', kind: 'higher low', isNew: true, day: closed, steps: [], ends: 0.044, why: 'failed' }] };
  const v = await render({ ...payload(), expectedMove: em, setups: su }), el = v.doc.getElementById('panel-todaysMap'), row = (c) => el?.querySelector(`[data-tm="${c}"]`), txt = (c) => row(c)?.textContent || '';
  check('the map sits on the Overview, open, above the market cards', v.pageErrors.length === 0 && el?.open && Boolean(el.closest('[data-dashboard-view="overview"]'))
    && Boolean(el.compareDocumentPosition(v.doc.getElementById('dashboardInsights')) & 4), JSON.stringify(v.pageErrors));
  const lo = levelAt(0.111, 0.04, 0.2, 'low', 24), hi = levelAt(0.111, 0.04, 0.2, 'high', 24);
  check('a coin with no setup is one line: price and the 1-in-5 low and high', txt('XLM').includes(`${lo.toPrecision(4)} to ${hi.toPrecision(4)}`) && txt('XLM').includes('none') && row('XLM').querySelector('.tm-next').textContent === '', txt('XLM'));
  const p = Math.round(100 * reachChance(Math.log(48442 / 45075) / 0.03, H['24'].high_cdf));
  check('a setup shows its stage, both steps with the chance to trade there, and what ends it', /Early/.test(txt('BTC')) && txt('BTC').includes('NEW')
    && row('BTC').querySelectorAll('.tm-pips i.on').length === 2 && txt('BTC').includes(`Low confirmed at 48,442 ${p}% chance`) && /Completes above 50,433 (under )?\d+% chance/.test(txt('BTC')) && txt('BTC').includes('Ends below 43,079'), txt('BTC'));
  check('a step price is already above says so instead of giving a chance', txt('BTC').includes('Tight base completes above 45,000 trading above it') && txt('TRX').includes('Completes above 0.2800 at it now'), txt('BTC') + txt('TRX'));
  check('a completed setup gives its date and the next mark; an ended one says why', /Complete.*Since Dec 19.*Next measured move 0\.05470$/.test(txt('DOGE')) && /Ended.*Closed below 0\.04400/.test(txt('HBAR')), txt('DOGE') + txt('HBAR'));
  check('coins outside the tracked nine wait behind a button unless a setup is on, and a stale price is not used',
    row('BNB')?.hasAttribute('data-tm-more') && !row('DOGE').hasAttribute('data-tm-more') && !row('LINK'), el?.textContent.slice(0, 300));
  const more = v.doc.getElementById('tmMore'); more.click();
  check('the button shows them', el.querySelector('.tm-table').classList.contains('tm-all') && more.getAttribute('aria-expanded') === 'true' && /fewer/.test(more.textContent));
  const dl = [...el.querySelectorAll('.tm-stages dt')].map((x) => [x.textContent, x.nextElementSibling.textContent]);
  check('the stages are explained in the same words as on the phone', JSON.stringify(dl) === JSON.stringify(STAGES), JSON.stringify(dl));
  check('it says a chance is not a close, a setup is not a forecast, and it gives no advice', /not that it closes there/.test(el.textContent) && /a map, not a forecast/.test(el.textContent) && !/\b(buy|sell|bullish|bearish)\b|NaN|undefined|null/i.test(el.textContent));
  v.dom.window.close();
  const views = await Promise.all([[{ ...su, asOf: '2020-01-01' }, em], [undefined, em], [su, undefined], [undefined, undefined]].map(([setups, expectedMove]) => render({ ...payload(), expectedMove, setups }, { settleMs: 1200 })));
  const [old, none, noMove, nothing] = views.map((x) => x.doc.getElementById('panel-todaysMap'));
  check('setups from an older close, or none, are withheld and said so', [old, none].every((e) => /SETUPS NOT UPDATED/.test(e.textContent) && !e.querySelector('[data-tm-stage]') && /no reading/.test(e.querySelector('[data-tm="BTC"]').textContent)));
  check('setups without a price range keep the stages and drop every chance', noMove.querySelectorAll('[data-tm-stage]').length === 5 && !/% chance/.test(noMove.textContent) && /no fresh price/.test(noMove.textContent));
  check('neither renders as unavailable', Boolean(nothing.querySelector('[data-tm-empty]')) && !nothing.querySelector('table') && views.every((x) => x.pageErrors.length === 0));
  views.forEach((x) => x.dom.window.close());
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
console.log('DASHBOARD OK');
