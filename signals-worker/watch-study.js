// The server supplies only completed public closes. Personal practice calls
// never leave this browser, and do not enter the model or the alert queue.
import { profiles } from './watch-profiles.js';
export function studyCard(f,symbol='XLM') {
  const {digits,peers}=profiles[symbol];
  const x=f.context;
  if (!x) return '';
  const [a,b]=peers.map(name=>x[name.toLowerCase()]);
  const ratio=v=>v==null?'Unavailable':v.toFixed(2)+'×';
  const diff=v=>v==null?'Unavailable':(v>0?'+':'')+v.toFixed(2)+' pp';
  const zone=v=>v.low.toFixed(digits)+' – '+v.high.toFixed(digits);
  const leadership=!a || !b ? 'The comparison is incomplete.'
    : a.day>0 && b.day>0 ? symbol+' outperformed both peers over 24 hours.'
    : a.day<0 && b.day<0 ? symbol+' lagged both peers over 24 hours.' : symbol+' finished between the two peers or tied one.';
  const location=f.ref>x.yesterday.high?'above':f.ref<x.yesterday.low?'below':'inside';
  return `<section class="study"><small>Study ${symbol} · Last completed hour</small>
    <h2>Is ${symbol} leading or following?</h2>
    <p>${leadership} ${f.day<0?'A smaller loss than a peer still counts as outperformance.':'Compare both windows to see whether the latest move is unusual.'}</p>
    <table><thead><tr><th>Return gap</th><th>24 hours</th><th>7 days</th></tr></thead>
    <tbody><tr><th>${symbol} vs ${peers[0]}</th><td>${diff(a?.day)}</td><td>${diff(a?.week)}</td></tr>
    <tr><th>${symbol} vs ${peers[1]}</th><td>${diff(b?.day)}</td><td>${diff(b?.week)}</td></tr></tbody></table>
    <p class="muted">pp = percentage points. A gain of 3% versus 1% gives +2 pp. Relative returns alone cannot establish that capital moved between coins.</p>
    <h2>How unusual is this move?</h2>
    <div class="labels"><div>24h range<b>${ratio(x.rangeRatio)}</b></div><div>Hourly volume<b>${ratio(x.volumeRatio)}</b></div></div>
    <p>${symbol}’s 24h high–low range was <b>${x.day.range.toFixed(2)}%</b>. Its median over the previous 29 full 24h windows was <b>${x.typical.toFixed(2)}%</b>.</p>
    <p>The last completed hour’s volume is compared with the median for that UTC hour over 30 days. Its usual high–low range is ${x.hourMedian.toFixed(2)}%. Heavy trading can accompany either a continuation or a reversal.</p>
    <p>Last hourly close · <b>${location}</b> yesterday’s UTC range</p>
    <div class="zones"><div>Yesterday<b>${zone(x.yesterday)}</b></div><div>Trailing 7 days<b>${zone(x.week)}</b></div></div>
    <p class="muted">After a break, check where the next candle closes. A wick through a low and a close back above it tell a different story from repeated closes below it.</p>
    </section>
    <section id="practice"><small>Practice · On this device only</small><h2>Where will the hour close?</h2>
    <p>Pick a direction relative to the prior hourly close of <b>${f.ref.toFixed(digits)}</b>. Use the first 15 minutes. Choose what you are testing, then compare your call with the next close.</p>
    <label>My reason <select id="reason"><option value="0">Practice only</option><option value="1">Reclaim or rejection</option><option value="2">Strength vs peers</option><option value="3">Volume and range</option><option value="4">Trend continuation</option></select></label>
    <div class="choices"><button data-side="1">Higher</button><button data-side="-1">Lower</button><button data-side="0">Skip</button></div>
    <p id="feedback" aria-live="polite"></p><div id="report"></div>
    <p class="muted">One choice each hour. Ties and skips stay out of the hit rate. Return within seven days to score a call. A directional score ignores fees and the size of each move.</p>
    <button id="clear" type="button">Clear my practice history</button></section>`;
}

export function practiceScript(f,expires,symbol='XLM') {
  if (!f?.context?.closes?.every(v=>Number.isFinite(v)&&v>0) || !Number.isSafeInteger(f.at) || !Number.isFinite(f.ref)) return '';
  const data=JSON.stringify({at:f.at,ref:f.ref,closes:f.context.closes,expires}).replaceAll('<','\\u003c');
  return `<script>(function(){
    const {at,ref,closes,expires}=${data};
    const H=3600000, digits=${profiles[symbol].digits}, key='fcs.${symbol.toLowerCase()}.practice.v1';
    const feedback=document.getElementById('feedback'), report=document.getElementById('report');
    const reason=document.getElementById('reason');
    const choices=Array.from(document.querySelectorAll('[data-side]'));
    const name=side=>side===0?'Skip':side===1?'Higher':'Lower';
    function draw(pick){
      try {
        const now=Date.now(), open=now>=at && now<at+900000 && now<expires;
        let rows=JSON.parse(localStorage.getItem(key)||'[]');
        if(!Array.isArray(rows)) throw Error();
        rows=rows.filter(r=>r && Number.isSafeInteger(r.at)&&r.at%H===0 && [1,-1,0].includes(r.side)&&Number.isFinite(r.ref)&&r.ref>0).slice(-100);
        for(const row of rows){
          const age=(at-row.at)/H;
          if(age>=1 && age<=closes.length && !row.close) row.close=closes[closes.length-age];
        }
        let current=rows.find(r=>r.at===at);
        if(open && !current && pick!==undefined){
          current={at,ref,side:pick,reason:Number(reason.value)||0};
          rows.push(current);
        }
        localStorage.setItem(key,JSON.stringify(rows.slice(-100)));
        choices.forEach(b=>b.disabled=!!current||!open);
        reason.disabled=!!current||!open;
        if(current) reason.value=String(current.reason||0);
        feedback.textContent=current?'Recorded for this hour · '+name(current.side):open?'Make your call before minute 15.':'The next practice round starts with a fresh hourly forecast.';
        const scored=rows.filter(r=>r.side && r.close>0 && r.close!==r.ref);
        const right=scored.filter(r=>(r.close-r.ref)*r.side>0);
        const latest=rows.filter(r=>r.side && r.close>0).at(-1);
        report.textContent=right.length+' of '+scored.length+' correct in recent history.'+
          (latest?' Last call · '+name(latest.side)+' from '+latest.ref.toFixed(digits)+' to '+latest.close.toFixed(digits)+' ('+(latest.close===latest.ref?'tie':(latest.close-latest.ref)*latest.side>0?'correct':'miss')+').':'');
        const line=Array.from(reason.options||[]).map((opt,i)=>{
          const group=scored.filter(r=>r.reason===i);
          return group.length ? opt.text+' '+group.filter(r=>right.includes(r)).length+'/'+group.length : '';
        }).filter(Boolean).join(' · ');
        if(line) report.textContent+=' By reason · '+line+'.';
      }catch{ feedback.textContent='Practice needs browser storage. The live watch still works.'; choices.forEach(b=>b.disabled=true); }
    }
    choices.forEach(b=>b.onclick=()=>draw(Number(b.dataset.side)));
    document.getElementById('clear').onclick=()=>{
      if(confirm('Clear your ${symbol} practice calls on this device?')) {try{localStorage.removeItem(key);draw()}catch{}}
    };
    draw();
    if(at+900000>Date.now()) setTimeout(()=>draw(),at+900000-Date.now()+10);
  })()</script>`;
}
