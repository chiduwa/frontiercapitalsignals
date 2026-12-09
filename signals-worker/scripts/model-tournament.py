#!/usr/bin/env python3
"""Per-asset model tournament (model-tournament-v1).

Asked 2026-09-23: let the learning model get better at predicting and timing
from everything we log, "even if that means creating/generating its own models
per asset", and "learn how to weigh each data/information per asset".

Every always-tracked asset has five slots -- direction at 1 and 7 days, move
size at 1 and 7 days, and timing (which 4-hour firing of the day after next is
cheapest) -- plus one pooled slot per target across all of them. Each slot has
an incumbent (production's current method, or a model that has since earned
its place) and up to six challengers. Every challenger is fitted per asset,
so it learns that asset's own weights; the weekly generator proposes
challengers built from different groups of inputs, so the inputs themselves
compete per asset.

The one rule that makes a self-generating search safe: NOTHING IS PROMOTED ON
THE DATA THAT CHOSE IT. The generator may rank candidates on history, but a
challenger replaces the incumbent only on forecasts it logged before their
outcomes existed (model_forecasts), through a test that stays valid however
often it is checked: a betting e-process on the paired loss difference,
promotion when it reaches 1/alpha_j (Ville's inequality), with alpha spent
across challengers in admission order. A champion that stops beating what it
replaced is demoted the same way. The error bound is per slot and assumes
nonpositive conditional mean loss differences. Direction and timing use
fixed mathematical bounds; unbounded QLIKE remains measurement-only until
a valid test is supplied (bounded-loss-v2, 2026-10-08). Historical clipping
is used only to rank candidates, never as promotion evidence.

Research only in the sense that matters: this writes forecasts and a
registry, and places nothing. Downstream use of a champion is gated by the
reader (build-signals marks it actionable only once promoted).
"""
import argparse, hashlib, importlib.util, json, math, sys, time, warnings
from pathlib import Path
import numpy as np

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('tracked_research', HERE / 'tracked-research.py')
tr = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(tr)

VERSION = 'model-tournament-v1'
POOLED = '*'
SLOTS = (('direction', 1), ('direction', 7), ('magnitude', 1), ('magnitude', 7), ('timing', 2))
# Stocks (2026-09-24): horizons in trading sessions, no timing slot (the spot
# bot buys crypto), and their own pooled slot -- a stock is never pooled with
# a coin.
SLOTS_BY_CLASS = {'crypto': SLOTS, 'stock': (('direction', 1), ('direction', 5), ('magnitude', 1), ('magnitude', 5))}
POOLED_BY_CLASS = {'crypto': POOLED, 'stock': '*stock'}
TRAIN_MAX = 730              # matured labels a fit may use
ALPHA = 0.05                 # per slot, spent over challengers in admission order
DEMOTE_E = 20.0              # a champion worse than its fallback at e >= 20 is demoted
RETIRE_E = 20.0              # a challenger worse than the incumbent at e >= 20 is retired
MIN_FORWARD = {1: 60, 7: 20, 2: 60, 5: 20}
MAX_FORWARD = {1: 540, 7: 80, 2: 540, 5: 100}
LIVE_CHALLENGERS = 6
ADMIT_PER_RUN = 2
LAMBDAS = np.array([0.05, 0.1, 0.2, 0.35, 0.5])
BURN_IN = 10                 # paired outcomes that only set the scale
SCREEN_DAYS = 360            # history the generator ranks candidates on
FIRINGS = 6                  # 4-hour slots per UTC day: 00, 04, ... 20
PROMOTION_RULE = 'bounded-loss-v2'
# Fixed bounds on each loss difference, known BEFORE any outcome. QLIKE has
# no finite bound: it keeps learning, but cannot use this mean test to promote.
LOSS_DIFFERENCE_BOUNDS = {'direction': 1.0, 'timing': -math.log(1e-9)}

LAGS = [f'returnLag{k}' for k in range(10)]
GROUPS = {
    'momentum': ['return1', 'return5', 'return20', 'return60', 'trendGap', 'momentumAcceleration',
                 'drawdownFromHigh', 'rangePosition'],
    'volatility': ['volRatio', 'volOfVol', 'downsideShare', 'dailyVol', 'intradayRange', 'dwellShare'],
    'volume': ['volumeRatio', 'volumeTrend'],
    'market': ['market5', 'market20', 'relative5', 'beta60'],
    'lags': LAGS,
    'derivatives': ['oiChange1', 'oiChange7', 'oiPercentile', 'oiPriceDivergence', 'takerRatio',
                    'accountLsChange', 'oiQuantityChange1', 'topTraderPosition'],
    'funding': ['fundingRank'],
    'liquidity': ['bookImbalance', 'logDepth'],
    'supply': ['supplyGrowth30', 'supplyOverhang'],
    # Lab E052 / DECISIONS L41 (a), 2026-12-09: where today's range and the week's box sit in the past year.
    'squeeze': ['squeezeRank1', 'squeezeRank7', 'squeezeFlag7', 'squeezeVsNormal7'],
}
# Fixed list, not list(GROUPS): "every input group" specs keep the model ids they were registered under when a
# new group (squeeze, 2026-12-09) joins the menu.
ALL_GROUPS = ['momentum', 'volatility', 'volume', 'market', 'lags', 'derivatives', 'funding', 'liquidity', 'supply',
              'leaders', 'calendar']
DAY = np.timedelta64(1, 'D')


def day(s): return np.datetime64(s, 'D')
def iso(d): return str(np.datetime64(d, 'D'))
def add_days(s, n): return iso(day(s) + n * DAY)


# ------------------------------------------------------------------ specs

def model_id(spec):
    body = json.dumps({k: spec[k] for k in ('target', 'family', 'params')}, sort_keys=True)
    return f"{spec['target']}:{spec['family']}:{hashlib.sha1(body.encode()).hexdigest()[:8]}"


def make(target, family, **params):
    spec = {'target': target, 'family': family, 'params': params}
    spec['id'] = model_id(spec)
    return spec


BENCHMARKS = {
    'direction': make('direction', 'baseRate'),
    'magnitude': make('magnitude', 'scale', source='trailing', calibrated=False),
    'timing': make('timing', 'uniform'),
}


