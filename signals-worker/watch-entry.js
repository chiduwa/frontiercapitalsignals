// Fixed Jan–Nov 2026 combined rule with a five-minute delay. A test compares
// these values against the checked-in replay for each watch.
export const entryReplay={
  BTC:[218,67,-14.67227], ETH:[260,103,-18.10657],
  NEAR:[253,109,-14.32394], XLM:[240,82,-13.75815]
};
export function entryCard(s,symbol){
  const [cases,accepted,net]=entryReplay[symbol];
  const live=s.confirmation?.live, book=s.confirmation?.book;
  const hm=t=>new Date(t).toISOString().slice(11,16);
  const messages={
    'no-follow':'The next close failed to hold inside the range on the required side of the sweep candle’s midpoint.',
    volatility:'The next close held, but volatility was elevated or unavailable.',
    distance:'The next close held, but too little room remained to the target relative to the risk or the 0.30% minimum.',
    clock:'The confirmation fell within 15 minutes of 00, 08 or 16 UTC.',
    observed:'The next close met the combined rule. This pattern still lost money on average in the replay.',
    gap:'A reading was missed. This case is excluded from the comparison.'
  };
  let line='Waiting for a new sweep and close back inside the range.';
  if(s.active){
    line='The confirmation check is unavailable for this setup.';
    if(live?.at===s.active.at){
      if(live.status==='waiting') line='At '+hm(live.at+300000)+' UTC, check whether price closes inside the range and '+(s.active.sign>0?'above':'below')+' the sweep candle’s midpoint.';
      else if(Object.hasOwn(messages,live.status)) line=messages[live.status];
    }
  }
  const rows=[['base','Original'],['quiet','Volatility filter'],['follow','Next close'],['combined','Combined']];
  const body=book?.n ? '<table><thead><tr><th>Rule</th><th>Accepted</th><th>Mean per case</th></tr></thead><tbody>'+
    rows.map(([k,label])=>'<tr><th>'+label+'</th><td>'+Number(book[k]?.n||0)+' / '+Number(book.n)+'</td><td>'+
      ((book[k]?.net||0)/book.n/100).toFixed(3)+'%</td></tr>').join('')+'</tbody></table>' :
    '<p>Waiting for the first complete forward comparison.</p>';
  return '<section><small>Entry check · Observation only</small><h2>No validated entry</h2><p>'+line+'</p>'+
    '<p class="muted">From January through November 2026, the combined rule accepted '+accepted+' of '+cases+
    ' filtered '+symbol+' setups. Average change per accepted case was '+(net/100).toFixed(3)+'% after assumed costs.</p>'+
    '<details><summary>Compare the four rules</summary><p>The original comparison uses sweeps that reached the existing hourly band, once per side per UTC day. The combined rule checks the next close, avoids high volatility and clock boundaries, and requires enough room to the target.</p>'+
    body+'<p>Both the replay and forward check use the next five-minute close after each decision and 0.14% assumed round-trip costs before funding. Mean per case includes skips at zero. Missing observations are excluded ('+Number(book?.gaps||0)+'). No orders are placed.</p></details></section>';
}
