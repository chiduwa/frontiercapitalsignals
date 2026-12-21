// Nominal 80% central prediction interval. Width plus 10 times the distance
// outside the bounds, in log basis points. Smaller is better. One outcome
// per issue hour, never one per scan.
const H=3600000;
export function volatilityReference(hours) {
  const h=hours.slice(-169);
  if(h.length!==169) throw Error('missing baseline week');
  let week=0,day=0;
  for(let i=1;i<h.length;i++){
    const r=Math.log(h[i].c/h[i-1].c);
    week+=r*r;
    if(i>144) day+=r*r;
  }
  const rms=Math.sqrt(week/168), ratio=rms>0?Math.sqrt(day/24)/rms:1;
  return {half:1.2815515655446004*rms, regime:ratio<.8?'calm':ratio>1.2?'busy':'regular'};
}
export function scoreBand(f, close) {
  if(![f.lo,f.ref,f.hi,close].every(v=>Number.isFinite(v)&&v>0) || !(f.lo<f.ref && f.ref<f.hi)
      || !Number.isFinite(f.baseline?.half) || f.baseline.half<0) throw Error('invalid forecast for scoring');
  const loss=(lo,hi,x)=>10000*((hi-lo)+10*Math.max(0,lo-x,x-hi));
  const ret=Math.log(close/f.ref), half=f.baseline.half;
  return {below:Number(close<f.lo),above:Number(close>f.hi),
    loss:loss(Math.log(f.lo/f.ref), Math.log(f.hi/f.ref),ret),
    naive:loss(-half,half,ret), regime:f.baseline.regime};
}
export function trackScores(previous, old, f) {
  const audit={n:0,below:0,above:0,loss:0,naive:0,skipped:0,...previous};
  if(!old || f.at===old.at) return audit;
  const elapsed=(f.at-old.at)/H;
  if(!Number.isInteger(elapsed) || elapsed<1) throw Error('invalid score timeline');
  if(elapsed!==1 || !old.onTime || !old.baseline) {
    audit.skipped+=elapsed;
    return audit;
  }
  const score=scoreBand(old,f.ref);
  audit.n++;
  for(const k of ['below','above','loss','naive']) audit[k]+=score[k];
  audit.first??=old.at;
  audit.last={at:old.at,lo:old.lo,hi:old.hi,close:f.ref,regime:score.regime};
  return audit;
}
