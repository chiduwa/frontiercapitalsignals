import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import { d1 } from '../signals-worker/scripts/d1-client.mjs';
import { auditWatches } from './audit.mjs';

const symbols=['BTC','ETH','NEAR','XLM'];
export async function collect(query,clock=Date.now,pageSize=1000){
  // Read watches first. Each quote and its events commit together. Freeze
  // per-symbol cutoffs so a scan during pagination cannot invent extra scores.
  const states=await query("SELECT name,observed_at,body FROM live_quotes WHERE name IN ('btc-watch','eth-watch','near-watch','xlm-watch')");
  const now=clock();
  const until=symbols.map(symbol=>Date.parse(states.find(r=>r.name===symbol.toLowerCase()+'-watch')?.observed_at)||0);
  const where=symbols.map(()=>'(symbol=? AND observed_ms<=?)').join(' OR ');
  const params=symbols.flatMap((symbol,i)=>[symbol,until[i]]);
  const events=[];
  let cursor=['',0,''];
  for(;;){
    const page=await query(`SELECT symbol,setup_ms,phase,observed_ms,recorded_at,detail
      FROM watch_entry_observations WHERE version=1 AND (${where})
      AND (symbol,setup_ms,phase)>(?,?,?) ORDER BY symbol,setup_ms,phase LIMIT ?`,
      [...params,...cursor,pageSize]);
    events.push(...page);
    if(page.length<pageSize) break;
    const last=page.at(-1);
    const next=[last.symbol,last.setup_ms,last.phase];
    if(next.join('/')===cursor.join('/')) throw Error('Paper audit cursor stalled');
    cursor=next;
  }
  return {report:auditWatches(states,events,now),events};
}

// Temporary file for the archive check. Only public market marks, never
// account data, tokens or the raw watch state. The other step has no D1 keys.
export function marks(events,now){
  const result=[];
  for(const e of events){
    const at=e.observed_ms;
    if(e.phase==='gap' || at<now-7*86400000) continue;
    const d=JSON.parse(e.detail);
    const price={start:d.trigger,decision:d.price,delayed:d.price,terminal:d.close,outcome:d.exit}[e.phase];
    result.push({symbol:e.symbol,at,price,phase:e.phase,...(e.phase==='start'?{sign:d.sign,mid:d.mid,invalid:d.invalid}:{})});
  }
  return result;
}

if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
  const env=process.env;
  for(const key of ['CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','FCS_D1_DATABASE_ID'])
    if(!env[key]) throw Error('Missing '+key);
  const {report,events}=await collect((sql,params)=>d1(env,sql,params));
  const lines=['## FCS paper checks','', '| Coin | As of (UTC) | Graded hours | Cases | Open | Pending exit | Gaps | Current issue |',
    '|---|---|---:|---:|---:|---:|---:|---|'];
  for(const [symbol,r] of Object.entries(report.watches))
    lines.push(`| ${symbol} | ${r.asOf} | ${r.scoredHours} | ${r.n} | ${r.open} | ${r.pending} | ${r.gaps} | ${r.lateIssue?'Late':'On time'} |`);
  lines.push('',...report.issues.map(x=>'- '+x),'');
  console.log(lines.join('\n'));
  if(env.GITHUB_STEP_SUMMARY) writeFileSync(env.GITHUB_STEP_SUMMARY,lines.join('\n'),{flag:'a'});
  if(report.issues.length) process.exitCode=1;
  else writeFileSync(process.argv[2],JSON.stringify(marks(events,Date.now())),{mode:0o600});
}