def candidate_grid(target):
    """What the generator may propose. Ordered, finite, and every entry is
    fitted per asset -- the weights are learned, the menu is not."""
    if target == 'direction':
        sets = [['momentum'], ['momentum', 'calendar'], ['momentum', 'volume', 'volatility'],
                ['derivatives', 'funding'], ['derivatives', 'funding', 'momentum'], ['leaders'],
                ['lags', 'calendar'], ['market', 'momentum'], ALL_GROUPS]
        grid = [make('direction', 'logistic', C=c, groups=g) for g in sets for c in (0.03, 0.3)]
        grid += [make('direction', 'lightgbm', groups=g) for g in (['momentum', 'volatility', 'volume'], ALL_GROUPS)]
        return grid
    if target == 'magnitude':
        grid = [make('magnitude', 'scale', source=s, calibrated=c)
                for s in ('garchWeekday', 'garch', 'harWeekday', 'ewma', 'harEqual', 'trailing')
                for c in (True, False) if not (s == 'trailing' and not c)]
        grid += [make('magnitude', 'harx', groups=g) for g in
                 ([], ['volume'], ['volatility'], ['derivatives', 'funding'], ['market'], ['calendar'])]
        # Squeeze inputs (lab E052, L41 a): ranked on history by the weekly generator like every other entry;
        # only forward forecasts can promote them. With weekday, the one input E052 Part B found helps size.
        grid += [make('magnitude', 'harx', groups=g) for g in (['squeeze'], ['squeeze', 'calendar'])]
        # Calibrated toward the asset's class (2026-09-27, docs/MODEL_OVERFITTING.md).
        # The per-asset factor above is one mean over up to 730 fat-tailed
        # ratios, and measured walk-forward it is mostly noise: the
        # empirical-Bayes weight an asset's own factor earns is 0.27-0.44 for
        # GARCH and zero for HAR, EWMA and trailing volatility. These shrink it
        # by that weight instead; they still have to win forward to be promoted.
        grid += [make('magnitude', 'scale', source=s, calibrated='shrunk')
                 for s in ('garchWeekday', 'garch', 'harWeekday', 'ewma', 'harEqual', 'trailing')]
        return grid
    grid = [make('timing', 'firingFrequency', window=n, weekday=w) for n in (30, 90, 365) for w in (False, True)]
    # The arcsine law (2026-09-28, docs/CLASSIC_MODELS.md): where a random
    # walk's low falls among six equally spaced opens, exactly, for any
    # symmetric step distribution. On 13,357 coin-days it beat every window
    # count above with no history at all; the coin's own record, as a
    # Dirichlet update on it, adds very little.
    grid += [make('timing', 'arcsine'), make('timing', 'arcsine', kappa=100, halfLife=120)]
    return grid


SOURCE_LABELS = {'trailing': 'trailing volatility', 'garchWeekday': 'GARCH + weekday', 'garch': 'GARCH',
                 'harWeekday': 'seasonal HAR', 'ewma': 'EWMA', 'harEqual': 'HAR'}


def describe(spec):
    """The plain-language name the dashboard shows."""
    f, p = spec['family'], spec['params']
    groups = lambda: ', '.join(p.get('groups') or []) if len(p.get('groups') or []) < len(ALL_GROUPS) else 'every input group'
    if f == 'baseRate': return 'base rate (no skill)'
    if f == 'logistic': return f"logistic on {groups()} ({'strong' if p['C'] < 0.1 else 'light'} shrinkage)"
    if f == 'lightgbm': return f"boosted trees on {groups()}"
    if f == 'scale':
        name = SOURCE_LABELS[p['source']]
        cal = ', calibrated toward its class' if p.get('calibrated') == 'shrunk' else (', calibrated' if p.get('calibrated') else '')
        return name + cal + (' (production)' if spec == BENCHMARKS['magnitude'] else '')
    if f == 'harx': return 'HAR regression' + (f" + {groups()}" if p.get('groups') else '')
    if f == 'lstm': return 'LSTM on the 30-day sequence'
    if f == 'uniform': return 'no firing preferred'
    if f == 'firingFrequency': return f"cheapest-firing frequency, {p['window']} days" + (', by weekday' if p['weekday'] else '')
    if f == 'arcsine':
        return 'random-walk low (arcsine law)' + (f", updated by the coin's record ({p['halfLife']}-day half-life)" if p.get('kappa') else '')
    return f


# ------------------------------------------------------------- features

def names_for(groups, rows):
    names = []
    for g in groups:
        if g == 'leaders':
            names += sorted({k for k in (rows[0]['values'] if rows else {}) if k.startswith('leader_')})
        elif g != 'calendar':
            names += GROUPS[g]
    return names


def calendar_block(rows):
    out = []
    for r in rows:
        wd = int(r['values'].get('weekday') or 0); m = int(r['values'].get('month') or 1)
        out.append([1.0 if wd == k else 0.0 for k in range(7)] + [math.sin(2 * math.pi * m / 12), math.cos(2 * math.pi * m / 12)])
    return np.array(out, dtype=float).reshape(len(rows), 9)


CAL_NAMES = [f'weekday:{k}' for k in range(7)] + ['month:sin', 'month:cos']


def design(train, test, groups):
    """tracked-research.transform, keeping column names so weights can be
    reported: fields measured < 25 times in TRAIN dropped, train-median fill,
    one missing indicator per kept field, train-only standardization."""
    names = names_for(groups, train)
    a, b = tr.matrix(train, names), tr.matrix(test, names)
    keep = np.sum(np.isfinite(a), axis=0) >= 25 if names else np.zeros(0, dtype=bool)
    kept = [n for n, k in zip(names, keep) if k]
    a, b = a[:, keep], b[:, keep]
    med = np.nanmedian(np.where(np.isfinite(a), a, np.nan), axis=0) if kept else np.zeros(0)
    fill = lambda x: np.c_[np.where(np.isfinite(x), x, med), (~np.isfinite(x)).astype(float)]
    a, b = fill(a), fill(b)
    cols = kept + [f'{n}:missing' for n in kept]
    if 'calendar' in groups:
        a, b = np.c_[a, calendar_block(train)], np.c_[b, calendar_block(test)]
        cols += CAL_NAMES
    if a.shape[1] == 0:
        return np.zeros((len(train), 0)), np.zeros((len(test), 0)), []
    mu, sd = a.mean(axis=0), a.std(axis=0); sd = np.where(sd > 1e-8, sd, 1.0)
    return np.clip((a - mu) / sd, -8, 8), np.clip((b - mu) / sd, -8, 8), cols


def matured(rows, asof, n=TRAIN_MAX):
    """Labels whose outcome was known at the close of `asof`."""
    return [r for r in rows if r['target'] is not None and r['targetDate'] <= asof][-n:]


# ------------------------------------------------------------ families

def base_sigma(row, source, h):
    v = row['values']; g = lambda k: row.get(k)
    if source == 'trailing': s = v.get('dailyVol')
    elif source == 'ewma': s = v.get('ewmaVol')
    elif source == 'harEqual':
        parts = [v.get(k) for k in ('harDaily', 'harWeek', 'harMonth')]
        s = sum(parts) / 3 if all(p is not None and math.isfinite(p) for p in parts) else None
    else:
        pct = {'garch': g('garchPct'), 'garchWeekday': g('garchWeekdayPct'), 'harWeekday': g('harWeekdayPct')}[source]
        return math.log1p(pct / 100) if pct is not None and pct > -100 else None
    return s * math.sqrt(h) if s is not None and math.isfinite(s) and s > 0 else None


def log_move(r): return math.log1p(r['target'] / 100)


_seq = None


def sequence_study():
    """tracked-sequence-research.py, loaded on first use: the LSTM a screened
    candidate runs IS the study's network, not a lookalike."""
    global _seq
    if _seq is None:
        sp = importlib.util.spec_from_file_location('tracked_sequence_research', HERE / 'tracked-sequence-research.py')
        _seq = importlib.util.module_from_spec(sp); sp.loader.exec_module(_seq)
    return _seq


