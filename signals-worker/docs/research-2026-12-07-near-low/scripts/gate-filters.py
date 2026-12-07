import json, sys, numpy as np, pandas as pd
def load(f):
    j = json.load(open(f)); E = pd.DataFrame(j["events"]); B = pd.DataFrame(j["base"])
    for X in (E, B): X["dt"] = pd.to_datetime(X.date, unit="ms")
    E = E[~((E.stage == "near") & E.below)]   # near = still above the low
    return E, B
def ct(v, d):
    v = np.asarray(v, float); ok = np.isfinite(v); v = v[ok]; d = np.asarray(d)[ok]
    if len(v) < 5: return np.nan, np.nan
    m = v.mean(); g = pd.Series(v - m).groupby(pd.to_datetime(d, unit="ms").to_period("W").astype(str)).sum(); se = np.sqrt((g**2).sum()) / len(v); return m, m / se
F = {
  "LIVE R1 dayvol(prev)>=1.5 & fall>=1x": lambda e: (e.volSoFarPrev >= 1.5) & (e.fallMed >= 1),
  "LIVE R2 hourvol(prev)>=2 & fall>=1x": lambda e: (e.hourVolPrev >= 2) & (e.fallMed >= 1),
  "LIVE R3 (R1|R2 busy) & fall>=1x": lambda e: ((e.volSoFarPrev >= 1.5) | (e.hourVolPrev >= 2)) & (e.fallMed >= 1),
  "LIVE R4 dayvol(prev)>=1.5 only": lambda e: (e.volSoFarPrev >= 1.5),
  "LIVE R5 fall>=1x only": lambda e: (e.fallMed >= 1),
  "all": lambda e: e.hour >= 0,
  "busy: hour vol>=2x": lambda e: e.hourVol >= 2,
  "busy: hour vol>=3x": lambda e: e.hourVol >= 3,
  "busy: busiest hour so far": lambda e: e.busiest,
  "busy: day vol so far>=1.5x": lambda e: e.volSoFar >= 1.5,
  "big: fall>=1x median day fall": lambda e: e.fallMed >= 1,
  "big: fall>=1.5x median": lambda e: e.fallMed >= 1.5,
  "big: hour drop>=2sd": lambda e: e.hourDropSd >= 2,
  "busiest & vol>=2x": lambda e: e.busiest & (e.hourVol >= 2),
  "B1 busiest&vol>=2x & fall>=1x": lambda e: e.busiest & (e.hourVol >= 2) & (e.fallMed >= 1),
  "B2 busiest&vol>=2x & fall>=1.5x": lambda e: e.busiest & (e.hourVol >= 2) & (e.fallMed >= 1.5),
  "B3 vol>=2x & fall>=1x": lambda e: (e.hourVol >= 2) & (e.fallMed >= 1),
  "B4 dayvol>=1.5x & fall>=1x": lambda e: (e.volSoFar >= 1.5) & (e.fallMed >= 1),
  "B5 busiest&vol>=2x & hourdrop>=2sd": lambda e: e.busiest & (e.hourVol >= 2) & (e.hourDropSd >= 2),
}
PER = {"2018-22": ("2018-01-01", "2023-01-01"), "2023-26": ("2023-01-01", "2026-12-08")}
def run(f, label, stages=("near", "at")):
    E, B = load(f); print(f"\n######## {label}")
    for stage in stages:
        print(f"\n== {stage}")
        for per, (a, b) in PER.items():
            S = E[(E.stage == stage) & (E.dt >= a) & (E.dt < b)]; Bp = B[(B.dt >= a) & (B.dt < b)]
            ndays = Bp.date.nunique(); base = Bp.groupby("hour").f24.mean(); bup = (Bp.f24 > 0).mean()
            print(f"  {per} ({ndays} days; any hour 24h up {bup:.0%})")
            for name, fn in [(k, v) for k, v in F.items() if k.startswith("LIVE") or k == "all" or k.startswith("B1") or k.startswith("B4")]:
                s = S[fn(S)]
                if len(s) < 30: print(f"    {name:34s} n {len(s)}"); continue
                ex = s.f24 - s.hour.map(base); mx, tx = ct(ex, s.date)
                print(f"    {name:34s} n {len(s):5d} ({len(s)/ndays:4.2f}/day, {s.groupby(['date','hour']).ngroups/ndays:4.2f} pushes/day) "
                      + (f"reached {s.reachBottom.mean():4.0%} " if stage == "near" else "")
                      + f"low in {s.near.mean():4.0%} further med {s.furtherU.median():.2f} | up24 {(s.f24>0).mean():4.0%} excess {mx*1e4:+5.0f}bp tWeek{tx:+.1f} | hours<18 {(s.hour<18).mean():.0%}")
run(sys.argv[1], sys.argv[2])
