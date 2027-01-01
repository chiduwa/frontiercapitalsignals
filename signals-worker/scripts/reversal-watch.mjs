// E077. Market observations only. The level job owns state and delivery.
// Times are closing boundaries. A qualifying five-minute close can precede a scan.
const M = 60000, STEP = 5*M, H = 60*M;
export const closeBefore = now => Math.floor((now-1)/STEP)*STEP;
const median = values => {
  const a = [...values].sort((x,y)=>x-y), n=a.length;
  return (a[(n-1)>>1]+a[n>>1])/2;
};
const decimal = v => typeof v==='number' || (typeof v==='string' && /^\d+(\.\d+)?$/.test(v)) ? Number(v) : NaN;
const day = t => new Date(t).toISOString().slice(0,10);
const time = t => new Date(t).toISOString().slice(11,16);
const signed = v => (v>=0?'+':'')+v.toFixed(2)+'%';
const direction = side => side==='sell'?'high':'low';

export function sequence(hits,touched) {
  // Several assets in one push count once. State is already reset on the UTC day change.
  return Object.fromEntries([...new Set(hits.map(h=>h.side))].map(side=>{
    const previous=Object.values(touched).map(x=>x?.[side]).filter(Boolean);
    return [side,1+new Set(previous).size];
  }));
}

export function register(book,{hits,order,accepted,started,coins}) {
  const names=[...new Set(hits.map(h=>h.coin))];
  const peers=coins.filter(c=>!names.includes(c));
  const base=(Math.floor(accepted/STEP)+1)*STEP;
  const added=[];
  for(const [side,batch] of Object.entries(order)) {
    if(batch>2) continue;
    const id=[day(started),direction(side),batch].join('/');
    if(book.tracks.some(t=>t.id===id)) continue;
    const triggers=hits.filter(h=>h.side===side).map(h=>h.coin);
    const t={id,side,batch,triggers,peers,accepted,base,through:base,extreme:0};
    const reason=peers.length<5?'too few peers':accepted-started>=STEP||accepted<started?'late acceptance':null;
    if(!reason) book.tracks.push(t);
    added.push({type:'start',id,base,accepted,triggers,peers,reason});
  }
  return added;
}

function parse(row,end) {
  if(!Array.isArray(row)||row[0]!==end-STEP||row[6]!==end-1) throw Error('missing close');
  const [o,h,l,c]=row.slice(1,5).map(decimal);
  if(!(l>0&&l<=Math.min(o,c)&&h>=Math.max(o,c)&&Number.isFinite(h))) throw Error('bad prices');
  const vol=decimal(row[7]),buy=decimal(row[10]);
  return {c,vol,buy};
}

// Use only complete consecutive bars up through the frozen cutoff. Never silently
// shrink the original basket or replace a missing baseline with a later close.
function windows(track,bars,end) {
  return track.peers.map(c=>{
    const data=bars[c],last=data?.at(-1)?.[0];
    const row=t=>data[data.length-1-(last+STEP-t)/STEP];
    const get=t=>parse(row(t),t);
    const base=get(track.base).c;
    if(track.anchor && track.anchor[c]!==base) throw Error('revised baseline');
    const series=[];
    for(let t=track.through+STEP;t<=end;t+=STEP) series.push(get(t).c);
    return {c,base,series,get};
  });
}

// Pressure describes observed aggressive volume. It does not select a coin or
// contribute to the threshold. Suppress this line if even one input is missing.
function pressure(w,end,sign) {
  try {
    const f=w.map(x=>{
      let volume=0,buy=0,prior=0;
      for(let i=0;i<6;i++){
        const b=x.get(end-i*STEP);
        if(!(b.vol>0&&Number.isFinite(b.vol)&&b.buy>=0&&b.buy<=b.vol)) return null;
        if(i<3){volume+=b.vol;buy+=b.buy;}else prior+=b.vol;
      }
      const flow=100*buy/volume;
      return [sign>0?flow:100-flow,volume/prior];
    });
    if(f.some(x=>!x)) return null;
    return {share:median(f.map(x=>x[0])),ratio:median(f.map(x=>x[1]))};
  } catch { return null; }
}

export function advance(track,bars,cutoff) {
  const out=[];
  const s=track.side==='sell'?-1:1;
  const end=Math.min(cutoff,track.base+12*H);
  if(end<=track.through||track.done) return out;
  const w=windows(track,bars,end);
  track.anchor??=Object.fromEntries(w.map(x=>[x.c,x.base]));
  for(let i=0;i<w[0].series.length;i++) {
    const at=track.through+STEP, elapsed=(at-track.base)/M;
    const changes=w.map(x=>100*(x.series[i]/x.base-1));
    const move=median(changes),count=changes.filter(x=>s*x>0).length;
    const broad=s*move>=.5-1e-10 && 3*count>=2*w.length;
    const point={at,elapsed,move,count,broad};
    if(elapsed<=240&&s*move>track.extreme){track.extreme=s*move;track.extremeAt=at;}
    track.latest=point;
    track.through=at;
    if(!track.hit && elapsed<=240 && broad) {
      track.hit=point;
      out.push({type:'confirmed',id:track.id,...point,flow:pressure(w,at,s)});
    }
    if(track.hit&&!track.reset&&s*move<=0&&at<=track.hit.at+8*H) {
      track.reset=point;
      out.push({type:'recovered',id:track.id,...point,after:(at-track.hit.at)/M});
    }
    if([15,30,60,120,240].includes(elapsed)){
      out.push({type:'checkpoint',id:track.id,...point,flow:pressure(w,at,s),
        changes:Object.fromEntries(w.map((x,k)=>[x.c,changes[k]]))});
    }
    if(elapsed>=240 && (!track.hit||track.reset||at>=track.hit.at+8*H)){
      track.done=true;
      out.push({type:'end',id:track.id,at,hit:track.hit?.at??null,reset:track.reset?.at??null,
        extreme:track.extreme,extremeAt:track.extremeAt??null,unrecovered:!!track.hit&&!track.reset});
      break;
    }
  }
  if(track.latest?.at===cutoff) track.flow=pressure(w,cutoff,s);
  return out;
}