def fit_lstm_magnitude(train, test, h):
    """Move size from the 30-day sequence (return, |return|, volume against its
    20-day mean), by the study's own two-head LSTM (fit_lstm): trained on the
    matured rows before the last 60 (20 at longer horizons), early-stopped on
    those 60, as the archive-wide screen ran it. Its |move| forecast becomes a
    volatility by the one constant that minimizes QLIKE over the training
    window, c^2 = mean(r^2 / m^2) -- the same calibration the `scale` family
    uses -- with m floored at a tenth of the median move so no row divides by
    zero. Deterministic on CPU for a fixed seed.

    Not in the weekly grid: screening it on every asset would take hours. It
    enters a slot only as a SCREENED candidate, one that already beat GARCH +
    weekday out of sample, in both halves, after correcting across the whole
    archive (docs/SEQUENCE_MODELS.md). The forward record decides the rest."""
    s = sequence_study()
    valn = 60 if h == 1 else 20
    fit, val = train[:-valn], train[-valn:]
    fit = [r for r in fit if r['targetDate'] < val[0]['date']]
    y, yv = np.array([r['target'] for r in fit]), np.array([r['target'] for r in val])
    everything = s.sequences(fit + val + test)
    _, m = s.fit_lstm(s.sequences(fit), (y > 0).astype(float), abs(y), s.sequences(val), (yv > 0).astype(float), abs(yv),
                      everything)
    # |move| in percent -> log units, floored.
    m = np.log1p(np.asarray(m, dtype=float) / 100)
    seen = fit + val
    floor = 0.1 * float(np.median([abs(log_move(r)) for r in seen]))
    m = np.maximum(m, max(floor, 1e-6))
    c = math.sqrt(float(np.mean([log_move(r) ** 2 for r in seen] / m[:len(seen)] ** 2)))
    return [{'sigma': float(c * x)} for x in m[len(seen):]], None


def log_scale_estimate(train, source, h):
    """(log k, variance of log k, labels) for the QLIKE-optimal variance
    factor k = mean(log-move^2 / sigma^2) over one asset's matured labels, or
    None under 30. The variance is the delta-method one, with overlapping
    multi-day labels counted once per h."""
    rr = [log_move(r) ** 2 / s ** 2 for r in train for s in [base_sigma(r, source, h)] if s]
    if len(rr) < 30: return None
    a = np.array(rr); k = float(a.mean())
    if not k > 0: return None
    return (math.log(k), float(a.var(ddof=1) / max(len(a) / h, 2)) / (k * k), len(a))


def pool_scales(estimates):
    """(mu, tau2): the class's log factor and the between-asset variance of
    it (DerSimonian-Laird), from each asset's estimate. None under 3 assets.
    tau2 = 0 means assets differ by no more than sampling noise."""
    est = [e for e in estimates if e and e[1] > 0]
    if len(est) < 3: return None
    y = np.array([e[0] for e in est]); v = np.array([e[1] for e in est])
    w = 1 / v; mu0 = float(np.sum(w * y) / np.sum(w))
    q = float(np.sum(w * (y - mu0) ** 2)); c = float(np.sum(w) - np.sum(w ** 2) / np.sum(w))
    tau2 = max(0.0, (q - (len(y) - 1)) / c) if c > 0 else 0.0
    wt = 1 / (v + tau2)
    return (float(np.sum(wt * y) / np.sum(wt)), tau2)


def shrunk_scale(own, pool):
    """sqrt of the variance factor: the asset's own log factor pulled toward
    its class by the weight its own precision earns, tau2 / (tau2 + se2).
    Without a pool it is the asset's own factor; without enough labels of its
    own, the class's."""
    if pool is None: return math.sqrt(math.exp(own[0])) if own else 1.0
    mu, tau2 = pool
    if own is None: return math.sqrt(math.exp(mu))
    y, se2, _ = own
    w = tau2 / (tau2 + se2) if tau2 + se2 > 0 else 0.0
    return math.sqrt(math.exp(mu + w * (y - mu)))


