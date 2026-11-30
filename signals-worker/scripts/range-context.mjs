// Descriptive data only. Definitions are frozen in docs/RANGE_CONTEXT.md.
export const TRACKED = Object.freeze({
  BTC: [1, 'bitcoin'], ETH: [1027, 'ethereum'], SOL: [5426, 'solana'],
  XLM: [512, 'stellar'], XRP: [52, 'ripple'], HYPE: [32196, 'hyperliquid'],
  HBAR: [4642, 'hedera-hashgraph'], ARB: [11841, 'arbitrum']
});
export const DAY = 86400000;
const HOUR = DAY / 24;
const mean = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
const positive = x => Number.isFinite(x) && x > 0;
const amount = x => Number.isFinite(x) && x >= 0 ? x : null;
const number = x => Number.isFinite(x) ? x : null;
const iso = t => new Date(t).toISOString();
const date = t => iso(t).slice(0, 10);
export function median(xs) {
  const sorted = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function sd(xs) {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map(x => (x - m) ** 2)));
}

export function cmcBars(body, symbol, end) {
  const data = body?.data;
  if (data?.symbol !== symbol || Number(data.id) !== TRACKED[symbol][0]) return null;
  const byDay = new Map();
  // CMC timeOpen names the UTC session; timeClose is the final millisecond.
  for (const row of data.quotes || []) {
    const start = Date.parse(row.timeOpen);
    if (start < end - 364 * DAY || start >= end) continue;
    if (start % DAY !== 0 || Date.parse(row.timeClose) !== start + DAY - 1 || byDay.has(start)) return null;
    const {open, high, low, close, volume} = row.quote || {};
    if (![open, high, low, close].every(positive) || amount(volume) == null ||
        low > Math.min(open, close) || high < Math.max(open, close)) return null;
    byDay.set(start, [date(start), open, high, low, close, volume]);
  }
  const out = [];
  for (let t = end - 364 * DAY; t < end; t += DAY) {
    if (!byDay.has(t)) return null;
    out.push(byDay.get(t));
  }
  return out;
}

export function rangeState(percentile, ratio) {
  if (percentile <= 25 && ratio >= 1.20) return 'Choppy';
  if (percentile <= 25 && ratio <= 0.80) return 'Tight';
  return ratio >= 1.20 ? 'Wide' : 'Normal';
}
export function describeBars(rows) {
  if (!rows || rows.length !== 364) return null;
  const widths = rows.map(([, , h, l, c]) => (h - l) / c);
  const baseline = median(widths.slice(0, -7));
  if (!positive(baseline)) return null;
  const rangeRatio = mean(widths.slice(-7)) / baseline;
  const returns = rows.slice(1).map((r, i) => Math.log(r[4] / rows[i][4]));
  const current = sd(returns.slice(-7));
  const historical = [];
  for (let end = 7; end <= returns.length - 7; end++) historical.push(sd(returns.slice(end - 7, end)));
  const closeVolPercentile = 100 * historical.filter(x => x <= current).length / historical.length;
  const ratios = [];
  for (let i = rows.length - 7; i < rows.length; i++) {
    const reference = median(Array.from({length: 8}, (_, k) => rows[i - (k + 1) * 7][5]));
    if (positive(reference)) ratios.push(rows[i][5] / reference);
  }
  return {asOf: rows.at(-1)[0], state: rangeState(closeVolPercentile, rangeRatio),
    closeVolPercentile, rangeRatio, volumeRatio: ratios.length === 7 ? median(ratios) : null};
}

export function liveContext(input, vote) {
  if (!input) return null;
  const {asOf, historySource} = input;
  const change7d = number(input.change7d), obvSlope = number(input.obvSlope);
  const nearCutoffs = [];
  if (change7d != null && Math.abs(Math.abs(change7d) - 5) <= 0.5) nearCutoffs.push('7d change');
  if (obvSlope != null && Math.abs(Math.abs(obvSlope) - 0.5) <= 0.100000000001) nearCutoffs.push('OBV slope');
  return {asOf, historySource, change7d, obvSlope, nearCutoffs, vote: vote === 1 || vote === -1 ? vote : null};
}

// Keep every returned hourly sample in the archive. Match strictly on UTC
// weekday AND hour; a missing week cannot turn into a nearby-hour substitute.
export function marketHours(body, now) {
  const byTime = new Map();
  for (const row of body?.data?.quotes || []) {
    const t = Date.parse(row.timestamp);
    const q = row.quote?.find(x => x.name === 'USD');
    if (!Number.isFinite(t) || t % HOUR || t > now || !positive(q?.totalVolume24H) || !positive(q.totalMarketCap)) continue;
    if (byTime.has(t)) throw new Error('Duplicate CMC global hour');
    byTime.set(t, [row.timestamp, q.totalVolume24H, q.totalMarketCap, number(row.btcDominance)]);
  }
  return [...byTime.entries()].sort(([a],[b]) => a - b).map(([,row]) => row);
}
export function sameWeekday(hours, now) {
  if (!hours.length) return null;
  const [asOf, volume24h] = hours.at(-1);
  const t = Date.parse(asOf);
  if (now - t > 3 * HOUR) return null;
  const byTime = new Map(hours.map(r => [Date.parse(r[0]), r[1]]));
  const prior = [1,2,3,4].map(k => byTime.get(t - 7 * k * DAY)).filter(positive);
  const medianVolume = prior.length === 4 ? median(prior) : null;
  return {asOf, volume24h, medianVolume, samples: prior.length, ratio: medianVolume ? volume24h / medianVolume : null};
}

export function normalizeMarkets({cmc, cg, paprika, dex}, now) {
  const d=cmc?.data, c=d?.quotes?.find(q => String(q.cryptoId) === '2781');
  const yesterday = Math.floor(now / DAY) * DAY - DAY;
  const dexEntry = dex?.totalDataChart?.find(r => r[0] === yesterday / 1000);
  const markets = [
    {provider:'CoinMarketCap', asOf:c?.last_updated, volume24h:amount(c?.totalVolume24H),
      volumeChangePct:number(c?.totalVolume24HYesterdayPercentageChange), marketCap:amount(c?.totalMarketCap),
      btcDominance:number(d?.btcDominance), derivativesVolume24h:amount(c?.derivativesVolume24H)},
    {provider:'CoinGecko', asOf:cg?.updated_at, volume24h:amount(cg?.volume_24h),
      volumeChangePct:number(cg?.volume_change_24h), marketCap:amount(cg?.total_mcap), btcDominance:number(cg?.btc_dominance)},
    {provider:'CoinPaprika', asOf:positive(paprika?.last_updated) ? iso(paprika.last_updated*1000) : null,
      volume24h:amount(paprika?.volume_24h_usd), volumeChangePct:number(paprika?.volume_24h_change_24h),
      marketCap:amount(paprika?.market_cap_usd), btcDominance:number(paprika?.bitcoin_dominance_percentage)},
    {provider:'DefiLlama', asOf:dexEntry ? iso(yesterday + DAY - 1) : null, dexVolume24h:amount(dexEntry?.[1])}
  ];
  return markets.map(row => {
    const time = Date.parse(row.asOf);
    const validTime = Number.isFinite(time) && time <= now + 5 * 60000;
    const valid = validTime && (row.volume24h != null || row.dexVolume24h != null);
    const stale = valid && now - time > (row.provider === 'DefiLlama' ? DAY : 3*HOUR);
    if (!valid) return {provider:row.provider, asOf:null, status:'unavailable'};
    return {...row, status:stale ? 'stale' : 'available'};
  });
}
