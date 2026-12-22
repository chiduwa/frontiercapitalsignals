"""Read replay-entry-study.mjs CSV and write results. All moves in basis points."""
import sys
import numpy as np
import pandas as pd
from pathlib import Path

x=pd.read_csv(sys.argv[1],dtype={'period':str})
dest=Path(sys.argv[2])
keys=['base','quiet','follow','combined']
coins=['BTC','ETH','NEAR','XLM']
assert set(x.coin)==set(coins) and set(x.delay)=={2,5,7}
assert not x.duplicated(['coin','issued','delay']).any()
assert not np.isinf(x[keys].values).any()
group=x.groupby(['coin','issued']).delay.transform('size')
print('Incomplete delay coverage, rows omitted:',len(x[group!=3]))
x=x[group==3].copy()
x['date']=pd.to_datetime(x.issued,unit='ms').dt.floor('D')
out=[]
for sample,subset in [('filtered',x[x.filtered==1]),('all',x),('away',x[(x.filtered==1)&(x.avoid==1)])]:
    for (period,delay),g in subset.groupby(['period','delay']):
        for coin,rows in [('Pooled',g),*g.groupby('coin')]:
            for key in keys:
                z=rows[key].dropna()
                net=z-14
                loss=-net[net<0].sum()
                out.append([sample,period,coin,delay,key,len(rows),len(z),len(rows)-len(z),z.mean(),net.mean(),
                    net.median(),net.quantile(.05),100*(net>0).mean() if len(net) else np.nan,
                    net[net>0].sum()/loss if loss else np.nan,net.sum()/len(rows),
                    (net.sum()-(rows.base-14).sum())/len(rows),(z-28).mean(),(-z-14).mean()])
table=pd.DataFrame(out,columns='sample period coin delay rule cases accepted skipped gross net median p05 positive_pct profit_factor per_case delta_per_case double_cost reverse'.split())
table.to_csv(dest/'entry-results.csv',index=False,float_format='%.5f')
print(table.query("sample=='filtered' and delay==2 and (coin=='Pooled' or period=='2026')").round(2).to_string(index=False))
print(table.query("period=='2026' and coin=='Pooled' and delay!=5")[['sample','delay','rule','accepted','net','per_case']].round(2).to_string(index=False))
# Fixed later sample. Resample calendar days jointly so clusters of simultaneous
# events, serial dependence and days without a signal stay in the comparison.
late=x[(x.filtered==1)&(x.delay==2)&(x.period=='2026')]
days=pd.date_range('2026-01-01','2026-11-30')
rng=np.random.default_rng(20261222)
ix=((rng.integers(len(days),size=(4000,48))[:,:,None]+np.arange(7))%len(days)).reshape(4000,-1)[:,:len(days)]
weights=np.array([np.bincount(i,minlength=len(days)) for i in ix],dtype=float)
estimates,draws=[],[]
for coin,g in [('Pooled',late),*late.groupby('coin')]:
    counts=g.groupby('date').size().reindex(days,fill_value=0)
    den=weights @ counts
    assert den.min()>0 and counts.sum()==len(g)
    net=(g[keys]-14).fillna(0).groupby(g.date).sum().reindex(days,fill_value=0)
    for k in keys[1:]:
        for other in ['flat','base']:
            diff=net[k]-(net.base if other=='base' else 0)
            estimates.append([coin,k,other,diff.sum()/counts.sum()])
            draws.append((weights @ diff)/den)
result=pd.DataFrame(estimates,columns=['coin','rule','vs','bp_per_case'])
sim=np.array(draws).T
sd=sim.std(axis=0,ddof=1)
assert np.all(sd>0)
q=np.quantile(np.abs((sim-result.bp_per_case.values)/sd).max(axis=1),.95)
result['lower']=result.bp_per_case-q*sd
result['upper']=result.bp_per_case+q*sd
result.to_csv(dest/'entry-limits.csv',index=False,float_format='%.5f')
print(result[result.coin=='Pooled'].round(2).to_string(index=False))
print('Above flat:',sum((result.vs=='flat')&(result.lower>0)))

# Post-hoc diagnostic requested in independent review. Hold the number of
# admissions fixed per coin, direction and calendar week. Compare the same
# decision clock on both sides: later rules can only sample still-open setups.
# Replay prices for all still-open alternatives are in the separate control column.
if 'control' in late:
    rng=np.random.default_rng(20261223)
    records=[]
    for rule in keys[1:]:
        control='base' if rule=='quiet' else 'control'
        pool=late.dropna(subset=[control]).copy()
        pool['week']=(pool.date-late.date.min()).dt.days//7
        accepted=pool[rule].notna()
        assert np.allclose(pool[rule][accepted],pool[control][accepted])
        assert accepted.sum()==late[rule].count()
        actual=pool[rule].mean()-14
        draws=np.zeros(4000)
        movable=0
        for _,g in pool.groupby(['coin','side','week']):
            n=g[rule].count()
            if n==0: continue
            v=g[control].values-14
            if len(v)==n:
                draws+=v.sum()
            else:
                movable+=n
                picks=np.argpartition(rng.random((len(draws),len(v))),n-1,axis=1)[:,:n]
                draws+=v[picks].sum(axis=1)
        draws/=accepted.sum()
        records.append([rule,accepted.sum(),movable,actual,draws.mean(),actual-draws.mean(),
                        *np.quantile(draws,[.025,.975]),(1+np.sum(draws>=actual))/(1+len(draws))])
    match=pd.DataFrame(records,columns='rule accepted exchangeable observed random_mean difference random_low random_high p_one_sided'.split())
    print(match.round(3).to_string(index=False))
    match.to_csv(dest/'entry-thinning.csv',index=False,float_format='%.5f')