def fit_predict(spec, train, test, h, klines=None, pool=None):
    """(forecasts for `test`, weights or None). Only `train` is ever fitted on;
    `pool` is the class's calibration estimate from labels matured by the same
    date (Tournament.calibration_pool), used only by shrunk calibration."""
    fam, p = spec['family'], spec['params']
    if spec['target'] == 'direction':
        u = np.array([r['target'] > 0 for r in train], dtype=float)
        if fam == 'baseRate' or len(train) < 60 or u.min() == u.max():
            return [{'pUp': float((u.sum() + 1) / (len(u) + 2))} for _ in test], None
        x, xt, cols = design(train, test, p['groups'])
        if x.shape[1] == 0:
            return [{'pUp': float((u.sum() + 1) / (len(u) + 2))} for _ in test], None
        warnings.filterwarnings('ignore')
        if fam == 'logistic':
            from sklearn.linear_model import LogisticRegression
            m = LogisticRegression(C=p['C'], max_iter=2000).fit(x, u)
            return [{'pUp': float(q)} for q in m.predict_proba(xt)[:, 1]], dict(zip(cols, map(float, m.coef_[0])))
        if fam == 'lightgbm':
            import lightgbm as lgb
            valn = 60 if h == 1 else 20
            fit_rows, val_rows = train[:-valn], train[-valn:]
            fit_rows = [r for r in fit_rows if r['targetDate'] < val_rows[0]['date']]
            make_m = lambda n: lgb.LGBMClassifier(n_estimators=n, num_leaves=7, min_child_samples=30, learning_rate=0.03,
                                                  subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=1.0,
                                                  random_state=7, n_jobs=1, verbose=-1)
            m = make_m(400)
            uf = np.array([r['target'] > 0 for r in fit_rows], dtype=float); uv = np.array([r['target'] > 0 for r in val_rows], dtype=float)
            if len(fit_rows) >= 60 and uf.min() != uf.max():
                xf, xv, _ = design(fit_rows, val_rows, p['groups'])
                m.fit(xf, uf, eval_set=[(xv, uv)], callbacks=[lgb.early_stopping(40, verbose=False)])
                best = max(10, int(m.best_iteration_ or 400))
            else:
                best = 50
            full = make_m(best).fit(x, u)
            gain = full.booster_.feature_importance(importance_type='gain')
            return [{'pUp': float(q)} for q in full.predict_proba(xt)[:, 1]], dict(zip(cols, map(float, gain)))
        raise ValueError(fam)

    if spec['target'] == 'magnitude':
        if fam == 'scale':
            src = p['source']
            c = 1.0
            if p.get('calibrated') == 'shrunk':
                c = shrunk_scale(log_scale_estimate(train, src, h), pool)
            elif p.get('calibrated'):
                ratios = [log_move(r) ** 2 / s ** 2 for r in train for s in [base_sigma(r, src, h)] if s]
                c = math.sqrt(float(np.mean(ratios))) if len(ratios) >= 30 else 1.0
            out = []
            for r in test:
                s = base_sigma(r, src, h) or base_sigma(r, 'trailing', h)
                out.append({'sigma': float(s * c) if s else None})
            return out, None
        if fam == 'lstm':
            # Without the 30-day window there is no LSTM forecast -- never a
            # stand-in logged under its name.
            seq_rows = [r for r in train if r.get('sequence')]
            if len(seq_rows) < 150 or not all(r.get('sequence') for r in test):
                return [{'sigma': None} for _ in test], None
            return fit_lstm_magnitude(seq_rows, test, h)
        if fam == 'harx':
            parts = ('harDaily', 'harWeek', 'harMonth')
            ok = lambda r: all((r['values'].get(k) or 0) > 0 for k in parts)
            tr_rows = [r for r in train if ok(r)]
            if len(tr_rows) < 60:
                return fit_predict(BENCHMARKS['magnitude'], train, test, h)[0], None
            har_raw = lambda rs: np.array([[math.log(r['values'][k] * math.sqrt(h)) for k in parts] for r in rs]).reshape(len(rs), 3)
            hm, hs = har_raw(tr_rows).mean(axis=0), har_raw(tr_rows).std(axis=0)
            hs = np.where(hs > 1e-8, hs, 1.0)
            # Standardized like every other input, so the weights compare.
            har = lambda rs: (har_raw(rs) - hm) / hs
            x, xt, cols = design(tr_rows, test, p['groups'])
            xa = np.c_[np.ones(len(tr_rows)), har(tr_rows), x]
            floor = (0.1 * np.median([abs(log_move(r)) for r in tr_rows])) ** 2 + 1e-12
            y = np.array([math.log(log_move(r) ** 2 + floor) for r in tr_rows])
            reg = np.eye(xa.shape[1]) * 2.0; reg[0, 0] = 0
            beta = np.linalg.solve(xa.T @ xa + reg, xa.T @ y)
            fitted = np.exp(xa @ beta)
            c = float(np.mean([log_move(r) ** 2 for r in tr_rows] / fitted))
            out = []
            for i, r in enumerate(test):
                if not ok(r):
                    s = base_sigma(r, 'trailing', h); out.append({'sigma': float(s) if s else None}); continue
                xr = np.r_[1.0, har([r])[0], xt[i]]
                out.append({'sigma': float(math.sqrt(math.exp(xr @ beta) * c))})
            return out, dict(zip(['har:day', 'har:week', 'har:month'] + cols, map(float, beta[1:])))
        raise ValueError(fam)

    # timing: `train` and `test` are firing-day records, not feature rows.
    if fam == 'uniform':
        return [{'probs': [1.0 / FIRINGS] * FIRINGS} for _ in test], None
    if fam == 'arcsine':
        probs = arcsine_law()
        if p.get('kappa') and train:
            # Dirichlet update: the law is worth `kappa` days of evidence, and
            # the coin's own cheapest firings count with a fading weight.
            last = day(train[-1]['date'])
            w = np.array([0.5 ** (float((last - day(d['date'])) / DAY) / p['halfLife']) for d in train])
            counts = np.zeros(FIRINGS); np.add.at(counts, [d['cheapest'] for d in train], w)
            probs = (counts + p['kappa'] * probs) / (counts.sum() + p['kappa'])
        return [{'probs': [float(v) for v in probs]} for _ in test], None
    if fam == 'firingFrequency':
        window, by_weekday = p['window'], p['weekday']
        recent = train[-window:]
        counts = np.bincount([d['cheapest'] for d in recent], minlength=FIRINGS).astype(float)
        base = (counts + 1) / (counts.sum() + FIRINGS)
        out = []
        for t in test:
            probs = base
            if by_weekday:
                same = [d['cheapest'] for d in train if d['weekday'] == t['weekday']][-max(8, window // 7):]
                cw = np.bincount(same, minlength=FIRINGS).astype(float) if same else np.zeros(FIRINGS)
                probs = (cw + 10 * base) / (cw.sum() + 10)
            out.append({'probs': [float(v) for v in probs]})
        return out, None
    raise ValueError(fam)


def loss(target, forecast, outcome):
    if target == 'direction':
        p = min(max(forecast['pUp'], 1e-6), 1 - 1e-6)
        return (p - (1.0 if outcome > 0 else 0.0)) ** 2
    if target == 'magnitude':
        s = forecast.get('sigma')
        if not s or s <= 0: return None
        r = math.log1p(outcome / 100)
        return r * r / (s * s) + math.log(s * s)  # QLIKE: proper for a variance forecast
    return -math.log(max(forecast['probs'][int(outcome)], 1e-9))


def arcsine_law(n=FIRINGS):
    """P(the lowest of n equally spaced points of a driftless random walk is
    the k-th): C(2k, k) C(2(n-1-k), n-1-k) / 4^(n-1), the discrete arcsine law
    (Sparre Andersen). It holds for ANY symmetric continuous step distribution,
    so fat tails and volatility do not change it. For six 4-hour opens:
    24.6%, 13.7%, 11.7%, 11.7%, 13.7%, 24.6%. The same law makes the first and
    last opens the dearest just as often, so it says which slot is lowest, not
    that any slot is cheaper on average (docs/CLASSIC_MODELS.md)."""
    m = n - 1
    return np.array([math.comb(2 * k, k) * math.comb(2 * (m - k), m - k) / 4 ** m for k in range(n)])


# ----------------------------------------------------------- timing data

def firing_days(klines):
    """UTC days with all six 4-hour opens -> the index of the cheapest open,
    the firing the spot bot would have bought at."""
    by = {}
    for t, o in klines:
        d = np.datetime64(int(t), 'ms').astype('datetime64[D]')
        slot = int((np.datetime64(int(t), 'ms') - d.astype('datetime64[ms]')) / np.timedelta64(4, 'h'))
        by.setdefault(iso(d), {})[slot] = float(o)
    out = []
    for d in sorted(by):
        s = by[d]
        if len(s) == FIRINGS and all(v > 0 for v in s.values()):
            out.append({'date': d, 'weekday': int((day(d).astype('int64') + 4) % 7), 'cheapest': int(min(s, key=s.get))})
    return out


def timing_known(days, asof):
    return [d for d in days if d['date'] <= asof]


# --------------------------------------------------------------- e-process

def scaled(diffs):
    """Robust historical SCREEN ranking only, never promotion evidence.
    Clipping a skewed zero-mean difference can make its mean positive.
    Predictable scaling does not repair that change of hypothesis."""
    out, hist = [], []
    for d in diffs:
        if len(hist) >= BURN_IN:
            s = max(float(np.std(hist)), 1e-12)
            out.append(max(-1.0, min(1.0, d / (3 * s))))
        else:
            out.append(None)
        hist.append(d)
    return out


def bounded_differences(diffs, target):
    bound = LOSS_DIFFERENCE_BOUNDS.get(target)
    if bound is None: return [None] * len(diffs)
    # A violated mathematical bound is corrupt evidence, not a value to clip.
    # Abort the comparison rather than selecting which outcomes to count.
    if any(not math.isfinite(d) or abs(d) > bound for d in diffs):
        return [None] * len(diffs)
    return [d / bound for d in diffs]


def e_value(xs):
    """Mixture betting e-process for H0: E[x_t | past] <= 0. Under H0 it is a
    nonnegative supermartingale, so P(ever >= 1/a) <= a however often read."""
    logs = np.zeros(len(LAMBDAS)); n = 0
    for x in xs:
        if x is None: continue
        logs += np.log1p(LAMBDAS * x); n += 1
    return float(np.mean(np.exp(logs))), n


def alpha_for(index):
    return ALPHA * 6 / (math.pi ** 2 * index ** 2)


def call_metrics(pairs):
    """Precision, NPV, sensitivity and specificity of a direction model's
    forward calls ("up" when P(up) > 0.5), from (pUp, realized return) pairs,
    with the up-rate they have to be read against. Asked 2026-10-06; studied in
    docs/DAY_ZONE_METHODS_AND_CONFUSION.md. A READOUT, never a promotion
    criterion, because on 1.58M walk-forward forecasts (80 assets, 21 models):
      - sensitivity and specificity mostly measure how often a model says
        "up" (stock models: 75% of the time, so 0.75 / 0.25 in both halves);
        maximizing either picks a model that always says up, or never does;
      - precision - up-rate and NPV - down-rate share one numerator
        (TP.TN - FP.FN), so they always have the same sign: no model is good
        at up calls and bad at down calls against the base rate;
      - picking each asset's model by any of them gave worse probabilities
        than picking by Brier, and no money after costs.
    Informedness (sensitivity + specificity - 1) is 0 for any no-skill model
    at any threshold, so it is the one honest single number here."""
    n = len(pairs)
    if not n: return None
    tp = sum(1 for p, r in pairs if p > 0.5 and r > 0); fp = sum(1 for p, r in pairs if p > 0.5 and r <= 0)
    tn = sum(1 for p, r in pairs if p <= 0.5 and r <= 0); fn = n - tp - fp - tn
    div = lambda a, b: round(a / b, 4) if b else None
    sens, spec = div(tp, tp + fn), div(tn, tn + fp)
    return {'n': n, 'upRate': round((tp + fn) / n, 4), 'callsUp': round((tp + fp) / n, 4),
            'precision': div(tp, tp + fp), 'npv': div(tn, tn + fn), 'sensitivity': sens, 'specificity': spec,
            'informedness': round(sens + spec - 1, 4) if sens is not None and spec is not None else None}


# --------------------------------------------------------------- ledger ops

class Ledger:
    def __init__(self, rows):
        self.by, self.dates = {}, {}
        for r in rows: self.add(r)

    def add(self, r):
        key = (r['model_id'], r['symbol'], int(r['horizon']), r['as_of'])
        if key not in self.by: self.dates.setdefault(key[:3], []).append(key[3])
        self.by[key] = r

    def get(self, mid, sym, h, asof): return self.by.get((mid, sym, h, asof))

    def forward_dates(self, mid, sym, h, start):
        """A model's forecast dates >= start with no two outcomes overlapping:
        one per 7 days at h = 7, every 5th session at h = 5."""
        dates = sorted(d for d in self.dates.get((mid, sym, h), []) if d >= start)
        if h == 5: dates = dates[::5]
        if h == 7: dates = [d for d in dates if not ((day(d) - day(start)) // DAY) % 7]
        return dates

    def paired(self, challenger, incumbent, sym, h, start):
        """Loss differences (incumbent - challenger, positive = challenger
        better) on dates >= start where both were scored; one per 7 days at
        h = 7 so no two outcomes overlap."""
        out = []
        for d in self.forward_dates(challenger, sym, h, start):
            c, i = self.get(challenger, sym, h, d), self.get(incumbent, sym, h, d)
            if c and i and c.get('loss') is not None and i.get('loss') is not None:
                out.append((d, i['loss'] - c['loss']))
        return out


def slot_series(ledger, cid, iid, symbols, h, start, pooled):
    target = cid.split(':', 1)[0]
    if not pooled:
        pairs = ledger.paired(cid, iid, symbols[0], h, start)
        diffs = [d for _, d in pairs]
        return diffs, bounded_differences(diffs, target)
    per_date, raw_date, invalid = {}, {}, False
    for s in symbols:
        pairs = ledger.paired(cid, iid, s, h, start)
        normalized = bounded_differences([v for _, v in pairs], target)
        invalid = invalid or any(x is None for x in normalized)
        for (d, raw), x in zip(pairs, normalized):
            raw_date.setdefault(d, []).append(raw)
            if x is not None: per_date.setdefault(d, []).append(x)
    dates = sorted(raw_date)
    xs = [None] * len(dates) if invalid else [float(np.mean(per_date[d])) for d in dates]
    return [float(np.mean(raw_date[d])) for d in dates], xs


# ----------------------------------------------------------------- run

def slot_key(sym, target, h): return f'{sym}|{target}|{h}'


class Tournament:
    def __init__(self, data, registry, ledger_rows, asof, run_at):
        self.data, self.asof, self.run_at = data, asof, run_at
        self.rows = {}
        for r in data['rows']:
            self.rows.setdefault((r['symbol'], r['horizon']), []).append(r)
        for v in self.rows.values(): v.sort(key=lambda r: r['date'])
        self.days = {s: firing_days(k) for s, k in (data.get('klines') or {}).items()}
        self.outcome = {(r['symbol'], r['horizon'], r['date']): r['target'] for r in data['rows'] if r['target'] is not None}
        self.day_outcome = {(s, d['date']): d['cheapest'] for s, ds in self.days.items() for d in ds}
        self._bt = {}
        self._pool = {}
        self.symbols = [s for s in data['symbols'] if (s, 1) in self.rows]
        self.cls_of = dict(data.get('assetClassBySymbol') or {})
        self.by_class = {}
        for s in self.symbols: self.by_class.setdefault(self.cls_of.get(s, 'crypto'), []).append(s)
        # Each class is judged against its own newest close: a stock's last
        # session is a Friday all weekend.
        self.asof_by_class = {c: max((r['date'] for s in ss for r in self.rows.get((s, 1), []) if r['target'] is None), default=None)
                              for c, ss in self.by_class.items()}
        self.registry = {(r['model_id'], r['symbol'], int(r['horizon'])): dict(r) for r in registry}
        self.ledger = Ledger(ledger_rows)
        self.forecasts, self.scores, self.transitions, self.weights = [], [], [], {}
        self.screened_ids = set()

    # -- registry helpers
    def cls(self, sym):
        for c, key in POOLED_BY_CLASS.items():
            if sym == key: return c
        return self.cls_of.get(sym, 'crypto')

    def pooled_key(self, sym): return POOLED_BY_CLASS[self.cls(sym)]

    def calibration_pool(self, sym, source, h, asof):
        """The class's calibration estimate for `source` at horizon h, from
        every class member's labels matured by `asof` and nothing later.
        Cached: the screen asks for the same (class, date) once per asset."""
        cls = self.cls(sym)
        key = (cls, source, h, asof)
        if key not in self._pool:
            self._pool[key] = pool_scales([log_scale_estimate(matured(self.rows.get((s, h), []), asof), source, h)
                                           for s in self.by_class.get(cls, [])])
        return self._pool[key]

    def pool_for(self, spec, sym, h, asof):
        p = spec['params']
        if spec['family'] == 'scale' and p.get('calibrated') == 'shrunk':
            return self.calibration_pool(sym, p['source'], h, asof)
        return None

    def is_pooled(self, sym): return sym in POOLED_BY_CLASS.values()

    def all_slots(self):
        """(symbol, target, horizon) for every slot: each class's pooled slot
        first, so a per-asset incumbent is current when its slots are read."""
        for c, ss in self.by_class.items():
            for sym in [POOLED_BY_CLASS[c]] + ss:
                for target, h in SLOTS_BY_CLASS[c]:
                    if self.slot_symbols(sym, target): yield sym, target, h

    def slot_models(self, sym, target, h, statuses=None):
        return [m for (mid, s, hh), m in self.registry.items()
                if s == sym and hh == h and m['target'] == target and (statuses is None or m['status'] in statuses)]

    def spec(self, m): return json.loads(m['spec_json']) if isinstance(m['spec_json'], str) else m['spec_json']

    def champion(self, sym, target, h):
        c = self.slot_models(sym, target, h, ('champion',))
        return c[0] if c else None

    def incumbent_id(self, sym, target, h):
        own = self.champion(sym, target, h) if not self.is_pooled(sym) else None
        pooled = self.champion(self.pooled_key(sym), target, h)
        return (own or pooled or {'model_id': BENCHMARKS[target]['id']})['model_id']

    def fallback_id(self, sym, target, h):
        if self.is_pooled(sym): return BENCHMARKS[target]['id']
        pooled = self.champion(self.pooled_key(sym), target, h)
        return (pooled or {'model_id': BENCHMARKS[target]['id']})['model_id']

    def register(self, spec, sym, h, status, reason, backtest=None):
        key = (spec['id'], sym, h)
        if key in self.registry: return self.registry[key]
        used = [m.get('alpha_index') or 0 for m in self.slot_models(sym, spec['target'], h)]
        m = {'model_id': spec['id'], 'symbol': sym, 'target': spec['target'], 'horizon': h,
             'spec_json': json.dumps(spec, sort_keys=True), 'status': status,
             'alpha_index': (max(used) + 1) if status == 'challenger' else None,
             'admitted_at': self.asof, 'epoch_start': add_days(self.asof, 1),
             'incumbent_id': self.incumbent_id(sym, spec['target'], h) if status == 'challenger' else None,
             'status_changed_at': self.run_at, 'e_value': None, 'e_worse': None, 'forward_n': 0,
             'forward_mean_diff': None, 'backtest_json': json.dumps(backtest) if backtest else None,
             'reason': reason, 'updated_at': self.run_at}
        self.registry[key] = m
        self.transitions.append({'model_id': spec['id'], 'symbol': sym, 'horizon': h, 'from_status': None,
                                 'to_status': status, 'at': self.run_at, 'reason': reason, 'e_value': None, 'forward_n': 0})
        return m

    def move(self, m, status, reason):
        self.transitions.append({'model_id': m['model_id'], 'symbol': m['symbol'], 'horizon': m['horizon'],
                                 'from_status': m['status'], 'to_status': status, 'at': self.run_at, 'reason': reason,
                                 'e_value': m.get('e_value'), 'forward_n': m.get('forward_n')})
        m['status'], m['reason'], m['status_changed_at'], m['updated_at'] = status, reason, self.run_at, self.run_at

    def slot_symbols(self, sym, target):
        base = self.by_class.get(self.cls(sym), []) if self.is_pooled(sym) else [sym]
        return [s for s in base if target != 'timing' or s in self.days]

    # -- 1. score what has matured
    def score(self):
        for key, r in self.ledger.by.items():
            if r.get('loss') is not None: continue
            mid, sym, h, asof = key
            target = r['target']
            outcome = (self.day_outcome.get((sym, r['target_date'])) if target == 'timing'
                       else self.outcome.get((sym, h, asof)))
            if outcome is None: continue
            fc = json.loads(r['forecast_json']) if isinstance(r['forecast_json'], str) else r['forecast_json']
            l = loss(target, fc, outcome)
            if l is None: continue
            r['loss'], r['outcome'] = l, outcome
            r['outcome_json'] = json.dumps({'value': outcome})
            self.scores.append({'model_id': mid, 'symbol': sym, 'horizon': h, 'as_of': asof,
                                'outcome_json': json.dumps({'value': outcome}), 'loss': l, 'scored_at': self.run_at})

    # -- 2. lifecycle, pooled slots first so per-asset incumbents are current
    def lifecycle(self):
        for sym, target, h in list(self.all_slots()):
                syms = self.slot_symbols(sym, target)
                pooled = self.is_pooled(sym)
                inc = self.incumbent_id(sym, target, h)
                champ = self.champion(sym, target, h)
                if champ:
                    fb = self.fallback_id(sym, target, h)
                    diffs, xs = slot_series(self.ledger, champ['model_id'], fb, syms, h, champ['epoch_start'], pooled)
                    ew, n = e_value([None if x is None else -x for x in xs])
                    champ['e_worse'] = ew
                    if ew >= DEMOTE_E:
                        self.move(champ, 'retired', f'demoted: worse than {fb} (e={ew:.1f}, n={n})')
                        inc = self.incumbent_id(sym, target, h)
                best = None
                for m in self.slot_models(sym, target, h, ('challenger',)):
                    if m['incumbent_id'] != inc:
                        # A new incumbent is a new hypothesis: fresh epoch, fresh alpha.
                        used = [x.get('alpha_index') or 0 for x in self.slot_models(sym, target, h)]
                        m.update(incumbent_id=inc, epoch_start=add_days(self.asof, 1), alpha_index=max(used) + 1,
                                 e_value=None, e_worse=None, forward_n=0, forward_mean_diff=None, updated_at=self.run_at)
                        continue
                    diffs, xs = slot_series(self.ledger, m['model_id'], inc, syms, h, m['epoch_start'], pooled)
                    e, n = e_value(xs); ew, _ = e_value([None if x is None else -x for x in xs])
                    m.update(e_value=e, e_worse=ew, forward_n=len(diffs),
                             forward_mean_diff=float(np.mean(diffs)) if diffs else None, updated_at=self.run_at)
                    if e >= 1 / alpha_for(m['alpha_index']) and len(diffs) >= MIN_FORWARD[h]:
                        if best is None or e > best['e_value']: best = m
                    elif ew >= RETIRE_E:
                        self.move(m, 'retired', f'worse than incumbent {inc} (e={ew:.1f}, n={len(diffs)})')
                    elif target in LOSS_DIFFERENCE_BOUNDS and len(diffs) >= MAX_FORWARD[h]:
                        self.move(m, 'retired', f'no verdict after {len(diffs)} forward outcomes')
                if best:
                    old = self.champion(sym, target, h)
                    if old: self.move(old, 'retired', f"superseded by {best['model_id']}")
                    self.move(best, 'champion', f"beat {inc} forward: e={best['e_value']:.1f} >= "
                                                f"{1 / alpha_for(best['alpha_index']):.0f}, n={best['forward_n']}")
                    best['epoch_start'] = add_days(self.asof, 1)

    # -- 3. propose new challengers, ranked on history (forward decides)
    def screen(self, spec, sym, target, h):
        syms = self.slot_symbols(sym, target)
        inc_spec = self.spec_for(self.incumbent_id(sym, target, h), target)
        diffs_all = []
        for s in syms:
            a, b = self.backtest(spec, s, target, h), self.backtest(inc_spec, s, target, h)
            diffs_all.append([b[d] - a[d] for d in sorted(a) if d in b])
        flat = [d for ds in diffs_all for d in ds]
        if not flat: return None
        sc = [x for ds in diffs_all for x in scaled(ds) if x is not None]
        return {'n': len(flat), 'meanDiff': float(np.mean(flat)), 'meanScaled': float(np.mean(sc)) if sc else 0.0,
                'screenDays': SCREEN_DAYS, 'incumbent': inc_spec['id']}

    def spec_for(self, mid, target):
        for m in self.registry.values():
            if m['model_id'] == mid: return self.spec(m)
        for s in candidate_grid(target) + [BENCHMARKS[target]]:
            if s['id'] == mid: return s
        raise KeyError(mid)

    def backtest(self, spec, sym, target, h, refit=28):
        """{date: loss} walk-forward over the last SCREEN_DAYS: refit every
        28 days on labels matured by the block's first decision date, then
        forecast the block. Cached per (spec, symbol, horizon), so the pooled
        slot and every per-asset slot share one fit."""
        key = (spec['id'], sym, h)
        if key in self._bt: return self._bt[key]
        start = add_days(self.asof, -SCREEN_DAYS)
        out = {}
        if target == 'timing':
            days = self.days.get(sym, [])
            for t in days:
                if t['date'] < start: continue
                known = [d for d in days if d['date'] <= add_days(t['date'], -2)]
                if len(known) < 30: continue
                out[t['date']] = loss('timing', fit_predict(spec, known, [t], h)[0][0], t['cheapest'])
        else:
            rows = [r for r in self.rows.get((sym, h), []) if r['target'] is not None]
            test = [r for r in rows if r['date'] >= start]
            if h > 1: test = test[::h]
            step = refit if h == 1 else 4
            for k in range(0, len(test), step):
                block = test[k:k + step]
                train = matured(rows, block[0]['date'])
                if len(train) < 150: continue
                fc, _ = fit_predict(spec, train, block, h, pool=self.pool_for(spec, sym, h, block[0]['date']))
                for r, f in zip(block, fc):
                    l = loss(target, f, r['target'])
                    if l is not None: out[r['date']] = l
        self._bt[key] = out
        return out

    def generate(self, force=False):
        for sym, target, h in list(self.all_slots()):
                live = self.slot_models(sym, target, h, ('challenger',))
                room = LIVE_CHALLENGERS - len(live)
                if room <= 0: continue
                ever = self.slot_models(sym, target, h)
                # A screened candidate admitted ahead of the generator does not
                # count as seeding; the slot still gets its first full draw.
                seeding = not any(m['status'] != 'benchmark' and (m['model_id'], sym, h) not in self.screened_ids for m in ever)
                if not (force or seeding): continue
                tried = {m['model_id'] for m in ever}
                inc = self.incumbent_id(sym, target, h)
                ranked = []
                for spec in candidate_grid(target):
                    if spec['id'] in tried or spec['id'] == inc: continue
                    res = self.screen(spec, sym, target, h)
                    if res and res['meanScaled'] > 0: ranked.append((res['meanScaled'], spec, res))
                ranked.sort(key=lambda t: -t[0])
                for _, spec, res in ranked[:min(room, room if seeding else ADMIT_PER_RUN)]:
                    self.register(spec, sym, h, 'challenger', f"admitted: history ranked it {res['meanScaled']:+.3f} vs {inc}", res)

    def admit_screened(self):
        """Candidates the archive-wide screen validated on history
        (tournament-universe.json `screened`) enter their slot once, before the
        generator, so a fresh slot spends its first and largest alpha on the
        best-evidenced candidate. A slot that already holds challengers gives
        it the next index -- the error guarantee is never re-cut. History
        only admits; the forward record still decides."""
        for c in self.data.get('screened') or []:
            sym, h = c['symbol'], int(c['horizon'])
            if sym not in self.symbols or (c['target'], h) not in SLOTS_BY_CLASS[self.cls(sym)]: continue
            spec = make(c['target'], c['family'])
            self.screened_ids.add((spec['id'], sym, h))
            self.register(spec, sym, h, 'challenger', f"admitted by the archive-wide screen: {c['evidence']}")

    # -- 4. issue today's forecasts for every active model
    def active(self, sym, target, h):
        ids = {BENCHMARKS[target]['id']}
        for s in (sym, self.pooled_key(sym)):
            for m in self.slot_models(s, target, h, ('champion', 'challenger')): ids.add(m['model_id'])
        return [self.spec_for(i, target) for i in sorted(ids)]

    def issue(self):
        for sym in self.symbols:
            cls = self.cls(sym)
            class_asof = self.asof_by_class.get(cls) or self.asof
            # A class whose newest close is days behind is stale as a whole
            # (a weekend plus a holiday is the most a market is shut).
            if class_asof < add_days(self.asof, -4): continue
            for target, h in SLOTS_BY_CLASS[cls]:
                if target == 'timing':
                    days = self.days.get(sym)
                    if not days: continue
                    known = timing_known(days, self.asof)
                    if len(known) < 30 or known[-1]['date'] < add_days(self.asof, -1): continue
                    tdate = add_days(self.asof, h)
                    test = [{'date': tdate, 'weekday': int((day(tdate).astype('int64') + 4) % 7)}]
                    for spec in self.active(sym, target, h):
                        if self.ledger.get(spec['id'], sym, h, self.asof): continue
                        fc = fit_predict(spec, known, test, h)[0][0]
                        self.emit(spec, sym, target, h, tdate, fc, as_of=self.asof)
                    continue
                rows = self.rows.get((sym, h), [])
                # Each asset forecasts from its own newest close. A CoinGecko-only
                # asset is a midnight sample, one day behind by construction;
                # anything older than that is stale and never forecast from.
                open_rows = [r for r in rows if r['target'] is None]
                if not open_rows: continue
                latest = max(r['date'] for r in open_rows)
                if latest < add_days(class_asof, -1): continue
                open_rows = [r for r in open_rows if r['date'] == latest]
                train = matured(rows, latest)
                if len(train) < 150: continue
                for spec in self.active(sym, target, h):
                    # Reruns/weekends keep the first forecast. Check before
                    # fitting (especially the LSTM), not only in emit().
                    if self.ledger.get(spec['id'], sym, h, latest): continue
                    fc, w = fit_predict(spec, train, open_rows, h, pool=self.pool_for(spec, sym, h, latest))
                    # A size forecast of nothing can never be scored; log none.
                    if target == 'magnitude' and not fc[0].get('sigma'): continue
                    self.emit(spec, sym, target, h, open_rows[0]['targetDate'], fc[0], as_of=latest)

    def emit(self, spec, sym, target, h, tdate, fc, as_of=None):
        as_of = as_of or self.asof
        key = (spec['id'], sym, h, as_of)
        if self.ledger.get(*key): return  # issued earlier: the first forecast stands
        row = {'model_id': spec['id'], 'symbol': sym, 'target': target, 'horizon': h, 'as_of': as_of,
               'target_date': tdate, 'forecast_json': json.dumps(fc), 'issued_at': self.run_at,
               'code_version': VERSION, 'input_hash': self.data.get('inputHash')}
        self.forecasts.append(row)
        self.ledger.add(dict(row, loss=None))

    # -- 5. how each asset's fitted models weigh each kind of information
    def weights_report(self, refits=13):
        groups_of = {}
        for g, names in GROUPS.items():
            for n in names: groups_of[n] = g
        def group(col):
            base = col.split(':')[0]
            if base.startswith('leader_'): return 'leaders'
            if base in ('weekday', 'month'): return 'calendar'
            if base == 'har': return 'har'
            return groups_of.get(base, 'other')
        probes = {('direction', 1): make('direction', 'logistic', C=0.3, groups=ALL_GROUPS),
                  ('magnitude', 1): make('magnitude', 'harx', groups=[g for g in ALL_GROUPS if g != 'leaders'])}
        for sym in self.symbols:
            for (target, h), spec in probes.items():
                rows = [r for r in self.rows.get((sym, h), []) if r['target'] is not None]
                fits = []
                for k in range(refits):
                    cut = add_days(self.asof, -28 * k)
                    train = matured(rows, cut)
                    if len(train) < 150: break
                    _, w = fit_predict(spec, train, train[-1:], h)
                    if w: fits.append({c: v for c, v in w.items() if not c.endswith(':missing')})
                if not fits: continue
                latest = fits[0]
                total = sum(abs(v) for v in latest.values()) or 1.0
                share = {}
                for c, v in latest.items(): share[group(c)] = share.get(group(c), 0) + abs(v) / total
                top = sorted(latest, key=lambda c: -abs(latest[c]))[:6]
                stab = lambda c: float(np.mean([np.sign(f.get(c, 0)) == np.sign(latest[c]) for f in fits]))
                self.weights.setdefault(sym, {})[f'{target}:{h}'] = {
                    'probe': spec['id'], 'refits': len(fits),
                    'groupShare': {g: round(v, 4) for g, v in sorted(share.items(), key=lambda t: -t[1])},
                    'top': [{'feature': c, 'weight': round(latest[c], 4), 'signStability': round(stab(c), 2)} for c in top]}

    # -- 6. the compact summary build-signals reads
    def calls(self, mid, sym, h, start):
        """call_metrics over a direction model's forward forecasts in this
        slot since `start` (non-overlapping, every asset of a pooled slot)."""
        pairs = []
        for s in self.slot_symbols(sym, 'direction'):
            for d in self.ledger.forward_dates(mid, s, h, start):
                r = self.ledger.get(mid, s, h, d)
                if r is None or r.get('loss') is None: continue
                # The accuracy readout must use the same frozen outcome as
                # the loss. Re-reading today's archive can silently rewrite
                # yesterday's precision, or erase it after archive pruning.
                try:
                    raw = r.get('outcome_json')
                    outcome = (json.loads(raw) if isinstance(raw, str) else raw)['value']
                    fc = json.loads(r['forecast_json']) if isinstance(r['forecast_json'], str) else r['forecast_json']
                    if not isinstance(fc, dict): continue
                    p = fc.get('pUp')
                    if (type(p) in (int, float) and math.isfinite(p) and 0 <= p <= 1
                            and type(outcome) in (int, float) and math.isfinite(outcome)):
                        pairs.append((p, outcome))
                except (ValueError, TypeError, KeyError):
                    continue  # Missing/malformed evidence is never reconstructed.
        return call_metrics(pairs)

    def summary(self):
        assets = {}
        for sym, target, h in self.all_slots():
                inc = self.incumbent_id(sym, target, h)
                champ = self.champion(sym, target, h)
                ch = sorted(self.slot_models(sym, target, h, ('challenger',)), key=lambda m: -(m.get('e_value') or 0))
                latest = None
                if not self.is_pooled(sym):
                    dates = [d for d in self.ledger.dates.get((inc, sym, h), [])]
                    latest = self.ledger.get(inc, sym, h, max(dates)) if dates else None
                assets.setdefault(sym, {})[f'{target}:{h}'] = {
                    'promotionRule': PROMOTION_RULE,
                    'promotionStatus': 'forward-testing' if target in LOSS_DIFFERENCE_BOUNDS else 'awaiting-valid-unbounded-loss-test',
                    'incumbent': inc, 'incumbentLabel': describe(self.spec_for(inc, target)),
                    'promoted': bool(champ) or (not self.is_pooled(sym) and bool(self.champion(self.pooled_key(sym), target, h))),
                    'championSince': champ['status_changed_at'] if champ else None,
                    'forecast': json.loads(latest['forecast_json']) if latest else None,
                    # The window a forecast covers: from the close of forecastAsOf to
                    # the close of targetDate. A reader must not act on a spent window.
                    'forecastAsOf': latest['as_of'] if latest else None,
                    'targetDate': latest['target_date'] if latest else None,
                    'challengers': [{'model': m['model_id'], 'label': describe(self.spec(m)), 'eValue': round(m['e_value'], 3) if m.get('e_value') else None,
                                     'threshold': round(1 / alpha_for(m['alpha_index'])), 'forwardN': m.get('forward_n') or 0,
                                     'meanDiff': m.get('forward_mean_diff'),
                                     **({'calls': self.calls(m['model_id'], sym, h, m['epoch_start'])} if target == 'direction' else {})}
                                    for m in ch]}
                # The method in force, over the leading challenger's window, so
                # the two readouts cover the same dates.
                if target == 'direction' and ch:
                    assets[sym][f'{target}:{h}']['incumbentCalls'] = self.calls(inc, sym, h, ch[0]['epoch_start'])
        classes = {sym: self.cls(sym) for sym in assets}
        return {'version': VERSION, 'asOf': self.asof, 'generatedAt': self.run_at, 'assets': assets, 'classes': classes,
                'universe': {c: len(ss) for c, ss in self.by_class.items()},
                'weights': self.weights, 'transitions': self.transitions[-50:],
                'counts': {'forecasts': len(self.forecasts), 'scored': len(self.scores),
                           'champions': sum(1 for m in self.registry.values() if m['status'] == 'champion'),
                           'challengers': sum(1 for m in self.registry.values() if m['status'] == 'challenger')},
                'rules': {'alpha': ALPHA, 'demoteE': DEMOTE_E, 'retireE': RETIRE_E, 'minForward': MIN_FORWARD,
                          'liveChallengers': LIVE_CHALLENGERS, 'promotionRule': PROMOTION_RULE,
                          'lossDifferenceBounds': LOSS_DIFFERENCE_BOUNDS,
                          'magnitudePromotion': 'withheld: QLIKE is unbounded; forecasts and raw losses still accumulate'}}


def run(data, registry, ledger_rows, generate=False, run_at=None, weights=True):
    # Forecasts are "as of the close of" the newest complete daily bar.
    asof = max(r['date'] for r in data['rows'] if r['target'] is None and r['horizon'] == 1)
    t = Tournament(data, registry, ledger_rows, asof, run_at or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
    for sym, target, h in list(t.all_slots()):
        t.register(BENCHMARKS[target], sym, h, 'benchmark', 'production method')
    t.score()
    t.lifecycle()
    t.admit_screened()
    t.generate(force=generate)
    t.issue()
    if weights: t.weights_report()
    return {'version': VERSION, 'asOf': asof, 'runAt': t.run_at, 'forecasts': t.forecasts, 'scores': t.scores,
            'registry': list(t.registry.values()), 'transitions': t.transitions, 'summary': t.summary()}


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True, help='rows + klines (model-tournament-data.mjs)')
    ap.add_argument('--state', required=True, help='registry + ledger exported from D1')
    ap.add_argument('--output', required=True)
    ap.add_argument('--generate', action='store_true', help='propose new challengers (weekly)')
    a = ap.parse_args()
    raw = Path(a.input).read_bytes(); data = json.loads(raw); data['inputHash'] = hashlib.sha256(raw).hexdigest()
    state = json.loads(Path(a.state).read_text())
    t0 = time.time()
    out = run(data, state.get('registry', []), state.get('ledger', []), generate=a.generate)
    out['inputHash'] = data['inputHash']; out['codeHash'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    Path(a.output).write_text(json.dumps(out, allow_nan=False))
    c = out['summary']['counts']
    print(f"{VERSION} as of {out['asOf']}: {c['forecasts']} forecasts, {c['scored']} scored, "
          f"{c['champions']} champions, {c['challengers']} challengers, {len(out['transitions'])} transitions "
          f"in {time.time() - t0:.0f}s", flush=True)
