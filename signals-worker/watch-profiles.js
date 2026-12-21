// Fixed registry shared by the public page and the host scanner. Replay counts
// are from completed 5m candles, January 2025 through November 2026.
export const profiles = Object.freeze({
  NEAR: {digits:3, peers:[], inside:13422, setups:2902, reached:470, alerts:527, hit:79, invalid:278, expired:170, move:-0.073},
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