export function notice(track,cutoff,now) {
  const {hit,latest,side,triggers,batch,base,peers}=track;
  if(!hit||track.reset||latest.at!==cutoff||!latest.broad||latest.elapsed>240||
     now<hit.at||now-cutoff>=STEP) return null;
  const down=side==='sell',what=down?'down':'up';
  const title='FCS | '+latest.count+'/'+peers.length+' '+what+' after '+triggers.join(', ')+' '+direction(side);
  const lines=[(batch===2?'Second':'First')+' '+direction(side)+' alert on '+track.id.slice(5,10)+' UTC. Other coins at '+time(cutoff)+' UTC: median '+signed(latest.move)+' since '+time(base)+'.',
    'Broad move first seen '+hit.elapsed+' min after baseline.'];
  lines.push('This move has already happened. It can reverse.');
  return {title,message:lines.join('\n'),priority:'low'};
}

// Reuse the level scan where possible. Bound fallback requests across midnight
// and when an asset was skipped because both of its levels already triggered.
export async function completeBars(tracks,cache,cutoff,read,timeout=2500) {
  const need=new Map();
  for(const t of tracks) if(t.through<cutoff && !t.done) {
    for(const c of t.peers) need.set(c,Math.min(t.base-6*STEP,need.get(c)??Infinity));
  }
  const result={};
  const ctrl=new AbortController();
  let timer;
  const jobs=[...need].map(async ([c,start])=>{
    try {
      let bars=cache[c];
      if(!bars?.length||bars[0][0]>start||bars.at(-1)[0]<cutoff-STEP)
        bars=await read(c,cutoff,ctrl.signal);
      if(!ctrl.signal.aborted) result[c]=bars.filter(x=>x[0]<cutoff);
    } catch { /* advance reports the missing window for each affected track */ }
  });
  try {await Promise.race([Promise.all(jobs),new Promise(r=>{timer=setTimeout(r,timeout);})]);}
  finally {clearTimeout(timer);ctrl.abort();}
  return result;
}

export function newBook() {
  return {tracks:[],sent:{}};
}

export async function monitor({book,now,clock,cache,read,post,save,record,quiet=false}) {
  const cutoff=closeBefore(now);
  // At most four watches from this UTC date and any unfinished previous day.
  const bars=await completeBars(book.tracks,cache,cutoff,read);
  const candidates=[];
  for(const t of book.tracks) {
    if(t.done||t.through>=cutoff) continue;
    if(cutoff-t.base>13*H) {
      record({type:'incomplete',id:t.id,through:t.through});
      t.done=true;
      continue;
    }
    let changes;
    try { changes=advance(t,bars,cutoff); }
    catch {
      if(!t.gap) record({type:'gap',id:t.id,through:t.through});
      t.gap=true;
      continue;
    }
    if(t.gap) record({type:'restored',id:t.id,through:t.through});
    t.gap=false;
    for(const entry of changes) record(entry);
    if(t.hit && !t.handled) candidates.push(t);
  }
  // Collapse simultaneous confirmations. Only the latest close can ring, so an
  // expired or already reversed move stays quiet after a restart.
  const eligible=[];
  const sentAt=clock();
  for(const t of candidates.sort((a,b)=>b.accepted-a.accepted)) {
    const message=notice(t,cutoff,sentAt);
    // One weak close does not end the watch. Look again until the move is sent,
    // held back, back at its baseline or past four hours.
    if(!quiet&&!message&&!t.reset&&t.latest.elapsed<240) {
      if(!t.waiting) record({type:'waiting',id:t.id,at:cutoff,move:t.latest.move,count:t.latest.count});
      t.waiting=true;
      continue;
    }
    t.handled=true;
    if(quiet||!message||sentAt-(book.sent[t.side]??-Infinity)<4*H||eligible.some(x=>x.t.side===t.side)) {
      record({type:'silent',id:t.id,reason:quiet?'record only':!message?'stale or faded':'overlap'});
      continue;
    }
    eligible.push({t,message});
  }
  if(eligible.length) {
    const combined=eligible.length===1?eligible[0].message:{
      title:'FCS | Different moves from two baselines',priority:'low',
      message:eligible.map(({message:m})=>m.title+'\n'+m.message).join('\n\n')
    };
    // Reserve before sending. Only a definite rejection can safely be retried.
    const before={...book.sent};
    for(const {t} of eligible) book.sent[t.side]=sentAt;
    save();
    let ok=false,rejected=false;
    try { await post(combined);ok=true; } catch(e){rejected=e?.rejected===true;}
    if(rejected) {
      book.sent=before;
      for(const {t} of eligible) t.handled=false;
    }
    record({type:'notification',ids:eligible.map(({t})=>t.id),ok,rejected,sentAt,observed:cutoff});
  }
  book.tracks=book.tracks.filter(t=>!t.done);
}
