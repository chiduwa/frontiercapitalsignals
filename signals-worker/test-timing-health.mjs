import assert from 'node:assert/strict';
import { checkTiming } from './scripts/timing-health.mjs';
import { EXPECTED_MOVE_COINS } from './scripts/expected-move.mjs';
import { historyPanel } from './scripts/closing-times.mjs';

const hour = 3600000, day = 24 * hour;
const t = Date.parse('2026-12-20T00:00Z'), iso = ms => new Date(ms).toISOString();
const pair = { low: Array(99).fill(1), high: Array(99).fill(2) };
const data = {
  expectedMove: { computedAt: iso(t+hour), coins: EXPECTED_MOVE_COINS, curves:{4:pair,24:pair},
    bySymbol:Object.fromEntries(EXPECTED_MOVE_COINS.map(s=>[s,{asOf:iso(t+hour),ref:1,scale4:.01,scale24:.02}])) },
  closeStudy: {day:'2026-12-20',assets:Object.entries(historyPanel).map(([symbol, rows])=>({
    symbol,close:10,complete:true,periods:rows.map(history=>({history,live:{
      count:60,low:-1,high:1,stats:['LEO','PIEVERSE','HYPE'].includes(symbol)?null:{through:iso(t-(history.days+2)*day).slice(0,10)}
    }}))
  }))}
};
const probe = (edit,now=t+2*hour) => {
  const x = structuredClone(data);edit(x);
  return checkTiming(x,now).filter(c=>!c.ok).map(c=>c.id+' '+c.level);
};
assert.deepEqual(probe(()=>{}),[]);
assert.deepEqual(probe(x=>delete x.expectedMove),['timing-hourly fail']);
assert.deepEqual(probe(x=>x.expectedMove.bySymbol.BTC.asOf=iso(t)),['timing-hourly warn']);
assert.deepEqual(probe(x=>x.expectedMove.bySymbol.XLM.ref=0),['timing-hourly warn']);
assert.deepEqual(probe(x=>x.expectedMove.curves[4].high[50]=NaN),['timing-hourly fail']);
assert.deepEqual(probe(x=>x.expectedMove.computedAt=iso(t+3*hour)),['timing-hourly fail']);
assert.deepEqual(probe(x=>x.closeStudy.assets.pop()),['timing-daily warn']);
assert.deepEqual(probe(x=>x.closeStudy.assets.push(x.closeStudy.assets[0])),['timing-daily warn']);
assert.deepEqual(probe(x=>x.closeStudy.assets[0].periods[1].live.stats.through='2026-12-14'),['timing-daily warn']);
assert.deepEqual(probe(x=>x.closeStudy.day='2026-12-21'),['timing-daily fail']);
assert.deepEqual(probe(()=>{},t+day+hour),['timing-hourly fail']);
assert.deepEqual(probe(()=>{},t+day+3*hour),['timing-hourly fail','timing-daily fail']);
assert.ok(checkTiming({},t).every(c=>!c.ok && c.level==='fail'));
console.log('TIMING HEALTH OK');
const { checkFavorites } = await import('./scripts/timing-health.mjs');
const ids = {BTC:'bitcoin', ETH:'ethereum', SOL:'solana', XRP:'ripple', XLM:'stellar',
  HYPE:'hyperliquid', HBAR:'hedera-hashgraph', ARB:'arbitrum'};
const favorites = Object.entries(ids).map(([symbol,id])=>({symbol,id,price:10,price_at:iso(t),analysis:{
  data_quality:'model-ready',observations:90,reference_price:10,input_interval:'1d',analyzed_at:iso(t-hour)
}}));
const sample = {crypto:{favorites}};
assert.ok((await checkFavorites(sample,t)).every(x=>x.ok));
assert.equal((await checkFavorites({...sample,prices_feed:{expired:['ETH']}},t))[1].ok,false);
assert.equal((await checkFavorites({...sample,prices_feed:{copied:['XLM']}},t))[1].ok,false);
favorites[0].id='other-bitcoin';
favorites[1].analysis.input_interval='about-1h';
favorites[2].price_at=iso(t-hour);
favorites.pop();
const [model,price] = await checkFavorites(sample,t);
assert.match(model.detail,/BTC, ETH, ARB/);
assert.match(price.detail,/SOL/);
console.log('TRACKED INPUTS OK');
