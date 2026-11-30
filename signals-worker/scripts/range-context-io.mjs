import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {writeFile} from 'node:fs/promises';
import {DAY, TRACKED, cmcBars, describeBars, liveContext, marketHours, normalizeMarkets, sameWeekday} from './range-context.mjs';

const CMC = 'https://api.coinmarketcap.com/data-api/v3';
const PAPRIKA = 'https://api.coinpaprika.com/v1/global';
const DEX = 'https://api.llama.fi/overview/dexs?excludeTotalDataChart=false&excludeTotalDataChartBreakdown=true&dataType=dailyVolume';
export const digest = text => createHash('sha256').update(text).digest('hex');
const dayKey = end => new Date(end - DAY).toISOString().slice(0, 10);

async function getJson(url) {
  const res = await fetch(url, {headers:{Accept:'application/json'}, signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
async function optional(name, job) {
  try { return await job(); } catch (e) { console.warn('[range context]', name, String(e.message || e).slice(0,180)); return null; }
}

// Archive keys are internal to KV. No private account data or request headers enter these objects.
export function kvRangeStore(env) {
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID +
    '/storage/kv/namespaces/' + env.FCS_KV_NAMESPACE_ID + '/values/';
  const auth = {Authorization:'Bearer ' + env.CLOUDFLARE_API_TOKEN};
  return {
    async read(key) {
      const r = await fetch(root + encodeURIComponent(key), {headers:auth, signal:AbortSignal.timeout(10000)});
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('KV read HTTP ' + r.status);
      return JSON.parse(gunzipSync(Buffer.from(await r.arrayBuffer())));
    },
    async write(key, bytes) {
      const r = await fetch(root + encodeURIComponent(key), {method:'PUT', headers:auth, body:bytes, signal:AbortSignal.timeout(15000)});
      if (!r.ok || (await r.json()).success !== true) throw new Error('KV write HTTP ' + r.status);
    }
  };
}
async function dailyInputs(end, old, get, store) {
  const day = dayKey(end);
  let cached;
  if (old?.day === day && /^[0-9a-f]{64}$/.test(old.dailyHash || '')) {
    const key = 'range/v1/daily/' + day + '/' + old.dailyHash;
    cached = await optional('daily archive read', () => store.read(key));
    if (cached && (cached.through !== day || digest(JSON.stringify(cached)) !== old.dailyHash)) cached = null;
  }
  const observations = {...cached?.observations};
  // At most two concurrent requests to CMC. A failed coin is retried next build;
  // a revision of this day receives its own immutable content hash.
  const missing = Object.keys(TRACKED).filter(s => !observations[s]);
  for (let i = 0; i < missing.length; i += 2) {
    await Promise.all(missing.slice(i,i+2).map(async symbol => {
      const url = CMC + '/cryptocurrency/historical?' + new URLSearchParams({
        id:String(TRACKED[symbol][0]), convertId:'2781', timeStart:String((end-365*DAY)/1000), timeEnd:String(end/1000)
      });
      const observed = await optional(symbol, async () => {
        const body = await get(url);
        const bars = cmcBars(body, symbol, end);
        if (!bars) throw new Error('Incomplete or invalid 364-day window');
        return {url, retrievedAt:new Date().toISOString(), bars};
      });
      if (observed) observations[symbol] = observed;
    }));
  }
  return {through:day, observations:Object.fromEntries(Object.keys(TRACKED).filter(s=>observations[s]).map(s=>[s,observations[s]]))};
}

export async function collectRangeContext({asOf, liveInputs = {}, votes = [], cg, previous, store, get = getJson, artifactPath}) {
  const now = Date.parse(asOf);
  if (!Number.isFinite(now)) throw new Error('Invalid build time');
  const end = Math.floor(now/DAY)*DAY;
  const globalUrl = CMC + '/global-metrics/quotes/historical?' + new URLSearchParams({
    format:'chart_crypto_details', interval:'1h', timeStart:String((end-30*DAY)/1000), timeEnd:String(Math.floor(now/1000))
  });
  const [daily, cmc, paprika, dex, hours] = await Promise.all([
    dailyInputs(end, previous?.archive, get, store), optional('CMC latest', () => get(CMC+'/global-metrics/quotes/latest')),
    optional('CoinPaprika', () => get(PAPRIKA)), optional('DefiLlama', () => get(DEX)),
    optional('CMC hourly history', async () => marketHours(await get(globalUrl), now))
  ]);
  const markets = normalizeMarkets({cmc, cg, paprika, dex}, now);
  const weekday = sameWeekday(hours || [], now);
  const assets = Object.entries(TRACKED).map(([symbol,[,id]]) => {
    const description = describeBars(daily.observations[symbol]?.bars);
    const vote = votes.find(r => r.asset_class === 'crypto' && r.symbol === symbol && r.technique_id === 'accum');
    return {symbol, state:null, asOf:null, closeVolPercentile:null, rangeRatio:null, volumeRatio:null,
      ...description, status:description ? 'available' : 'unavailable', live:liveContext(liveInputs[id],vote?.dir)};
  });
  const dailyText = JSON.stringify(daily);
  const dailyHash = digest(dailyText);
  const day = daily.through;
  const dailyKey = 'range/v1/daily/' + day + '/' + dailyHash;
  const receipt = {day, dailyHash, dailyKey, status:'unavailable'};
  const sources = {cmc:CMC+'/global-metrics/quotes/latest', hourly:globalUrl,
    coingecko:'https://api.coingecko.com/api/v3/global', coinpaprika:PAPRIKA, defillama:DEX};
  const run = {version:1, asOf, dailyKey, dailyHash, sources, marketHours:hours || [], markets, weekday, liveInputs, assets};
  const runText = JSON.stringify(run);
  const runHash = digest(runText);
  const runKey = 'range/v1/run/' + asOf + '/' + runHash;
  // The public receipt points only to successfully stored objects. Losing archive
  // connectivity must not take down the public screen or rewrite a past run.
  const archived = await optional('archive write', async () => {
    if (previous?.archive?.dailyHash !== dailyHash || previous.archive.status !== 'available') {
      await store.write(dailyKey, gzipSync(dailyText));
    }
    await store.write(runKey, gzipSync(runText));
    return true;
  });
  if (archived) Object.assign(receipt, {status:'available', runKey, runHash});
  if (artifactPath) {
    await optional('research lake export', () => writeFile(artifactPath,
      gzipSync(JSON.stringify({version:1, dailyHash, runHash, daily, run}))));
  }
  return {version:1, asOf, assets, markets, weekday, archive:receipt};
}
