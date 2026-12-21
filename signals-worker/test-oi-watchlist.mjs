import test from 'node:test';
import assert from 'node:assert/strict';
import {ALWAYS_TRACKED_OI,contractFor,selectOiWatchlist} from './scripts/oi-sampler.mjs';
import {FOLLOWED} from './push-policy.js';
test('all favorites remain sampled when HBAR drops below the top 40',()=>{
 const ranked=['BTC','ETH','SOL','XLM','XRP','HYPE',...Array.from({length:40},(_,i)=>'ASSET'+i),'HBAR'];
 const selected=selectOiWatchlist(ranked,40);assert.equal(selected.length,40);assert.equal(new Set(selected).size,40);assert.deepEqual(selected.slice(0,ALWAYS_TRACKED_OI.length),ALWAYS_TRACKED_OI);assert.ok(selected.includes('HBAR'));assert.ok(selected.includes('ARB'));
});
test('thin rankings and small limits never remove always-tracked coverage',()=>{
 assert.deepEqual(selectOiWatchlist([],1),ALWAYS_TRACKED_OI);assert.deepEqual(selectOiWatchlist(['BTC','BTC']),ALWAYS_TRACKED_OI);assert.equal(selectOiWatchlist(['EXTRA'],NaN).length,ALWAYS_TRACKED_OI.length+1);
});
test('every coin the phone follows is always sampled',()=>{
 for(const c of FOLLOWED)assert.ok(selectOiWatchlist([],40).includes(c),c);
});
test('scaled contracts are asked for by their real name and stored per coin',()=>{
 assert.deepEqual(contractFor('NEAR'),{venue:'NEARUSDT',scaled:false,mult:1});
 assert.deepEqual(contractFor('PEPE'),{venue:'1000PEPEUSDT',scaled:true,mult:1000});
 assert.deepEqual(contractFor('BABYDOGE'),{venue:'1MBABYDOGEUSDT',scaled:true,mult:1e6});
 assert.deepEqual(contractFor('MOG'),{venue:'1000000MOGUSDT',scaled:true,mult:1e6});
});
