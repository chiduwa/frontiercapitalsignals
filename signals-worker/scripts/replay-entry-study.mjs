// node scripts/replay-entry-study.mjs <prepared 5m dir> <prepared 1m dir> > entries.csv
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {profiles} from '../watch-profiles.js';
import {volatilityReference} from './watch-scores.mjs';
import {policies,costBp} from './watch-confirmation.mjs';
const minute=60000,S=5*minute,H=12*S,D=24*H,start=Date.UTC(2025,0,1),dec=Date.UTC(2026,11,1);
const [archive,dir]=process.argv.slice(2);
const list=['coin,issued,period,filtered,side,regime,decision,result,delay,avoid,base,quiet,follow,combined,control'];
for(const name of ['btc','eth','near','xlm']){
  const {advance,hourlyBand}=await import('./'+name+'-watch.mjs');
  const data=JSON.parse(readFileSync(join(archive,name+'-actual-ms.json')));
  const extra=JSON.parse(readFileSync(join(dir,name+'.json')));
  const buf=readFileSync(join(dir,name+'.opens'));
  const empty=new Set(JSON.parse(readFileSync(join(archive,name+'-empty-ms.json'))));
  assert.equal(buf.length,extra.length*5*8);
  assert.equal(data.at(-1)[0]+S,dec);
  // Keep the original exchange 5m tape through November. Block any opportunity
  // with conflicting or empty bars in its eight-hour context or exit horizon.
  const bad=new Set(empty);
  for(const row of data){
    if(row[0]<start) continue;
    const min=extra[(row[0]-start)/S];
    assert.equal(min[0],row[0]);
    if(min.some((v,i)=>v!==row[i])) bad.add(row[0]);
  }
  const tape=data.concat(extra.slice((dec-start)/S)).map(([t,o,h,l,c],i)=>{
    assert.equal(t,data[0][0]+i*S);
    return {t,o,h,l,c};
  });
  const end=tape.at(-1).t+S;
  assert.equal(end%D,0);
  const mark=(at,m)=>m===5?tape[(at-tape[0].t)/S].c:buf.readDoubleLE(((at-start)/minute+m)*8);
  const summarize=Object.fromEntries(policies.map(k=>[k,{n:0,net:0}]));
  const hours=[];
  let state,f,count=0,all=0,dropped=0;
  for(let i=11;i<tape.length;i++){
    const b=tape[i], at=b.t+S;
    if(at%H===0){
      const x=tape.slice(i-11,i+1);
      hours.push({t:at-H,c:b.c,l:Math.min(...x.map(b=>b.l)),h:Math.max(...x.map(b=>b.h))});
      if(hours.length>169) hours.shift();
      if(at>=start) f={...hourlyBand(hours,at),levels:[{low:0,high:Infinity},{low:0,high:Infinity}],
        onTime:true,day:0,week:0,baseline:volatilityReference(hours)};
    }
    if(at<start) continue;
    const next=advance(state,f,tape.slice(i-95,i+1),at+12000).state;
    if(state?.active && !next.active){
      const a=next.history[0], t=a.at, term=a.result.at;
      if(term<=dec){all++;count+=Number(a.notify);}
      const period=t<Date.UTC(2026,0,1)?'2025':t<dec?'2026':'Dec';
      const cutoff=period==='2025'?Date.UTC(2026,0,1):period==='2026'?dec:end;
      const clean=t+H+7*minute<cutoff && ![...bad].some(x=>x>=t-8*H && x<t+H+7*minute);
      const avoid=Math.floor(t/(8*H))===Math.floor((t+H+7*minute)/(8*H));
      if(!clean) dropped+=Number(a.notify);
      const check=state.confirmation.live;
      for(const m of [2,5,7]){
        if(term+m*minute>=end) continue;
        const exit=mark(term,m);
        const pay=(ok,wait)=>{
          if(!ok || term<=t+wait+m*minute) return '';
          const entry=mark(t+wait,m);
          if(!(entry>0 && exit>0)) return null;
          return a.sign*(exit/entry-1)*10000;
        };
        const gross=[pay(true,0),pay(check.quiet,0),pay(check.follow,S),pay(check.combined,S)];
        if(m===5 && a.notify){
          gross.forEach((v,j)=>{
            if(v!=='' && v!=null){const x=summarize[policies[j]]; x.n++;x.net+=v-costBp;}
          });
        }
        const control=pay(true,S);
        if(!clean || gross.includes(null) || control===null) continue;
        list.push([name.toUpperCase(),t,period,+a.notify,a.sign,check.regime,check.status==='waiting'?'ended':check.status,
          a.result.status,m,+avoid,...gross,control].join(','));
      }
    }
    state=next;
  }
  const profile=profiles[name.toUpperCase()];
  assert.equal(all,profile.setups);
  assert.equal(count,profile.alerts);
  for(const k of policies){
    const live=state.confirmation.book[k];
    assert.equal(live.n,summarize[k].n);
    assert.ok(Math.abs(live.net-summarize[k].net)<1e-6);
  }
  console.error(name,'through',new Date(end-1).toISOString(),'conflicts',bad.size-empty.size,'filtered exclusions',dropped);
}
process.stdout.write(list.join('\n')+'\n');
