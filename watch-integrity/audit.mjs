// An observer only. Nothing in the scanner, the site or order handling imports this module.
const step=300000, hour=12*step, symbols=['BTC','ETH','NEAR','XLM'];
const policies=['base','quiet','follow','combined'];
const launched=Date.UTC(2026,11,22,7,10);
const price=x=>Number.isFinite(x) && x>0;
const count=x=>Number.isSafeInteger(x) && x>=0;
const aligned=(t,unit)=>count(t) && t%unit===0;
const close=(a,b)=>Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<1e-7;
const requireThat=(ok,msg)=>{if(!ok) throw Error(msg);};

function sameMarks(got,expected){
  return got && Object.keys(got).length===Object.keys(expected).length &&
    Object.entries(expected).every(([k,v])=>price(v) && got[k]===v);
}

// Derive the delayed marks from the earlier decisions, never from the
// terminal/outcome copies that the scanner used to maintain its totals.
function replay(rows,state,ledger){
  const setup=rows[0].setup_ms;
  requireThat(aligned(setup,step),'misaligned setup');
  let previous=0;
  const phases=new Map();
  for(const row of rows){
    const at=row.observed_ms;
    requireThat(aligned(at,step) && at>=setup && at>previous && at<=state.at,'invalid phase timeline');
    requireThat(!phases.has(row.phase),'duplicate phase');
    const recorded=Date.parse(row.recorded_at.replace(' ','T')+'Z');
    requireThat(recorded>=at-2000 && recorded<at+step,'late or backdated observation');
    previous=at;
    phases.set(row.phase,{at,data:JSON.parse(row.detail)});
  }
  const start=phases.get('start'), t=phases.get('terminal'), result=phases.get('outcome');
  const gap=phases.get('gap'), d=phases.get('decision'), m=phases.get('delayed');
  requireThat([...phases.keys()].every(x=>['start','decision','delayed','terminal','outcome','gap'].includes(x)),'unknown phase');
  requireThat(start?.at===setup && start.data.at===setup,'missing or misdated start');
  const a=start.data, sign=a.sign;
  requireThat([1,-1].includes(sign) && a.until===setup+hour && [a.low,a.high,a.mid,a.trigger,a.invalid,a.target].every(price) &&
    a.low<a.high && close(a.target,(a.low+a.high)/2) && sign*(a.target-a.trigger)>0 &&
    sign*(a.trigger-a.invalid)>0,'invalid frozen levels');
  requireThat(['calm','regular','busy'].includes(a.regime) && a.quiet===(a.regime!=='busy'),'invalid volatility label');
  const running=state.active?.at===setup && state.active.notify;
  const flagged=running && state.confirmation.live?.status==='gap';
  const marks={};
  const inside=p=>sign*(p-a.invalid)>0 && sign*(a.target-p)>8*Number.EPSILON*p;
  if(d){
    const p=d.data.price;
    requireThat(d.at===setup+step && price(p) && inside(p),'invalid decision mark');
    const follow=p>a.low && p<a.high && sign*(p-a.mid)>0;
    const offset=d.at%(8*hour);
    const room=sign*(a.target-p)+8*Number.EPSILON*p;
    const status=!follow?'no-follow':!a.quiet?'volatility':
      room<Math.max(.003*p,sign*(p-a.invalid))?'distance':
      Math.min(offset,8*hour-offset)<=3*step?'clock':'observed';
    requireThat(d.data.status===status && d.data.follow===follow && d.data.combined===(status==='observed'),'decision changed');
    marks.base=p;
    if(a.quiet) marks.quiet=p;
  }
  if(m){
    requireThat(d && m.at===setup+2*step && price(m.data.price) && inside(m.data.price) &&
      m.data.follow===d.data.follow && m.data.combined===d.data.combined,'invalid delayed mark');
    if(d.data.follow) marks.follow=m.data.price;
    if(d.data.combined) marks.combined=m.data.price;
  }
  if(t){
    const p=t.data.close;
    const expected=sign*(p-a.invalid)<=0?'Invalidated':!inside(p)?'Midpoint reached':'Expired';
    requireThat(t.at===t.data.at && t.at<=a.until && price(p) && expected===t.data.status &&
      (expected!=='Expired' || t.at===a.until),'invalid terminal');
    requireThat(Boolean(d)===(t.at>setup+step) && Boolean(m)===(t.at>setup+2*step),'missing pre-terminal phase');
    requireThat(sameMarks(t.data.marks,marks),'terminal marks changed');
  }
  const historical=state.history.find(item=>item.at===setup);
  if(historical && t){
    requireThat(historical.notify && historical.sign===a.sign && historical.trigger===a.trigger &&
      historical.result.at===t.at && historical.result.status===t.data.status &&
      historical.result.close===t.data.close,'setup history differs from its terminal record');
  }
  if(gap){
    requireThat(!result && !running && gap.at===previous,'gap also credited or still active');
    ledger.gaps++;
    return;
  }
  if(!t){
    requireThat(!result && running && state.at<a.until,'orphaned or overdue setup');
    if(!flagged){
      const live=state.confirmation.live;
      requireThat(Boolean(d)===(state.at>=setup+step) && Boolean(m)===(state.at>=setup+2*step),'missing live decision');
      requireThat(live?.at===setup && live.status===(d?.data.status??'waiting') &&
        sameMarks(live.marks??{},marks),'active marks differ from paper record');
    }
    ledger.open++;
    return;
  }
  requireThat(!running,'closed setup still active');
  if(!result){
    const pending=state.confirmation.pending;
    requireThat(state.at===t.at && pending?.at===setup && pending.due===t.at+step &&
      pending.sign===sign && sameMarks(pending.marks,marks),'missing or overdue outcome');
    ledger.pending++;
    return;
  }
  const {exit,costBp}=result.data;
  requireThat(result.at===t.at+step && price(exit) && costBp===14 && sameMarks(result.data.marks,marks),'incorrect exit timing, cost or marks');
  ledger.n++;
  for(const [rule,entry] of Object.entries(marks)){
    const net=sign*(exit-entry)/entry*10000-costBp;
    ledger[rule].n++;
    ledger[rule].net+=net;
    ledger[rule].positive+=Number(net>0);
  }
}

