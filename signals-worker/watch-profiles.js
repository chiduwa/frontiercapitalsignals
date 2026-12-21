// Fixed registry shared by the public page and the host scanner. Replay counts
// are from completed 5m candles, January 2025 through November 2026.
export const profiles = Object.freeze({
  NEAR: {digits:3, peers:[], inside:13422, setups:2910, reached:484, alerts:528, hit:80, invalid:279, expired:169, move:-0.076},
  XLM: {digits:5, peers:['BTC','XRP'], inside:13332, setups:2922, reached:467, alerts:495, hit:74, invalid:259, expired:162, move:-0.028},
  BTC: {digits:1, peers:['ETH','SOL'], inside:13089, setups:2028, reached:247, alerts:433, hit:56, invalid:216, expired:161, move:-0.025},
  ETH: {digits:2, peers:['BTC','SOL'], inside:13357, setups:2476, reached:340, alerts:541, hit:68, invalid:274, expired:199, move:-0.041}
});

export function replayText(symbol) {
  const p=profiles[symbol], count=n=>n.toLocaleString('en-US');
  const move=p.move.toFixed(3)+'% before costs.';
  return 'From January 2025 through November 2026, '+count(p.inside)+' of 16,776 hourly closes landed inside the band ('+
    (100*p.inside/16776).toFixed(2)+'%). Of '+count(p.setups)+' setups, '+p.reached+' reached the midpoint. Among '+
    p.alerts+' simulated phone alerts, '+p.hit+' reached it, '+p.invalid+' were invalidated and '+p.expired+
    ' expired. The average move in the setup direction was '+move;
}

const positive = x => Number.isFinite(x) && x>0;
export function validForecast(f, at) {
  return f?.at === Math.floor(at/3600000)*3600000 && typeof f.onTime==='boolean' &&
    [f.lo,f.ref,f.hi,f.width].every(positive) && f.lo<f.ref && f.ref<f.hi &&
    [f.day,f.week].every(Number.isFinite) &&
    (!f.baseline || (Number.isFinite(f.baseline.half) && f.baseline.half>=0 &&
      ['busy','regular','calm'].includes(f.baseline.regime))) &&
    Array.isArray(f.levels) && f.levels.length===2 &&
    f.levels.every((l,i)=>l?.n===[4,24][i] && [l.low,l.lower,l.upper,l.high].every(positive)
      && l.low<=l.lower && l.lower<f.ref && l.upper>f.ref && l.upper<=l.high);
}
export function validReference(r, at) {
  return r?.start===Math.floor(at/14400000)*14400000 && [r.low,r.mid,r.high].every(positive)
    && r.low<=r.high && r.mid===(r.low+r.high)/2;
}
export function midpoint(value,digits) {
  const x=value*10**digits;
  return value.toFixed(digits+Number(Math.abs(x-Math.round(x))>.25));
}
