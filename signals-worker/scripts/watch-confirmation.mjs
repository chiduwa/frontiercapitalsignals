// Observation only. Never decides whether to issue a watch, queue a push or place an order.
const STEP=300000, HOUR=3600000;
export const policies=['base','quiet','follow','combined'];
export const costBp=14;

export function startCheck(setup,ref,bar,regime) {
  return {at:setup.at,low:ref.low,high:ref.high,mid:(bar.h+bar.l)/2,
    regime,quiet:regime==='regular'||regime==='calm',status:'waiting'};
}
export function checkNext(seed,setup,bar) {
  if(!seed || seed.at!==setup.at || bar?.t!==setup.at) return {...seed,status:'gap',follow:false,combined:false};
  const {sign,invalid,target}=setup, price=bar.c;
  const room=sign*(target-price), risk=sign*(price-invalid);
  const handedBack=price<=seed.low || price>=seed.high;
  const follow=room>0 && risk>0 && !handedBack && sign*(price-seed.mid)>0;
  const phase=(setup.at+STEP)%(8*HOUR);
  const enough=room+8*Number.EPSILON*price>=Math.max(.003*price,risk);
  const timeOk=Math.min(phase,8*HOUR-phase)>15*60000;
  const combined=follow && seed.quiet && enough && timeOk;
  const status=!follow?'no-follow':!seed.quiet?'volatility':!enough?'distance':!timeOk?'clock':'observed';
  return {...seed,follow,combined,status,checked:setup.at+STEP};
}

// The original close and each confirmation are known only after publication.
// Use the following five-minute close as a common observable mark, never a fill.
// Exits are measured one close later as well. A gap cancels the comparison.
export function monitorCheck(prev,state,bar) {
  const prior=prev?.confirmation, p=prev?.active, a=state.active, at=state.at;
  const book={...prior?.book};
  const events=[];
  const log=(setup,phase,detail)=>events.push({setup,phase,detail});
  const gap=setup=>{
    book.gaps=(book.gaps||0)+1;
    log(setup,'gap',{reason:'Missing observation'});
  };
  let live=prior?.live, pending=prior?.pending;
  const consecutive=prev?.at===bar.t;
  if(pending){
    if(consecutive && pending.due===at){
      book.n=(book.n||0)+1;
      log(pending.at,'outcome',{exit:bar.c,costBp,marks:pending.marks});
      for(const key of policies){
        const entry=pending.marks[key];
        if(!entry) continue;
        const net=pending.sign*(bar.c/entry-1)*10000-costBp;
        const old=book[key]||{n:0,net:0,positive:0};
        book[key]={n:old.n+1,net:old.net+net,positive:old.positive+Number(net>0)};
      }
    }else gap(pending.at);
    pending=null;
  }
  if(a && !p){
    live=startCheck(a,state.ref,bar,state.forecast.baseline?.regime);
    if(a.notify) log(a.at,'start',{...live,sign:a.sign,trigger:a.trigger,invalid:a.invalid,target:a.target,until:a.until});
  }else if(p){
    if(!consecutive || live?.at!==p.at) live={at:p.at,status:'gap'};
    if(!a){
      if(p.notify){
        if(live.status==='gap' || state.history[0]?.result.status==='History gap') gap(p.at);
        else {
          pending={at:p.at,due:at+STEP,sign:p.sign,marks:live.marks||{}};
          log(p.at,'terminal',{...state.history[0].result,marks:pending.marks});
        }
      }
      live=null;
    }else if(live.status!=='gap'){
      if(at===a.at+STEP){
        live=checkNext(live,a,bar);
        live.marks={base:bar.c,...(live.quiet?{quiet:bar.c}:{})};
        if(a.notify) log(a.at,'decision',{price:bar.c,status:live.status,follow:live.follow,combined:live.combined});
      }else if(at===a.at+2*STEP){
        if(a.notify) log(a.at,'delayed',{price:bar.c,follow:live.follow,combined:live.combined});
        if(live.follow) live={...live,marks:{...live.marks,follow:bar.c,...(live.combined?{combined:bar.c}:{})}};
      }
    }
  }
  return {book,live:live||null,pending:pending||null,events};
}
