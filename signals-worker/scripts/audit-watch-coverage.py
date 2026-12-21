"""Simultaneous descriptive confidence bands. Pipe audit-watch-intervals.mjs CSV to stdin."""
import sys
import numpy as np
import pandas as pd

data = pd.read_csv(sys.stdin)
days = 699
if set(data.symbol) != {'BTC','ETH','NEAR','XLM'} or len(data)!=days*24*4:
    raise ValueError('Incomplete universe')
if (not data.regime.isin(['regular','busy','calm']).all()
        or not data[['below','above']].isin([0,1]).all().all()
        or (data.above+data.below>1).any()
        or not np.isfinite(data[['loss','naive']]).all().all()):
    raise ValueError('Invalid score row')
rng = np.random.default_rng(20261221)
# Paired circular 7-day blocks preserve same-hour co-movement across symbols.
starts = rng.integers(days, size=(4000, 100))
indices = ((starts[:, :, None] + np.arange(7)) % days).reshape(len(starts), -1)[:, :days]
weights = np.array([np.bincount(i, minlength=days) for i in indices], dtype=float)
rows, draws = [], []
for sym, g in data.groupby('symbol'):
    assert np.array_equal(g.issue, 1735689600000 + np.arange(days * 24) * 3600000)
    groups = {'all': np.ones(len(g), dtype=bool)}
    groups.update({tag: g.regime == tag for tag in ('calm', 'regular', 'busy')})
    groups.update({f'{h:02d} UTC': (g.issue // 3600000) % 24 == h for h in range(24)})
    for name, mask in groups.items():
        mask = np.asarray(mask)
        if mask.sum() < 500:
            continue
        variables = {'coverage': 100 * (1 - g.below - g.above)}
        if name == 'all':
            variables.update(below=100*g.below, above=100*g.above, score_gap=g.loss-g.naive)
            print(sym, 'mean loss', round(g.loss.mean(), 3), 'baseline', round(g.naive.mean(), 3),
                  'improvement %', round(100*(1-g.loss.sum()/g.naive.sum()), 2))
        n = mask.reshape(days,24).sum(axis=1)
        den = weights @ n
        assert den.min() > 0
        for metric, x in variables.items():
            total = (np.array(x)*mask).reshape(days,24).sum(axis=1)
            rows.append((sym, name, metric, n.sum(), total.sum()/n.sum()))
            draws.append((weights @ total)/den)
df = pd.DataFrame(rows,columns=['coin','bucket','metric','n','estimate'])
sim = np.array(draws).T
sd = sim.std(axis=0,ddof=1)
crit = np.quantile(np.abs((sim-df.estimate.values)/sd).max(axis=1),.95)
df['low'],df['high'] = df.estimate-crit*sd, df.estimate+crit*sd
null = df.metric.map({'coverage':80,'below':10,'above':10,'score_gap':0})
df['flag'] = (df.low>null)|(df.high<null)
print('tests',len(df),'critical value',round(crit,3))
print(df[(df.bucket=='all')|df.flag|df.bucket.isin(['busy','calm','regular'])].round(3).to_string(index=False))
if len(sys.argv)>1:
    df.to_csv(sys.argv[1],index=False,float_format='%.5f')
