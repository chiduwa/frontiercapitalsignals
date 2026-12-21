// Offline only. Input per coin: complete Binance USD-M 5m [open_ms,O,H,L,C]
// rows. Use the same entry points as the production model. No partial hours.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { profiles } from '../watch-profiles.js';
import { volatilityReference, scoreBand } from './watch-scores.mjs';
const H=3600000, start=Date.UTC(2025,0,1), stop=Date.UTC(2026,11,1);
const result=['symbol,issue,regime,below,above,loss,naive'];
for(const symbol of Object.keys(profiles)) {
  const name=symbol.toLowerCase();
  const {hourlyBand}=await import('./'+name+'-watch.mjs');
  const data=JSON.parse(readFileSync(join(process.argv[2],name+'-actual-ms.json'),'utf8'));
  const hour=[], tail=data.filter(b=>b[0]>=start-169*H && b[0]<stop);
  if(tail.length!==12*(169+(stop-start)/H)) throw Error('missing hours');
  for(let i=0;i<tail.length;i+=12) {
    const t=start-169*H+i*300000, b=tail.slice(i,i+12);
    b.forEach(([at,o,h,l,c],j)=>{
      if(at!==t+j*300000 || ![o,h,l,c].every(x=>Number.isFinite(x)&&x>0) ||
         l>Math.min(o,c) || h<Math.max(o,c)) throw Error(symbol+' bad source at '+t);
    });
    const close=b.at(-1)[4];
    if(t>=start){
      // Only hours ending by t are in the queue. The target joins afterwards.
      const prediction={...hourlyBand(hour,t),baseline:volatilityReference(hour)};
      const s=scoreBand(prediction,close);
      result.push([symbol,t,s.regime,s.below,s.above,s.loss,s.naive].join(','));
    }
    hour.push({t,o:b[0][1],h:Math.max(...b.map(x=>x[2])),l:Math.min(...b.map(x=>x[3])),c:close});
    if(hour.length>169) hour.shift();
  }
}
process.stdout.write(result.join('\n')+'\n');