function checkSnapshot(s,symbol,row,now) {
  requireThat(s.symbol===symbol && aligned(s.at,step) && Date.parse(row.observed_at)===s.at &&
    now>=s.at && now-s.at<390000,'stale, future or mislabeled snapshot');
  const f=s.forecast, a=s.audit;
  requireThat(f.at===Math.floor(s.at/hour)*hour && [s.price,f.lo,f.ref,f.hi].every(price) &&
    f.lo<f.ref && f.ref<f.hi && typeof f.onTime==='boolean' &&
    (s.at!==f.at || s.price===f.ref),'invalid hourly forecast');
  requireThat([a.n,a.skipped,a.above,a.below,s.stats.n,s.stats.inside].every(count) &&
    a.above+a.below<=a.n && a.n<=s.stats.n && s.stats.inside<=s.stats.n &&
    s.stats.inside>=a.n-a.above-a.below && s.stats.n-s.stats.inside>=a.above+a.below &&
    [a.loss,a.naive].every(x=>Number.isFinite(x)&&x>=0),'inconsistent hourly counters');
  if(a.n){
    requireThat(aligned(a.first,hour) && aligned(a.last?.at,hour) && a.first<=a.last.at &&
      a.last.at<f.at && a.last.at-a.first>=(a.n-1)*hour &&
      f.at-a.first<=(a.n+a.skipped)*hour && [a.last.close,a.last.lo,a.last.hi].every(price) &&
      a.last.lo<a.last.hi,'inconsistent hourly timeline');
    if(a.last.at+hour===f.at) requireThat(a.last.close===f.ref,'last scoring close differs from current reference');
  }
}

export function auditWatches(snapshots,events,now=Date.now()){
  const report={issues:[],watches:{}};
  if(events.some(e=>!symbols.includes(e.symbol))) report.issues.push('Unexpected symbol in paper log');
  for(const symbol of symbols){
    try{
      const rows=snapshots.filter(q=>q.name===symbol.toLowerCase()+'-watch');
      requireThat(rows.length===1,'snapshot missing or duplicated');
      const row=rows[0], s=JSON.parse(row.body);
      checkSnapshot(s,symbol,row,now);
      const log=new Map();
      for(const e of events.filter(e=>e.symbol===symbol)){
        if(!log.has(e.setup_ms)) log.set(e.setup_ms,[]);
        log.get(e.setup_ms).push(e);
      }
      const ledger={n:0,gaps:0,open:0,pending:0};
      for(const rule of policies) ledger[rule]={n:0,positive:0,net:0};
      for(const group of log.values()) replay(group.slice().sort((x,y)=>x.observed_ms-y.observed_ms),s,ledger);
      const {book,pending}=s.confirmation;
      for(const a of [s.active,...s.history]){
        if(a?.notify && a.at>=launched) requireThat(log.has(a.at),'filtered setup absent from event log');
      }
      requireThat(ledger.open===Number(Boolean(s.active?.notify)) && ledger.pending===Number(Boolean(pending)),'pending state mismatch');
      requireThat((book.n??0)===ledger.n && (book.gaps??0)===ledger.gaps,'case count mismatch');
      for(const rule of policies){
        const v=book[rule], actual=ledger[rule];
        requireThat((v?.n??0)===actual.n && (v?.positive??0)===actual.positive &&
          close(v?.net??0,actual.net),rule+' paper total mismatch');
      }
      report.watches[symbol]={asOf:row.observed_at,scoredHours:s.audit.n,lateIssue:!s.forecast.onTime,
        ...ledger};
    }catch(err){
      report.issues.push(symbol+' '+(err.constructor===Error?err.message:'invalid or incomplete observation'));
    }
  }
  return report;
}
