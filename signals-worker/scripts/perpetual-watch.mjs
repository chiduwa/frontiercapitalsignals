// Single-pair USD-M watch. The hourly close band (E041) and the separate high/low
// touch levels (E064) answer different questions. Neither predicts direction.
import { monitorCheck } from './watch-confirmation.mjs';
import { volatilityReference, trackScores } from './watch-scores.mjs';
import { profiles, validForecast, validReference, midpoint } from '../watch-profiles.js';
import { phoneOn } from '../push-policy.js';
import { coinMove, hourFactors, levelAt } from './expected-move.mjs';

const H = 3600000, M5 = 300000, DAY = 24 * H;
const floor = (t, step) => Math.floor(t / step) * step;
const iso = t => new Date(t).toISOString();
const hm = t => iso(t).slice(11, 16);
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;

export function createWatch({symbol, model, context, summarize}) {
  if (!Object.hasOwn(profiles,symbol)) throw Error('Unsupported watch');
  const {digits,alerts:n,hit:reached,invalid:failed,expired}=profiles[symbol];
  const past={n,reached,failed,expired};
  const key = symbol.toLowerCase(), feed = key+'-watch';
  const url = 'https://frontiercapitalsignals.com/signals/' + key;
  const price = x => x.toFixed(digits);

  // Reject coercions such as true, [1], hexadecimal strings and Infinity.
  const decimal = v => typeof v==='number' || (typeof v==='string' && /^\d+(?:\.\d+)?$/.test(v)) ? Number(v) : NaN;
  function checked(rows, end, step, count) {
    if (![H,M5].includes(step) || !Number.isSafeInteger(end) || end%step || !Number.isSafeInteger(count) || count<1) throw Error('invalid candle window');
    if (!Array.isArray(rows) || rows.length !== count) throw Error(`missing ${symbol} candles`);
    return rows.map((r, i) => {
      const t = end - step * (count - i);
      if (!Array.isArray(r) || r[0] !== t || r[6] !== t + step - 1) throw Error(`incomplete or misaligned ${symbol} history`);
      const [o,h,l,c,volume] = r.slice(1,6).map(decimal);
      if (![o,h,l,c].every(x => Number.isFinite(x) && x > 0) || h < Math.max(o,c) || l > Math.min(o,c)
          || !(Number.isFinite(volume) && volume>0 && Number.isSafeInteger(r[8]) && r[8]>0)) throw Error(`invalid ${symbol} candle`);
      return {t,o,h,l,c,volume};
    });
  }

  // Frozen through 2024-12-31. Preserve the tick floor and UTC weekend feature.
  function hourlyBand(hours, at) {
    const week = hours.slice(-168);
    if (week.length!==168 || at%H || week.some((b,i)=>b.t!==at-(168-i)*H)) throw Error('missing week');
    const x = week.map(b => Math.log(Math.max(Math.log(b.h / b.l), Math.log1p(model.tick / b.c))));
    const date = new Date(at), hour = date.getUTCHours(), b = model.coefficients;
    const width = Math.exp(b[0] + b[1]*x.at(-1) + b[2]*mean(x.slice(-24)) + b[3]*mean(x)
      + (hour ? b[3 + hour] : 0) + ([0,6].includes(date.getUTCDay()) ? b[27] : 0));
    const ref = hours.at(-1).c, d = model.factor * width;
    return { at, ref, width, lo: ref * Math.exp(-d), hi: ref * Math.exp(d) };
  }

  function forecast(hours, at, factors) {
    // Validate the full model window before using any features.
    const recent=hours.slice(-721);
    if(recent.length!==721 || recent.some((b,i)=>b.t!==at-(721-i)*H)) throw Error('incomplete forecast window');
    const band = hourlyBand(recent, at);
    const { scale4, scale24 } = coinMove(recent, at, factors);
    if (!(scale4 > 0 && scale24 > 0)) throw Error(`unavailable ${symbol} scale`);
    const levels = [4,24].map(n => {
      const side = (p, s) => levelAt(band.ref, n === 4 ? scale4 : scale24, p, s, n);
      return { n, low: side(.2,'low'), high: side(.2,'high'), lower: side(.5,'low'), upper: side(.5,'high') };
    });
    const change = n => 100 * (band.ref / hours.at(-1-n).c - 1);
    const day = change(24), week = change(168);
    const trend = day > 0 && week > 0 ? 'Both up' : day < 0 && week < 0 ? 'Both down' : 'Mixed or flat';
    return { ...band, baseline:volatilityReference(recent), levels, day, week, trend };
  }

  function reference(bars, at) {
    const start = floor(at, 4*H);
    const prev = bars.filter(b => b.t >= start - 4*H && b.t < start);
    if (prev.length !== 48) throw Error('missing reference bars');
    const low = Math.min(...prev.map(b => b.l)), high = Math.max(...prev.map(b => b.h));
    return {start, low, high, mid: (low + high) / 2};
  }

  // Research alerts. A finished candle must come back through the fixed level.
  // Do not chase an already spent move, or imply that a touch is a reversal.
  function signal(bar, ref, at) {
    const {low, high, mid, start} = ref;
    if (bar.t < start || (bar.l <= low && bar.h >= high)) return null;
    const up = bar.l < low && bar.c > low && bar.c > bar.o;
    const down = bar.h > high && bar.c < high && bar.c < bar.o;
    if (!up && !down) return null;
    const sign = up ? 1 : -1, invalid = up ? bar.l : bar.h;
    const room = sign * (mid - bar.c);
    // Inclusive boundaries: e.g. 1.003 - 1 can be slightly below .003.
    const tolerance = 8*Number.EPSILON*bar.c;
    if (room+tolerance < Math.max(Math.abs(bar.c-invalid),.003*bar.c)) return null;
    return { kind: up ? 'Low reclaimed' : 'High rejected', sign, at, until: at + H,
      trigger: bar.c, level: up ? low : high, invalid, target: mid };
  }

  function settle(active, bars, at, processedThrough=0) {
    if (!active) return null;
    // Already observed closes cannot be re-graded after an exchange revision.
    // On a scan gap, still evaluate every previously unseen closing candle.
    const from = Math.max(active.at,processedThrough);
    const end = Math.min(at, active.until);
    const since = bars.filter(b => b.t >= from && b.t < end);
    if (since.length * M5 !== end - from) return {status:'History gap', at};
    for (const b of since) {
      const failed = active.sign * (b.c - active.invalid) <= 0;
      const reached = active.sign * (b.c - active.target) >= -8*Number.EPSILON*b.c;
      if (failed || reached) return {status: failed ? 'Invalidated' : 'Midpoint reached', at:b.t + M5, close:b.c};
    }
    return end === active.until ? {status:'Expired', at:end, close:since.at(-1)?.c} : null;
  }

  // Phone wording. Plain words only: what happened, the next price, what ends it.
  const back = a => a.sign > 0 ? 'back above ' + price(a.level) : 'back under ' + price(a.level);
  const running = a => 'Next mark ' + midpoint(a.target,digits) + ', the middle of the range it came back into.\nIt fails if a 5-minute candle closes at or '
    + (a.sign > 0 ? 'under ' : 'over ') + price(a.invalid) + '. Ends ' + hm(a.until) + ' UTC.';
  const waiting = (now, ref) => now < ref.low ? 'Already under ' + price(ref.low) + '. Watch for a 5-minute candle that closes back above it.'
    : now > ref.high ? 'Already over ' + price(ref.high) + '. Watch for a 5-minute candle that closes back under it.'
    : 'Watch for a dip under ' + price(ref.low) + ' that closes back above it, or a rise over ' + price(ref.high) + ' that closes back under it.';
  const ENDED = {'Midpoint reached':'Setup reached its mark', Invalidated:'Setup failed', Expired:'Setup ran out of time', 'History gap':'Setup closed, data gap'};

  function advance(prev, f, bars, now) {
    const at = floor(now,M5), last = bars.at(-1);
    if (prev && prev.at >= at) return null;
    if (last.t + M5 !== at || f.at !== floor(at,H)) throw Error(`stale ${symbol} watch`);
    const closeAtHour = bars.find(b => b.t + M5 === f.at);
    if (closeAtHour?.c !== f.ref) throw Error(`${symbol} 5m/hour conflict`);
    // Exchange revisions must not move published setup boundaries mid-window.
    const ref = validReference(prev?.ref,at) ? prev.ref : reference(bars,at);
    const stats = { n:0, inside:0, ...prev?.stats };
    const old = prev?.forecast;
    if (old?.at + H === f.at && old.onTime) {
      stats.n++;
      if (f.ref >= old.lo && f.ref <= old.hi) stats.inside++;
    }
    // Only test against forecasts already recorded before this candle opened.
    // Never apply the new hour's levels to the bar which just set them.
    const prior = old?.levels && old.at === floor(last.t,H) ? old : null;
    const anchor = f.at === ref.start && f.onTime ? f.levels[0] : prev?.ref?.start === ref.start ? prev.anchor : null;
    const sent = prev && floor(prev.at,DAY) === floor(at,DAY) ? [...prev.sent] : [];
    let active = prev?.active || null, history = prev?.history || [], title, detail, quiet = false;
    const result = settle(active,bars,at,prev?.at);
    let seen = prev?.ref?.start === ref.start ? [...prev.seen] : [];
    if (result) {
      history = [{...active, result}, ...history].slice(0,30);
      if (active.notify) title = ENDED[result.status];
      detail = 'The ' + hm(active.at) + ' UTC setup (' + back(active) + ') ended at ' + hm(result.at) + ' UTC'
        + (result.close ? ', price ' + price(result.close) : '') + '.\nNothing to act on now.';
      active = null;
    } else if (!active) {
      const s = signal(last,ref,at);
      if (s && !seen.includes(s.sign)) {
        active = s;
        seen.push(s.sign);
        const key = 'setup'+s.sign;
        s.notify = Boolean(prior && !sent.includes(key) && (s.sign > 0 ? last.l <= prior.lo : last.h >= prior.hi));
        if (s.notify) {
          sent.push(key);
          title = 'B' + back(s).slice(1) + (s.sign > 0 ? ' after a dip' : ' after a spike');
          detail = 'Now ' + price(last.c) + '. ' + running(s) + '\nPast ' + past.n + ' alerts like this: ' + past.reached + ' reached the mark, '
            + past.failed + ' failed first, ' + past.expired + ' ran out of time. Watch it, not a trade signal.';
        }
      }
    }
    // A fixed four-hour outer level gets one quiet alert per side per UTC day.
    // Ignore touches on a candle which already has a setup or outcome alert.
    if (!title && prev?.anchor && validReference(prev.ref,last.t) && prev.at === last.t) {
      const {low,high} = prev.anchor;
      const touched = [];
      for (const [side,hit,value] of [['low',last.l <= low,low],['high',last.h >= high,high]]) {
        if (hit && !sent.includes(side)) {
          sent.push(side);
          touched.push([side,price(value)]);
        }
      }
      if (touched.length) {
        quiet = true;
        title = 'Touched ' + touched.map(x => x[1]).join(' and ');
        detail = touched.map(([side,value]) => 'About 1 in 5 four-hour windows reach a ' + side + ' like ' + value).join('. ')
          + '. This window began ' + hm(prev.ref.start) + ' UTC. Now ' + price(last.c) + '.\nA touch does not mean price turns here. '
          + (active ? 'Setup still running, ' + back(active) + '. ' + running(active) : waiting(last.c, ref));
      }
    }
    const audit=trackScores(prev?.audit,old,f);
    const state = {symbol, audit, at, price:last.c, forecast:f, ref, stats, active, history, seen, anchor, sent};
    state.confirmation=monitorCheck(prev,state,last);
    const brief = !prev || floor(prev.at,DAY) !== floor(at,DAY);
    if (!title && !brief) return {state};
    const day = f.levels[1], pct = v => (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    const message = title ? detail : [
      'Now ' + price(last.c) + ' on Binance futures. 24 h ' + pct(f.day) + ', 7 days ' + pct(f.week) + '.',
      active ? 'Setup running, ' + back(active) + '. ' + running(active) : waiting(last.c, ref),
      'Next 24 h: low ' + price(day.low) + ', high ' + price(day.high) + '. Each is reached about 1 day in 5.',
      'The ' + hm(f.at+H) + ' UTC close lands between ' + price(f.lo) + ' and ' + price(f.hi) + ' about 8 times in 10.',
      ...(summarize && f.context ? [summarize(f.context,symbol)] : []),
      'This does not say up or down.'
    ].filter(Boolean).join('\n');
    return {state, push:{title:symbol + ' | ' + (title || 'Daily watch'), message, click:url, priority:title && !quiet ? 'default' : 'low', tags:['chart_with_upwards_trend']}};
  }

  async function getBars(step,end,n,pair=symbol,retry) {
    const interval = step === H ? '1h' : '5m';
    const base = 'https://fapi.binance.com/fapi/v1/klines?symbol=' + pair + 'USDT&interval=' + interval;
    const rows = [];
    for (let start = end - step*n; start < end; start += 1000*step) {
      const limit = Math.min(1000,(end-start)/step);
      const endpoint=base + '&startTime=' + start + '&endTime=' + (start + limit*step - 1) + '&limit=' + limit;
      const readPage=async()=>{
        const res=await fetch(endpoint,{signal:AbortSignal.timeout(6000)});
        if (!res.ok) {
          const err=new Error('Binance '+pair+' '+res.status);
          err.status=res.status;
          throw err;
        }
        return res.json();
      };
      let page;
      try { page=await readPage(); }
      catch (err) {
        // Retry only a transient public read. Never retry throttle responses,
        // bad data, peer failures or any writes. Keep the same candle cutoff.
        const transient = [502,503,504].includes(err.status) || err.name==='TimeoutError' ||
          (err instanceof TypeError && ['ECONNRESET','EAI_AGAIN','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(err.cause?.code));
        if (!transient || pair!==symbol || !retry?.()) throw err;
        console.warn(symbol+' '+interval+' retrying once after '+(err.status || err.name));
        await new Promise(resolve=>setTimeout(resolve,350));
        page=await readPage();
      }
      rows.push(...page);
    }
    return checked(rows,end,step,n);
  }

  // The two writes commit together. Older observations cannot replace a newer
  // watch or queue a stale alert. The relay checks expiry again before posting.
  function statements({state,push}, now) {
    const stamp = iso(state.at);
    const out = [{sql:`INSERT INTO live_quotes(name, observed_at, body) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET observed_at=excluded.observed_at, body=excluded.body
      WHERE excluded.observed_at > live_quotes.observed_at`, params:[feed, stamp, JSON.stringify(state)]}];
    if (push) out.push({sql:`INSERT INTO push_outbox(queued_at, expires_at, body, dedupe_key)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM live_quotes WHERE name=? AND observed_at=?)
      ON CONFLICT(dedupe_key) DO NOTHING`, params:[iso(now),iso(state.at+M5),JSON.stringify(push),key+':'+stamp,feed,stamp]});
    // Select from the winning row, even if a concurrent run attempted to
    // write different observations at the same timestamp.
    if(state.confirmation?.events?.length) out.push({sql:`INSERT INTO watch_entry_observations
      (symbol,setup_ms,phase,observed_ms,version,detail)
      SELECT ?,json_extract(e.value,'$.setup'),json_extract(e.value,'$.phase'),
             json_extract(q.body,'$.at'),1,json_extract(e.value,'$.detail')
      FROM live_quotes q,json_each(q.body,'$.confirmation.events') e
      WHERE q.name=? AND q.observed_at=?
      ON CONFLICT(symbol,setup_ms,version,phase) DO NOTHING`,params:[symbol,feed,stamp]});
    return out;
  }

  async function run({read,write,clock=Date.now,load,loud=phoneOn('five-minute-watch')}) {
    const now = clock(), at = floor(now,M5), hour = floor(at,H);
    if (now-at > 90000) throw Error(`${symbol} scan too late`);
    // Budget one retry across all pages. Leave time for D1 before the
    // 50-second systemd timeout and stay within the 90-second freshness gate.
    let retried=false;
    const retry=()=>{
      if (retried || clock()>Math.min(now+35000,at+80000)) return false;
      retried=true;
      return true;
    };
    load ??= (step,end,n,pair)=>getBars(step,end,n,pair,retry);
    let prev = await read();
    if (prev && (prev.symbol ?? 'NEAR') !== symbol) throw Error('Wrong watch state');
    if (prev?.at > at) throw Error('watch clock behind latest observation');
    if (prev?.at === at) return;
    if (prev && (!Number.isSafeInteger(prev.at) || prev.at%M5)) throw Error('bad watch timestamp');
    if (prev && !validForecast(prev.forecast,prev.at)) {
      // Preserve the ledger, but neither score nor reuse damaged levels.
      prev={...prev,forecast:{at:floor(prev.at,H),onTime:false},anchor:null};
    }
    let factors = prev?.factors, f = prev?.forecast;
    if (f?.at !== hour || !f.levels) {
      const refresh = factors?.day !== floor(hour,DAY) || !Array.isArray(factors?.values) ||
        factors.values.length!==24 || factors.values.some(v=>!Number.isFinite(v)||v<=0);
      const hours = await load(H,hour,refresh ? 8761 : 721);
      if (refresh) factors = {day:floor(hour,DAY), values:hourFactors(hours)};
      f = {...forecast(hours,hour,factors.values), onTime:at===hour};
      if (context) f.context = await context(hours, hour, load, symbol);
    }
    if (!validForecast(f,at)) throw Error('invalid watch forecast');
    const bars = await load(M5,at,96);
    const output = advance(prev,f,bars,now);
    output.state.factors = factors;
    const done = clock();
    if (done-at > 90000 || done < now) throw Error(`${symbol} inputs expired`);
    await write(statements(loud ? output : {state:output.state},done));   // muted: recorded and shown, not queued
    return output;
  }

  async function main() {
    const {d1,d1Batch} = await import('./d1-client.mjs');
    const env = process.env;
    if (phoneOn('five-minute-watch') && !env.NTFY_TOPIC) throw Error(`${symbol} watch needs the FCS phone channel`);
    const result = await run({
      read:async () => JSON.parse((await d1(env,"SELECT body FROM live_quotes WHERE name=?",[feed]))[0]?.body || 'null'),
      write:rows => d1Batch(env,rows),
      loud:phoneOn('five-minute-watch')
    });
    console.log(result ? symbol+' ' + iso(result.state.at) + ' ' + (result.push ? result.push.title + (phoneOn('five-minute-watch') ? '' : ' (page only)') : 'watching') : symbol+' already recorded');
  }

  return {checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run, main};
}
