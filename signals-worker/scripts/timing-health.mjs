// The model clock alone cannot tell whether either independent panel updated.
// Check what readers receive. Use the existing health probe's reporting policy.
import { EXPECTED_MOVE_COINS } from './expected-move.mjs';
import { historyPanel } from './closing-times.mjs';

const HOUR = 3600000, DAY = 24 * HOUR;
const positive = n => Number.isFinite(n) && n > 0;
const curveOK = a => Array.isArray(a) && a.length === 99 &&
  a.every((v,i) => positive(v) && (!i || v >= a[i-1]));
const check = (id, fatal, issues) => ({ id, level: fatal ? 'fail' : 'warn',
  ok: issues.length === 0, detail: issues.length ? issues.join(' · ') : 'Current and complete' });

export function checkTiming(payload, now = Date.now()) {
  const hour = payload?.expectedMove, study = payload?.closeStudy;
  const built = Date.parse(hour?.computedAt), midnight = Date.parse(study?.day);
  const h = [], d = [];
  if (!Number.isFinite(built) || built > now || now-built >= 3*HOUR) h.push('Missing, future or stale hourly calculation');
  for (const n of [4,24]) {
    const pair = hour?.curves?.[n];
    if (!curveOK(pair?.low) || !curveOK(pair?.high)) h.push('Invalid '+n+'h probability curves');
  }
  const bad = EXPECTED_MOVE_COINS.filter(symbol => {
    const r = hour?.bySymbol?.[symbol], at = Date.parse(r?.asOf);
    return !Array.isArray(hour?.coins) || !hour.coins.includes(symbol) ||
      !Number.isFinite(at) || at !== Math.floor(built/HOUR)*HOUR || now-at >= 3*HOUR ||
      !positive(r.ref) || !positive(r.scale24) || !positive(r.scale4);
  });
  const fatalHour = h.length>0 || bad.length===EXPECTED_MOVE_COINS.length;
  if (bad.length) h.push('Check hourly data for '+bad.join(', '));

  // Allow the first builds after UTC midnight to land. Check individual
  // outcomes against their own maturity cutoff, including the 01 UTC delay.
  if (!Number.isFinite(midnight) || midnight%DAY !== 0 || midnight > now || now-midnight >= DAY+3*HOUR)
    d.push('Missing, future or stale daily calculation');
  const list = Array.isArray(study?.assets) ? study.assets : [];
  const coins = Object.keys(historyPanel);
  const missing = coins.filter(symbol => {
    const rows = list.filter(a => a?.symbol === symbol), a = rows[0];
    if (rows.length!==1 || !a.complete || !positive(a.close) || !Array.isArray(a.periods) || a.periods.length!==3) return true;
    return [1,3,7].some((days,i) => {
      const p=a.periods[i], v=p?.live;
      if (p?.history?.days!==days || !Number.isInteger(v?.count) || v.count<45 || v.count>60 ||
          !Number.isFinite(v.low) || !Number.isFinite(v.high) || v.low>v.high) return true;
      if (['LEO','PIEVERSE','HYPE'].includes(symbol)) return v.stats!=null;
      return Date.parse(v.stats?.through)!==midnight-(days+2)*DAY;
    });
  });
  const fatalDay = d.length>0 || missing.length===coins.length;
  if (missing.length) d.push('Check daily data for '+missing.join(', '));
  return [check('timing-hourly',fatalHour,h),check('timing-daily',fatalDay,d)];
}

// A healthy aggregate percentage can conceal a missing favorite. Verify the
// forecast record separately from the price overlay so neither can mask the other.
export async function checkFavorites(payload, now = Date.now()) {
  const { FAVORITE_SYMBOLS, uniqueForecastCoins } = await import('../worker.js');
  const rows = Array.isArray(payload.crypto?.favorites) ? payload.crypto.favorites : [];
  const models = [], prices = [];
  for (const symbol of FAVORITE_SYMBOLS) {
    const matches = rows.filter(r=>r?.symbol===symbol);
    if (matches.length!==1 || uniqueForecastCoins(matches).coins.length!==1) {
      models.push(symbol);
      continue;
    }
    const row = matches[0], a = row.analysis;
    const age = now-Date.parse(a?.analyzed_at);
    if (a?.input_interval!=='1d' || a?.data_quality!=='model-ready' ||
        !Number.isInteger(a?.observations) || a.observations<60 || !positive(a.reference_price) ||
        !(age>=0 && age<3*HOUR)) models.push(symbol);
    const quoteAge = now-Date.parse(row.price_at);
    if (!positive(row.price) || !(quoteAge>=-120000 && quoteAge<20*60000) ||
        payload.prices_feed?.copied?.includes(symbol) || payload.prices_feed?.expired?.includes(symbol))
      prices.push(symbol);
  }
  return [check('favorite-model-inputs',models.length===FAVORITE_SYMBOLS.size,
                models.length?['Missing or invalid daily analysis for '+models.join(', ')]:[]),
          check('favorite-price-inputs',prices.length===FAVORITE_SYMBOLS.size,
                prices.length?['Missing live quote or invalid source time for '+prices.join(', ')]:[])];
}
